import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import { createApp } from "../../src/app.js";
import type { AccountRepository, ApiKeyRepository, IncomingEventRepository } from "../../src/db/repositories/contracts.js";
import type { Account, ApiKey, IncomingEvent } from "../../src/db/schema.js";
import { ApiKeyAuthenticator } from "../../src/http/auth/api-key-authenticator.js";
import { hashApiKey } from "../../src/lib/api-key.js";
import { IncomingEventsService } from "../../src/lib/incoming-events-service.js";
import { InMemoryMetricsRegistry } from "../../src/lib/metrics.js";
import v1EventsRoute from "../../src/routes/v1-events.js";

const VALID_API_KEY_TENANT_A = "sgk_live_abc123_abcdefghijklmnopqrstuvwxyz";
const VALID_API_KEY_TENANT_B = "sgk_live_def456_abcdefghijklmnopqrstuvwxyz";

describe("GET /v1/events/incoming", () => {
  const apps: ReturnType<typeof createApp>[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      if (app !== undefined) {
        await app.close();
      }
    }
  });

  it("returns the first page in ascending cursor order with all persisted event types", async () => {
    const accountRepository = new InMemoryAccountRepository();
    const incomingEventRepository = new InMemoryIncomingEventRepository();
    const account = await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550001",
      healthState: "connected"
    });

    await incomingEventRepository.create({
      eventId: "evt-message",
      tenantId: "tenant-a",
      accountId: account.id,
      eventType: "message_received",
      receivedAt: new Date("2026-03-11T10:00:00.000Z"),
      payloadJson: { schemaVersion: 1, kind: "message" }
    });
    await incomingEventRepository.create({
      eventId: "evt-receipt",
      tenantId: "tenant-a",
      accountId: account.id,
      eventType: "receipt",
      receivedAt: new Date("2026-03-11T10:00:01.000Z"),
      payloadJson: { schemaVersion: 1, kind: "receipt" }
    });
    await incomingEventRepository.create({
      eventId: "evt-raw",
      tenantId: "tenant-a",
      accountId: account.id,
      eventType: "runtime_raw",
      receivedAt: new Date("2026-03-11T10:00:02.000Z"),
      payloadJson: { schemaVersion: 1, kind: "raw" }
    });

    const app = await buildApp({
      accountRepository,
      incomingEventRepository
    });
    apps.push(app);

    const response = await app.inject({
      method: "GET",
      url: "/v1/events/incoming",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      events: [
        {
          eventId: "evt-message",
          cursorSeq: "1",
          accountId: account.id,
          receivedAt: "2026-03-11T10:00:00.000Z",
          type: "message_received",
          payload: { schemaVersion: 1, kind: "message" }
        },
        {
          eventId: "evt-receipt",
          cursorSeq: "2",
          accountId: account.id,
          receivedAt: "2026-03-11T10:00:01.000Z",
          type: "receipt",
          payload: { schemaVersion: 1, kind: "receipt" }
        },
        {
          eventId: "evt-raw",
          cursorSeq: "3",
          accountId: account.id,
          receivedAt: "2026-03-11T10:00:02.000Z",
          type: "runtime_raw",
          payload: { schemaVersion: 1, kind: "raw" }
        }
      ],
      nextCursor: "3",
      hasMore: false
    });
  });

  it("supports replay from nextCursor without duplicates and computes exact hasMore", async () => {
    const accountRepository = new InMemoryAccountRepository();
    const incomingEventRepository = new InMemoryIncomingEventRepository();
    const account = await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550002",
      healthState: "connected"
    });

    for (const index of [1, 2, 3]) {
      await incomingEventRepository.create({
        eventId: `evt-${index}`,
        tenantId: "tenant-a",
        accountId: account.id,
        eventType: "message_received",
        receivedAt: new Date(`2026-03-11T10:00:0${index}.000Z`),
        payloadJson: { index }
      });
    }

    const app = await buildApp({
      accountRepository,
      incomingEventRepository
    });
    apps.push(app);

    const firstPage = await app.inject({
      method: "GET",
      url: "/v1/events/incoming?limit=2",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      }
    });

    expect(firstPage.statusCode).toBe(200);
    expect(firstPage.json()).toEqual({
      events: [
        {
          eventId: "evt-1",
          cursorSeq: "1",
          accountId: account.id,
          receivedAt: "2026-03-11T10:00:01.000Z",
          type: "message_received",
          payload: { index: 1 }
        },
        {
          eventId: "evt-2",
          cursorSeq: "2",
          accountId: account.id,
          receivedAt: "2026-03-11T10:00:02.000Z",
          type: "message_received",
          payload: { index: 2 }
        }
      ],
      nextCursor: "2",
      hasMore: true
    });

    const secondPage = await app.inject({
      method: "GET",
      url: "/v1/events/incoming?cursor=2&limit=2",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      }
    });

    expect(secondPage.statusCode).toBe(200);
    expect(secondPage.json()).toEqual({
      events: [
        {
          eventId: "evt-3",
          cursorSeq: "3",
          accountId: account.id,
          receivedAt: "2026-03-11T10:00:03.000Z",
          type: "message_received",
          payload: { index: 3 }
        }
      ],
      nextCursor: "3",
      hasMore: false
    });
  });

  it("preserves the input cursor on an empty page", async () => {
    const accountRepository = new InMemoryAccountRepository();
    const incomingEventRepository = new InMemoryIncomingEventRepository();
    const account = await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550003",
      healthState: "connected"
    });

    await incomingEventRepository.create({
      eventId: "evt-1",
      tenantId: "tenant-a",
      accountId: account.id,
      eventType: "message_received",
      receivedAt: new Date("2026-03-11T10:00:00.000Z"),
      payloadJson: { index: 1 }
    });

    const app = await buildApp({
      accountRepository,
      incomingEventRepository
    });
    apps.push(app);

    const response = await app.inject({
      method: "GET",
      url: "/v1/events/incoming?cursor=9",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      events: [],
      nextCursor: "9",
      hasMore: false
    });
  });

  it("filters by accountId within the authenticated tenant", async () => {
    const accountRepository = new InMemoryAccountRepository();
    const incomingEventRepository = new InMemoryIncomingEventRepository();
    const firstAccount = await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550004",
      healthState: "connected"
    });
    const secondAccount = await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550005",
      healthState: "connected"
    });

    await incomingEventRepository.create({
      eventId: "evt-first",
      tenantId: "tenant-a",
      accountId: firstAccount.id,
      eventType: "message_received",
      receivedAt: new Date("2026-03-11T10:00:00.000Z"),
      payloadJson: { account: "first" }
    });
    await incomingEventRepository.create({
      eventId: "evt-second",
      tenantId: "tenant-a",
      accountId: secondAccount.id,
      eventType: "message_received",
      receivedAt: new Date("2026-03-11T10:00:01.000Z"),
      payloadJson: { account: "second" }
    });

    const app = await buildApp({
      accountRepository,
      incomingEventRepository
    });
    apps.push(app);

    const response = await app.inject({
      method: "GET",
      url: `/v1/events/incoming?accountId=${secondAccount.id}`,
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      events: [
        {
          eventId: "evt-second",
          cursorSeq: "2",
          accountId: secondAccount.id,
          receivedAt: "2026-03-11T10:00:01.000Z",
          type: "message_received",
          payload: { account: "second" }
        }
      ],
      nextCursor: "2",
      hasMore: false
    });
  });

  it("returns 404 when the filtered account does not belong to the authenticated tenant", async () => {
    const accountRepository = new InMemoryAccountRepository();
    const incomingEventRepository = new InMemoryIncomingEventRepository();
    const tenantBAccount = await accountRepository.create({
      tenantId: "tenant-b",
      e164: "+14155550006",
      healthState: "connected"
    });

    const app = await buildApp({
      accountRepository,
      incomingEventRepository
    });
    apps.push(app);

    const response = await app.inject({
      method: "GET",
      url: `/v1/events/incoming?accountId=${tenantBAccount.id}`,
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      }
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: {
        code: "ACCOUNT_NOT_FOUND",
        message: "Account not found.",
        requestId: expect.any(String)
      }
    });
  });

  it("returns 404 when the filtered account is unknown", async () => {
    const accountRepository = new InMemoryAccountRepository();
    const incomingEventRepository = new InMemoryIncomingEventRepository();

    const app = await buildApp({
      accountRepository,
      incomingEventRepository
    });
    apps.push(app);

    const response = await app.inject({
      method: "GET",
      url: `/v1/events/incoming?accountId=${randomUUID()}`,
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      }
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: {
        code: "ACCOUNT_NOT_FOUND",
        message: "Account not found.",
        requestId: expect.any(String)
      }
    });
  });

  it("returns 422 for an invalid cursor", async () => {
    const app = await buildApp({
      accountRepository: new InMemoryAccountRepository(),
      incomingEventRepository: new InMemoryIncomingEventRepository()
    });
    apps.push(app);

    const response = await app.inject({
      method: "GET",
      url: "/v1/events/incoming?cursor=abc",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      }
    });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toEqual({
      error: {
        code: "EVENT_CURSOR_INVALID",
        message: "cursor must be an unsigned integer string.",
        requestId: expect.any(String)
      }
    });
  });

  it("returns 422 for an invalid limit", async () => {
    const app = await buildApp({
      accountRepository: new InMemoryAccountRepository(),
      incomingEventRepository: new InMemoryIncomingEventRepository()
    });
    apps.push(app);

    const response = await app.inject({
      method: "GET",
      url: "/v1/events/incoming?limit=501",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      }
    });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toEqual({
      error: {
        code: "EVENT_LIMIT_INVALID",
        message: "limit must be an integer between 1 and 500.",
        requestId: expect.any(String)
      }
    });
  });

  it("records fetch metrics and emits a structured fetch log", async () => {
    const accountRepository = new InMemoryAccountRepository();
    const incomingEventRepository = new InMemoryIncomingEventRepository();
    const account = await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550007",
      healthState: "connected"
    });

    await incomingEventRepository.create({
      eventId: "evt-log",
      tenantId: "tenant-a",
      accountId: account.id,
      eventType: "message_received",
      receivedAt: new Date("2026-03-11T10:00:00.000Z"),
      payloadJson: { sample: true }
    });

    const metricsRegistry = new InMemoryMetricsRegistry();
    const loggerStream = new MemoryLogStream();
    const app = await buildApp({
      accountRepository,
      incomingEventRepository,
      metricsRegistry,
      loggerStream
    });
    apps.push(app);

    const response = await app.inject({
      method: "GET",
      url: `/v1/events/incoming?accountId=${account.id}&limit=1`,
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      }
    });

    expect(response.statusCode).toBe(200);
    expect(metricsRegistry.snapshot()).toEqual({
      "send.accepted": 0,
      "send.runtime_failed": 0,
      "ingest.events_received": 0,
      "ingest.events_deduped": 0,
      "events.fetch.calls": 1,
      "events.fetch.rows": 1
    });
    expect(parseJsonLogs(loggerStream.entries)).toContainEqual(
      expect.objectContaining({
        event: "events.fetch.completed",
        tenantId: "tenant-a",
        accountId: account.id,
        cursor: "0",
        limit: 1,
        rowCount: 1,
        hasMore: false,
        nextCursor: "1"
      })
    );
  });
});

