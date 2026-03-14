import { randomUUID } from "node:crypto";

import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it, vi } from "vitest";

import type {
  RuntimeEventConsumerHandle,
  SignalRuntimeClient,
  SignalRuntimeStreamEvent
} from "../../src/clients/signal-runtime-client.js";
import type { AccountRepository, IncomingEventRepository } from "../../src/db/repositories/contracts.js";
import type { Account, IncomingEvent } from "../../src/db/schema.js";
import { InboundIngestionWorker } from "../../src/lib/inbound-ingestion-worker.js";

describe("InboundIngestionWorker", () => {
  it("tracks readiness status across connect, reconnect, and reconnect recovery", async () => {
    const runtimeClient = new ControllableRuntimeClient();
    const worker = new InboundIngestionWorker({
      signalRuntimeClient: runtimeClient,
      accountRepository: new InMemoryAccountRepository(),
      incomingEventRepository: new InMemoryIncomingEventRepository(),
      logger: createLogger()
    });

    await worker.start();
    expect(worker.getStatusSnapshot()).toEqual({
      status: "connecting",
      lastConnectedAt: null,
      lastErrorMessage: "Waiting for ingest stream connection."
    });

    await runtimeClient.emitConnected();
    const connectedSnapshot = worker.getStatusSnapshot();
    expect(connectedSnapshot.status).toBe("connected");
    expect(connectedSnapshot.lastConnectedAt).toBeInstanceOf(Date);
    expect(connectedSnapshot.lastErrorMessage).toBeUndefined();

    await runtimeClient.emitReconnectAttempt({
      attempt: 1,
      delayMs: 500,
      error: new Error("stream disconnected")
    });

    expect(worker.getStatusSnapshot()).toEqual({
      status: "degraded",
      lastConnectedAt: connectedSnapshot.lastConnectedAt,
      lastErrorMessage: "stream disconnected",
      lastReconnectAttempt: {
        attempt: 1,
        delayMs: 500,
        at: expect.any(Date)
      }
    });

    await runtimeClient.emitConnected();
    expect(worker.getStatusSnapshot().status).toBe("connected");

    await worker.stop();
  });

  it("deduplicates repeated runtime deliveries", async () => {
    const accountRepository = new InMemoryAccountRepository();
    const incomingEventRepository = new InMemoryIncomingEventRepository();
    await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550000",
      healthState: "connected"
    });
    const runtimeClient = new ControllableRuntimeClient();
    const logger = createLogger();
    const worker = new InboundIngestionWorker({
      signalRuntimeClient: runtimeClient,
      accountRepository,
      incomingEventRepository,
      logger
    });

    await worker.start();

    const notification = {
      method: "receive",
      params: {
        account: "+14155550000",
        envelope: {
          sourceNumber: "+14155552671",
          dataMessage: {
            message: "hello",
            timestamp: 1700000000000
          }
        }
      }
    };

    await runtimeClient.emit({
      receivedAt: "2026-03-11T12:00:00.000Z",
      notification
    });
    await runtimeClient.emit({
      receivedAt: "2026-03-11T12:05:00.000Z",
      notification
    });

    expect(incomingEventRepository.list()).toHaveLength(1);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ingest.event_deduped"
      }),
      "Inbound runtime event was already persisted."
    );

    await worker.stop();
  });

  it("skips unknown runtime accounts without throwing", async () => {
    const runtimeClient = new ControllableRuntimeClient();
    const logger = createLogger();
    const worker = new InboundIngestionWorker({
      signalRuntimeClient: runtimeClient,
      accountRepository: new InMemoryAccountRepository(),
      incomingEventRepository: new InMemoryIncomingEventRepository(),
      logger
    });

    await worker.start();
    await runtimeClient.emit({
      receivedAt: "2026-03-11T12:00:00.000Z",
      notification: {
        method: "receive",
        params: {
          account: "+14155550099",
          envelope: {
            sourceNumber: "+14155552671",
            dataMessage: {
              message: "hello",
              timestamp: 1700000000000
            }
          }
        }
      }
    });

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ingest.event_skipped_unknown_account",
        runtimeAccountHandle: "+14155550099"
      }),
      "Inbound runtime event could not be mapped to a linked account."
    );

    await worker.stop();
  });

  it("blocks startup when duplicate runtime account handles exist", async () => {
    const accountRepository = new InMemoryAccountRepository({
      duplicateHandles: ["+14155550000"]
    });
    const runtimeClient = new ControllableRuntimeClient();
    const logger = createLogger();
    const worker = new InboundIngestionWorker({
      signalRuntimeClient: runtimeClient,
      accountRepository,
      incomingEventRepository: new InMemoryIncomingEventRepository(),
      logger
    });

    await worker.start();

    expect(runtimeClient.consumeEvents).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ingest.start_blocked_duplicate_accounts",
        duplicateHandles: ["+14155550000"]
      }),
      "Inbound ingestion blocked by duplicate runtime account handles."
    );
  });
});

class ControllableRuntimeClient implements SignalRuntimeClient {
  readonly consumeEvents = vi.fn<SignalRuntimeClient["consumeEvents"]>((options) => {
    this.onEvent = options.onEvent;
    this.onConnected = options.onConnected;
    this.onReconnectAttempt = options.onReconnectAttempt;
    let resolveDone: (() => void) | undefined;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    this.handle = {
      close: () => {
        resolveDone?.();
      },
      done
    };

    return this.handle;
  });

  private onEvent: ((event: SignalRuntimeStreamEvent) => void | Promise<void>) | undefined;
  private onConnected: (() => void | Promise<void>) | undefined;
  private onReconnectAttempt:
    | ((input: { attempt: number; delayMs: number; error: Error }) => void | Promise<void>)
    | undefined;
  private handle: RuntimeEventConsumerHandle | undefined;

  async check(): Promise<{ ok: boolean; latencyMs: number }> {
    return { ok: true, latencyMs: 1 };
  }

  async startLink(): Promise<{ deviceLinkUri: string }> {
    return { deviceLinkUri: "unused" };
  }

  async finishLink(): Promise<{ e164: string; externalAccountRef?: string }> {
    return { e164: "+14155550000" };
  }

  async probeAccount(): Promise<{ health: "connected" | "degraded" | "relink_required"; errorMessage?: string }> {
    return { health: "connected" };
  }

  async sendText(): Promise<{ runtimeTimestampMs?: number; runtimeReceipt?: string }> {
    return {};
  }

  async emit(event: SignalRuntimeStreamEvent): Promise<void> {
    await this.onEvent?.(event);
  }

  async emitConnected(): Promise<void> {
    await this.onConnected?.();
  }

  async emitReconnectAttempt(input: { attempt: number; delayMs: number; error: Error }): Promise<void> {
    await this.onReconnectAttempt?.(input);
  }
}

class InMemoryAccountRepository implements AccountRepository {
  private readonly accounts: Account[] = [];
  private readonly duplicateHandles: string[];

  constructor(input?: { duplicateHandles?: string[] }) {
    this.duplicateHandles = input?.duplicateHandles ?? [];
  }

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
    return [...this.duplicateHandles];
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

function createLogger(): FastifyBaseLogger & { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> } {
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    fatal: vi.fn(),
    trace: vi.fn(),
    child: vi.fn()
  };

  return logger as unknown as FastifyBaseLogger & { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };
}
