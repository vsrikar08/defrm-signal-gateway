import { randomUUID } from "node:crypto";

import type { FastifyBaseLogger } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import { HttpSignalRuntimeClient } from "../../src/clients/signal-runtime-client.js";
import type { AccountRepository, IncomingEventRepository } from "../../src/db/repositories/contracts.js";
import type { Account, IncomingEvent } from "../../src/db/schema.js";
import { InboundIngestionWorker } from "../../src/lib/inbound-ingestion-worker.js";
import { RuntimeHarness } from "../support/runtime-harness.js";

describe("InboundIngestionWorker runtime integration", () => {
  const runtimes: RuntimeHarness[] = [];

  afterEach(async () => {
    while (runtimes.length > 0) {
      const runtime = runtimes.pop();
      if (runtime !== undefined) {
        await runtime.close();
      }
    }
  });

  it(
    "persists an inbound text event from the live runtime",
    async () => {
      const runtime = await RuntimeHarness.start();
      runtimes.push(runtime);

      const accountRepository = new InMemoryAccountRepository();
      const incomingEventRepository = new InMemoryIncomingEventRepository();
      const account = await accountRepository.create({
        tenantId: "tenant-a",
        e164: "+14155550000",
        healthState: "connected"
      });

      const worker = new InboundIngestionWorker({
        signalRuntimeClient: new HttpSignalRuntimeClient({
          baseUrl: runtime.baseUrl,
          timeoutMs: 5000
        }),
        accountRepository,
        incomingEventRepository,
        logger: createLogger()
      });

      await worker.start();
      await runtime.wait(150);
      await runtime.emitNotification({
        jsonrpc: "2.0",
        method: "receive",
        params: {
          account: "+14155550000",
          envelope: {
            sourceNumber: "+14155552671",
            dataMessage: {
              message: "hello inbound",
              timestamp: 1700000000000
            }
          }
        }
      });

      await waitFor(() => incomingEventRepository.list().length === 1);

      expect(incomingEventRepository.list()).toEqual([
        expect.objectContaining({
          tenantId: "tenant-a",
          accountId: account.id,
          eventType: "message_received",
          payloadJson: expect.objectContaining({
            schemaVersion: 1,
            runtimeAccountHandle: "+14155550000",
            message: {
              text: "hello inbound",
              timestampMs: 1700000000000
            }
          })
        })
      ]);

      await worker.stop();
    },
    12000
  );

  it(
    "persists unknown receive envelopes as runtime_raw",
    async () => {
      const runtime = await RuntimeHarness.start();
      runtimes.push(runtime);

      const accountRepository = new InMemoryAccountRepository();
      const incomingEventRepository = new InMemoryIncomingEventRepository();
      await accountRepository.create({
        tenantId: "tenant-a",
        e164: "+14155550000",
        healthState: "connected"
      });

      const worker = new InboundIngestionWorker({
        signalRuntimeClient: new HttpSignalRuntimeClient({
          baseUrl: runtime.baseUrl,
          timeoutMs: 5000
        }),
        accountRepository,
        incomingEventRepository,
        logger: createLogger()
      });

      await worker.start();
      await runtime.wait(150);
      await runtime.emitNotification({
        jsonrpc: "2.0",
        method: "receive",
        params: {
          account: "+14155550000",
          envelope: {
            typingMessage: {
              action: "STARTED"
            }
          }
        }
      });

      await waitFor(() => incomingEventRepository.list().length === 1);

      expect(incomingEventRepository.list()[0]).toEqual(
        expect.objectContaining({
          eventType: "runtime_raw",
          payloadJson: expect.objectContaining({
            schemaVersion: 1,
            runtimeAccountHandle: "+14155550000"
          })
        })
      );

      await worker.stop();
    },
    12000
  );

  it(
    "reconnects after the runtime event session is killed and continues persisting events",
    async () => {
      const runtime = await RuntimeHarness.start();
      runtimes.push(runtime);

      const accountRepository = new InMemoryAccountRepository();
      const incomingEventRepository = new InMemoryIncomingEventRepository();
      await accountRepository.create({
        tenantId: "tenant-a",
        e164: "+14155550000",
        healthState: "connected"
      });

      const logger = createLogger();
      const worker = new InboundIngestionWorker({
        signalRuntimeClient: new HttpSignalRuntimeClient(
          {
            baseUrl: runtime.baseUrl,
            timeoutMs: 5000
          },
          {
            random: () => 0.5
          }
        ),
        accountRepository,
        incomingEventRepository,
        logger
      });

      await worker.start();
      await runtime.wait(150);
      await runtime.killEventSession();
      await waitFor(() =>
        logger.warn.mock.calls.some(
          ([payload]) =>
            typeof payload === "object" &&
            payload !== null &&
            "event" in payload &&
            payload.event === "ingest.reconnect_attempt"
        )
      );

      await runtime.emitNotification({
        jsonrpc: "2.0",
        method: "receive",
        params: {
          account: "+14155550000",
          envelope: {
            sourceNumber: "+14155552671",
            dataMessage: {
              message: "after reconnect",
              timestamp: 1700000005000
            }
          }
        }
      });

      await waitFor(() => incomingEventRepository.list().length === 1);
      expect(incomingEventRepository.list()[0]).toEqual(
        expect.objectContaining({
          eventType: "message_received",
          payloadJson: expect.objectContaining({
            message: {
              text: "after reconnect",
              timestampMs: 1700000005000
            }
          })
        })
      );

      await worker.stop();
    },
    12000
  );
});