interface BuildAppOptions {
  accountRepository: InMemoryAccountRepository;
  incomingEventRepository: InMemoryIncomingEventRepository;
  metricsRegistry?: InMemoryMetricsRegistry;
  loggerStream?: { write(message: string): void };
}

async function buildApp(options: BuildAppOptions): Promise<ReturnType<typeof createApp>> {
  const authenticator = new ApiKeyAuthenticator({
    apiKeyRepository: createApiKeyRepository()
  });
  const incomingEventsService = new IncomingEventsService({
    accountRepository: options.accountRepository,
    incomingEventRepository: options.incomingEventRepository
  });
  const app = createApp({
    nodeEnv: "test",
    ...(options.loggerStream === undefined ? {} : { loggerStream: options.loggerStream }),
    apiKeyAuthenticator: authenticator,
    registerV1Routes: async (v1) => {
      await v1.register(v1EventsRoute, {
        incomingEventsService,
        ...(options.metricsRegistry === undefined ? {} : { metricsRegistry: options.metricsRegistry })
      });
    }
  });

  await app.ready();
  return app;
}

class MemoryLogStream {
  readonly entries: string[] = [];

  write(message: string): void {
    this.entries.push(message);
  }
}

function parseJsonLogs(entries: readonly string[]): Record<string, unknown>[] {
  return entries
    .flatMap((entry) => entry.trim().split("\n"))
    .filter((entry) => entry.length > 0)
    .map((entry) => JSON.parse(entry) as Record<string, unknown>);
}

