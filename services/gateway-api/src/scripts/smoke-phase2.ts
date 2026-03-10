import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

import { loadAppConfig } from "../config/app-config.js";
import { createDbClient } from "../db/client.js";
import {
  DrizzleAccountRepository,
  DrizzleIncomingEventRepository,
  DrizzleOutboundMessageRepository,
  DrizzleTenantRepository
} from "../db/repositories/index.js";
import { formatScriptError } from "./script-utils.js";

const UNIQUE_VIOLATION_CODE = "23505";

type ErrorWithCode = Error & { code?: string; constraint?: string; cause?: unknown };

export function isPgUniqueViolation(error: unknown, constraintName: string): boolean {
  for (const candidate of collectErrorChain(error)) {
    if (
      candidate.code === UNIQUE_VIOLATION_CODE &&
      (candidate.constraint === constraintName || candidate.message.includes(constraintName))
    ) {
      return true;
    }
  }

  return false;
}

function collectErrorChain(error: unknown): ErrorWithCode[] {
  const chain: ErrorWithCode[] = [];
  let current: unknown = error;

  while (current instanceof Error) {
    chain.push(current as ErrorWithCode);
    current = (current as ErrorWithCode).cause;
  }

  return chain;
}

export function assertStrictlyIncreasingCursorSeq(values: readonly bigint[]): void {
  for (let index = 1; index < values.length; index += 1) {
    if (values[index]! <= values[index - 1]!) {
      throw new Error("cursor_seq values must be strictly increasing");
    }
  }
}

async function run(): Promise<void> {
  const config = loadAppConfig(process.env);
  const dbClient = createDbClient(config.databaseUrl);
  const tenantRepository = new DrizzleTenantRepository(dbClient.db);
  const accountRepository = new DrizzleAccountRepository(dbClient.db);
  const outboundMessageRepository = new DrizzleOutboundMessageRepository(dbClient.db);
  const incomingEventRepository = new DrizzleIncomingEventRepository(dbClient.db);

  const suffix = String(Date.now()).slice(-8);
  const primaryAccountE164 = `+1555${suffix}`;
  const secondaryAccountE164 = `+1666${suffix}`;

  let tenantId: string | null = null;
  let primaryAccountId: string | null = null;
  let secondaryAccountId: string | null = null;

  try {
    await dbClient.pool.query("select 1");

    const tenant = await tenantRepository.create({
      name: `Phase 2 Smoke ${suffix}`
    });
    tenantId = tenant.id;

    const primaryAccount = await accountRepository.create({
      tenantId,
      e164: primaryAccountE164,
      healthState: "connected"
    });
    primaryAccountId = primaryAccount.id;

    const secondaryAccount = await accountRepository.create({
      tenantId,
      e164: secondaryAccountE164,
      healthState: "connected"
    });
    secondaryAccountId = secondaryAccount.id;

    const message = await outboundMessageRepository.create({
      tenantId,
      accountId: primaryAccountId,
      clientMessageId: `smoke-${suffix}`,
      recipientType: "e164",
      recipientE164: "+14155552671",
      textBody: "Phase 2 smoke outbound"
    });

    try {
      await outboundMessageRepository.create({
        tenantId,
        accountId: primaryAccountId,
        clientMessageId: message.clientMessageId,
        recipientType: "e164",
        recipientE164: "+14155552671",
        textBody: "duplicate clientMessageId"
      });
      throw new Error("expected duplicate client_message_id insert to fail");
    } catch (error) {
      if (!isPgUniqueViolation(error, "outbound_messages_tenant_id_client_message_id_unique")) {
        throw error;
      }
    }

    const firstEvent = await incomingEventRepository.create({
      eventId: `evt-${randomUUID()}`,
      tenantId,
      accountId: primaryAccountId,
      eventType: "message_received",
      receivedAt: new Date(),
      payloadJson: {
        text: "hello",
        accountId: primaryAccountId
      }
    });
    const secondEvent = await incomingEventRepository.create({
      eventId: `evt-${randomUUID()}`,
      tenantId,
      accountId: secondaryAccountId,
      eventType: "message_received",
      receivedAt: new Date(),
      payloadJson: {
        text: "world",
        accountId: secondaryAccountId
      }
    });

    assertStrictlyIncreasingCursorSeq([firstEvent.cursorSeq, secondEvent.cursorSeq]);

    const allRows = await incomingEventRepository.listByCursor({
      tenantId,
      limit: 10
    });
    if (allRows.length < 2) {
      throw new Error("expected at least two incoming events in cursor query");
    }

    if (allRows[0]?.id !== firstEvent.id || allRows[1]?.id !== secondEvent.id) {
      throw new Error("expected cursor query to return ascending incoming events");
    }

    const filteredRows = await incomingEventRepository.listByCursor({
      tenantId,
      afterCursorSeq: firstEvent.cursorSeq,
      accountId: secondaryAccountId,
      limit: 10
    });
    if (filteredRows.length !== 1 || filteredRows[0]?.id !== secondEvent.id) {
      throw new Error("expected cursor query to respect tenant/account filters");
    }

    process.stdout.write("Phase 2 smoke passed.\n");
  } finally {
    if (tenantId !== null) {
      await dbClient.pool.query('DELETE FROM "outbound_messages" WHERE "tenant_id" = $1', [tenantId]);
      await dbClient.pool.query('DELETE FROM "incoming_events" WHERE "tenant_id" = $1', [tenantId]);
      if (secondaryAccountId !== null) {
        await dbClient.pool.query('DELETE FROM "accounts" WHERE "id" = $1', [secondaryAccountId]);
      }
      if (primaryAccountId !== null) {
        await dbClient.pool.query('DELETE FROM "accounts" WHERE "id" = $1', [primaryAccountId]);
      }
      await dbClient.pool.query('DELETE FROM "tenants" WHERE "id" = $1', [tenantId]);
    }

    await dbClient.close();
  }
}

if (isDirectExecution()) {
  run().catch((error: unknown) => {
    process.stderr.write(`Phase 2 smoke failed: ${formatScriptError(error)}\n`);
    process.exit(1);
  });
}

function isDirectExecution(): boolean {
  const entrypoint = process.argv[1];
  if (entrypoint === undefined) {
    return false;
  }

  return import.meta.url === pathToFileURL(entrypoint).href;
}