class InMemoryAccountRepository implements AccountRepository {
  private readonly accounts: Account[] = [];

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
    throw new Error("not implemented");
  }

  async findByTenantAndId(tenantId: string, accountId: string): Promise<Account | null> {
    return this.accounts.find((account) => account.tenantId === tenantId && account.id === accountId) ?? null;
  }

  async findByTenantAndE164(tenantId: string, e164: string): Promise<Account | null> {
    return this.accounts.find((account) => account.tenantId === tenantId && account.e164 === e164) ?? null;
  }

  async findByTenantAndLinkSessionId(tenantId: string, linkSessionId: string): Promise<Account | null> {
    return this.accounts.find((account) => account.tenantId === tenantId && account.linkSessionId === linkSessionId) ?? null;
  }

  async findUniqueByRuntimeAccountHandle(handle: string): Promise<Account | null> {
    const byExternal = this.accounts.find((account) => account.externalAccountRef === handle);
    if (byExternal !== undefined) {
      return byExternal;
    }

    return this.accounts.find((account) => account.e164 === handle) ?? null;
  }

  async listDuplicateRuntimeAccountHandles(): Promise<string[]> {
    return [];
  }

  async listByTenant(tenantId: string): Promise<Account[]> {
    return this.accounts.filter((account) => account.tenantId === tenantId);
  }

  async updateHealthSnapshot(): Promise<Account | null> {
    throw new Error("not implemented");
  }
}

class InMemoryIncomingEventRepository implements IncomingEventRepository {
  private readonly events: IncomingEvent[] = [];
  private cursor = 1n;

  list(): IncomingEvent[] {
    return [...this.events];
  }

  async create(input: {
    eventId: string;
    tenantId: string;
    accountId: string;
    eventType: string;
    receivedAt: Date;
    payloadJson: unknown;
    updatedAt?: Date;
  }): Promise<IncomingEvent> {
    const created = await this.insertIfAbsent(input);
    if (created === null) {
      throw new Error("duplicate event");
    }

    return created;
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

    const createdAt = new Date();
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

  async findByTenantAndEventId(tenantId: string, eventId: string): Promise<IncomingEvent | null> {
    return this.events.find((event) => event.tenantId === tenantId && event.eventId === eventId) ?? null;
  }

  async listByCursor(): Promise<IncomingEvent[]> {
    return [...this.events];
  }
}

function createLogger(): FastifyBaseLogger & { warn: ReturnType<typeof vi.fn> } {
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    fatal: vi.fn(),
    trace: vi.fn(),
    child: vi.fn()
  };

  return logger as unknown as FastifyBaseLogger & { warn: ReturnType<typeof vi.fn> };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  throw new Error("timed out waiting for predicate");
}