function createApiKeyRepository(): ApiKeyRepository {
  const byPrefix = new Map<string, ApiKey>([
    [
      "abc123",
      {
        id: "key-tenant-a",
        tenantId: "tenant-a",
        keyPrefix: "abc123",
        keyHash: hashApiKey(VALID_API_KEY_TENANT_A),
        status: "active",
        lastUsedAt: null,
        createdAt: new Date("2026-03-04T00:00:00.000Z"),
        updatedAt: new Date("2026-03-04T00:00:00.000Z")
      }
    ],
    [
      "def456",
      {
        id: "key-tenant-b",
        tenantId: "tenant-b",
        keyPrefix: "def456",
        keyHash: hashApiKey(VALID_API_KEY_TENANT_B),
        status: "active",
        lastUsedAt: null,
        createdAt: new Date("2026-03-04T00:00:00.000Z"),
        updatedAt: new Date("2026-03-04T00:00:00.000Z")
      }
    ]
  ]);

  return {
    create: async () => {
      throw new Error("not implemented in tests");
    },
    findByPrefix: async (keyPrefix: string) => byPrefix.get(keyPrefix) ?? null,
    findByTenantAndPrefix: async (tenantId: string, keyPrefix: string) => {
      const apiKey = byPrefix.get(keyPrefix);
      if (apiKey === undefined || apiKey.tenantId !== tenantId) {
        return null;
      }

      return apiKey;
    },
    touchLastUsedAt: async () => {}
  };
}

class InMemoryAccountRepository implements AccountRepository {
  private accounts: Account[] = [];

  async create(input: {
    tenantId: string;
    e164: string;
    externalAccountRef?: string | null;
    linkSessionId?: string | null;
    healthState?: "connected" | "degraded" | "relink_required";
  }): Promise<Account> {
    const createdAt = new Date();
    const account: Account = {
      id: randomUUID(),
      tenantId: input.tenantId,
      e164: input.e164,
      externalAccountRef: input.externalAccountRef ?? null,
      linkSessionId: input.linkSessionId ?? null,
      healthState: input.healthState ?? "degraded",
      lastHealthCheckedAt: null,
      lastHealthError: null,
      createdAt,
      updatedAt: createdAt
    };

    this.accounts.push(account);
    return account;
  }

  async upsertLinkedAccount(): Promise<Account> {
    throw new Error("not implemented in events tests");
  }

  async findByTenantAndId(tenantId: string, accountId: string): Promise<Account | null> {
    return this.accounts.find((account) => account.tenantId === tenantId && account.id === accountId) ?? null;
  }

  async findByTenantAndE164(tenantId: string, e164: string): Promise<Account | null> {
    return this.accounts.find((account) => account.tenantId === tenantId && account.e164 === e164) ?? null;
  }

  async findByTenantAndLinkSessionId(tenantId: string, linkSessionId: string): Promise<Account | null> {
    return (
      this.accounts.find(
        (account) => account.tenantId === tenantId && account.linkSessionId === linkSessionId
      ) ?? null
    );
  }

  async findUniqueByRuntimeAccountHandle(handle: string): Promise<Account | null> {
    const byExternal = this.accounts.filter((account) => account.externalAccountRef === handle);
    if (byExternal.length > 1) {
      throw new Error(`Multiple accounts matched runtime account handle ${handle}`);
    }
    if (byExternal.length === 1) {
      return byExternal[0]!;
    }

    const byE164 = this.accounts.filter((account) => account.e164 === handle);
    if (byE164.length > 1) {
      throw new Error(`Multiple accounts matched runtime account handle ${handle}`);
    }

    return byE164[0] ?? null;
  }

  async listDuplicateRuntimeAccountHandles(): Promise<string[]> {
    return [];
  }

  async listByTenant(tenantId: string): Promise<Account[]> {
    return this.accounts.filter((account) => account.tenantId === tenantId);
  }

  async updateHealthSnapshot(): Promise<Account | null> {
    throw new Error("not implemented in events tests");
  }
}

class InMemoryIncomingEventRepository implements IncomingEventRepository {
  private readonly events: IncomingEvent[] = [];
  private cursor = 1n;

  async create(input: {
    eventId: string;
    tenantId: string;
    accountId: string;
    eventType: string;
    receivedAt: Date;
    payloadJson: unknown;
    updatedAt?: Date;
  }): Promise<IncomingEvent> {
    const createdAt = input.receivedAt;
    const event: IncomingEvent = {
      id: randomUUID(),
      eventId: input.eventId,
      cursorSeq: this.cursor++,
      tenantId: input.tenantId,
      accountId: input.accountId,
      eventType: input.eventType,
      receivedAt: input.receivedAt,
      payloadJson: input.payloadJson,
      createdAt,
      updatedAt: input.updatedAt ?? createdAt
    };

    this.events.push(event);
    return event;
  }

  async insertIfAbsent(input: {
    eventId: string;
    tenantId: string;
    accountId: string;
    eventType: string;
    receivedAt: Date;
    payloadJson: unknown;
    updatedAt?: Date;
  }): Promise<IncomingEvent | null> {
    const existing = this.events.find((event) => event.tenantId === input.tenantId && event.eventId === input.eventId);
    if (existing !== undefined) {
      return null;
    }

    return this.create(input);
  }

  async findByTenantAndEventId(tenantId: string, eventId: string): Promise<IncomingEvent | null> {
    return this.events.find((event) => event.tenantId === tenantId && event.eventId === eventId) ?? null;
  }

  async listByCursor(input: { tenantId: string; afterCursorSeq?: bigint | null; limit: number; accountId?: string }): Promise<IncomingEvent[]> {
    return this.events
      .filter((event) => event.tenantId === input.tenantId)
      .filter((event) => (input.afterCursorSeq === undefined || input.afterCursorSeq === null ? true : event.cursorSeq > input.afterCursorSeq))
      .filter((event) => (input.accountId === undefined ? true : event.accountId === input.accountId))
      .sort((left, right) => (left.cursorSeq < right.cursorSeq ? -1 : left.cursorSeq > right.cursorSeq ? 1 : 0))
      .slice(0, input.limit);
  }
}
