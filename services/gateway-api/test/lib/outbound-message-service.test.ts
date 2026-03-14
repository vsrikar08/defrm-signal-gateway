import { randomUUID } from "node:crypto";

import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it, vi } from "vitest";

import type { SignalRuntimeClient } from "../../src/clients/signal-runtime-client.js";
import type {
  AccountRepository,
  OutboundMessageRepository
} from "../../src/db/repositories/contracts.js";
import type { Account, OutboundMessage } from "../../src/db/schema.js";
import {
  OutboundMessageIdempotencyConflictError,
  OutboundMessageService
} from "../../src/lib/outbound-message-service.js";
import { InMemoryMetricsRegistry } from "../../src/lib/metrics.js";

describe("OutboundMessageService", () => {
  it("serializes concurrent sends for the same account", async () => {
    const accountRepository = new InMemoryAccountRepository();
    const outboundMessageRepository = new InMemoryOutboundMessageRepository();
    const account = await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550010",
      healthState: "connected"
    });

    const started: string[] = [];
    let releaseFirstSend: (() => void) | undefined;
    const firstSendReleased = new Promise<void>((resolve) => {
      releaseFirstSend = resolve;
    });
    const sendText = vi.fn<SignalRuntimeClient["sendText"]>(async ({ text }) => {
      started.push(text);
      if (text === "first") {
        await firstSendReleased;
      }

      return {};
    });

    const service = new OutboundMessageService({
      accountRepository,
      outboundMessageRepository,
      signalRuntimeClient: createRuntimeClient(sendText),
      lockRunner: new InMemoryOutboundMessageLockRunner(outboundMessageRepository)
    });

    const firstPromise = service.sendText({
      tenantId: "tenant-a",
      accountId: account.id,
      clientMessageId: "client-msg-1",
      text: "first",
      recipient: {
        type: "e164",
        e164: "+14155552671"
      }
    });
    const secondPromise = service.sendText({
      tenantId: "tenant-a",
      accountId: account.id,
      clientMessageId: "client-msg-2",
      text: "second",
      recipient: {
        type: "e164",
        e164: "+14155552672"
      }
    });

    await waitFor(() => started.length === 1);
    expect(started).toEqual(["first"]);

    releaseFirstSend?.();
    await Promise.all([firstPromise, secondPromise]);

    expect(started).toEqual(["first", "second"]);
    expect(sendText).toHaveBeenCalledTimes(2);
  });

  it("blocks a concurrent reuse of the same clientMessageId across accounts from double-sending", async () => {
    const accountRepository = new InMemoryAccountRepository();
    const outboundMessageRepository = new InMemoryOutboundMessageRepository();
    const firstAccount = await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550011",
      healthState: "connected"
    });
    const secondAccount = await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550012",
      healthState: "connected"
    });

    let releaseFirstSend: (() => void) | undefined;
    const firstSendReleased = new Promise<void>((resolve) => {
      releaseFirstSend = resolve;
    });
    const sendText = vi.fn<SignalRuntimeClient["sendText"]>(async ({ text }) => {
      if (text === "first payload") {
        await firstSendReleased;
      }

      return {};
    });

    const service = new OutboundMessageService({
      accountRepository,
      outboundMessageRepository,
      signalRuntimeClient: createRuntimeClient(sendText),
      lockRunner: new InMemoryOutboundMessageLockRunner(outboundMessageRepository)
    });

    const firstPromise = service.sendText({
      tenantId: "tenant-a",
      accountId: firstAccount.id,
      clientMessageId: "shared-client-id",
      text: "first payload",
      recipient: {
        type: "e164",
        e164: "+14155552671"
      }
    });

    const secondPromise = service.sendText({
      tenantId: "tenant-a",
      accountId: secondAccount.id,
      clientMessageId: "shared-client-id",
      text: "second payload",
      recipient: {
        type: "e164",
        e164: "+14155552672"
      }
    });

    await waitFor(() => sendText.mock.calls.length === 1);
    releaseFirstSend?.();

    await expect(secondPromise).rejects.toBeInstanceOf(OutboundMessageIdempotencyConflictError);
    await expect(firstPromise).resolves.toEqual(
      expect.objectContaining({
        clientMessageId: "shared-client-id",
        status: "accepted"
      })
    );
    expect(sendText).toHaveBeenCalledTimes(1);
  });

  it("records send metrics and structured logs for accepted, replayed, and failed sends", async () => {
    const accountRepository = new InMemoryAccountRepository();
    const outboundMessageRepository = new InMemoryOutboundMessageRepository();
    const account = await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550013",
      healthState: "connected"
    });
    const metricsRegistry = new InMemoryMetricsRegistry();
    const logger = createLogger();
    const sendText = vi
      .fn<SignalRuntimeClient["sendText"]>()
      .mockResolvedValueOnce({ runtimeReceipt: "runtime-1" })
      .mockRejectedValueOnce(new Error("runtime unavailable"));

    const service = new OutboundMessageService({
      accountRepository,
      outboundMessageRepository,
      signalRuntimeClient: createRuntimeClient(sendText),
      lockRunner: new InMemoryOutboundMessageLockRunner(outboundMessageRepository),
      logger,
      metricsRegistry
    });

    await service.sendText({
      tenantId: "tenant-a",
      accountId: account.id,
      clientMessageId: "client-msg-accepted",
      text: "accepted",
      recipient: {
        type: "e164",
        e164: "+14155552671"
      }
    });

    await service.sendText({
      tenantId: "tenant-a",
      accountId: account.id,
      clientMessageId: "client-msg-accepted",
      text: "accepted",
      recipient: {
        type: "e164",
        e164: "+14155552671"
      }
    });

    await expect(
      service.sendText({
        tenantId: "tenant-a",
        accountId: account.id,
        clientMessageId: "client-msg-failed",
        text: "failed",
        recipient: {
          type: "e164",
          e164: "+14155552672"
        }
      })
    ).rejects.toThrow("Signal runtime unavailable.");

    expect(metricsRegistry.snapshot()).toEqual({
      "send.accepted": 1,
      "send.runtime_failed": 1,
      "ingest.events_received": 0,
      "ingest.events_deduped": 0,
      "events.fetch.calls": 0,
      "events.fetch.rows": 0
    });
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "send.accepted",
        tenantId: "tenant-a",
        accountId: account.id,
        clientMessageId: "client-msg-accepted"
      }),
      "Outbound send accepted."
    );
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "send.idempotent_replay",
        tenantId: "tenant-a",
        accountId: account.id,
        clientMessageId: "client-msg-accepted"
      }),
      "Outbound send returned an existing accepted message."
    );
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "send.runtime_failed",
        tenantId: "tenant-a",
        accountId: account.id,
        clientMessageId: "client-msg-failed"
      }),
      "Outbound send failed because the signal runtime was unavailable."
    );
  });
});

function createRuntimeClient(
  sendText: ReturnType<typeof vi.fn<SignalRuntimeClient["sendText"]>>
): SignalRuntimeClient {
  return {
    check: async () => ({ ok: true, latencyMs: 1 }),
    startLink: async () => ({ deviceLinkUri: "unused" }),
    finishLink: async () => ({ e164: "+14155550000" }),
    probeAccount: async () => ({ health: "connected" }),
    sendText,
    consumeEvents: () => ({
      close: () => {},
      done: Promise.resolve()
    })
  };
}

function createLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    silent: vi.fn(),
    child: vi.fn()
  } as unknown as FastifyBaseLogger;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  throw new Error("timed out waiting for predicate");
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
    throw new Error("not implemented in service tests");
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
    throw new Error("not implemented in service tests");
  }
}

class InMemoryOutboundMessageRepository implements OutboundMessageRepository {
  private messages: OutboundMessage[] = [];

  async create(input: {
    tenantId: string;
    accountId: string;
    clientMessageId: string;
    recipientType: "e164" | "group";
    recipientE164?: string | null;
    recipientGroupId?: string | null;
    textBody: string;
    status?: "accepted" | "runtime_failed";
    runtimeReceipt?: string | null;
    runtimeTimestampMs?: number | null;
    errorCode?: string | null;
    updatedAt?: Date;
  }): Promise<OutboundMessage> {
    const createdAt = new Date();
    const message: OutboundMessage = {
      id: randomUUID(),
      tenantId: input.tenantId,
      accountId: input.accountId,
      clientMessageId: input.clientMessageId,
      recipientType: input.recipientType,
      recipientE164: input.recipientE164 ?? null,
      recipientGroupId: input.recipientGroupId ?? null,
      textBody: input.textBody,
      status: input.status ?? "accepted",
      runtimeReceipt: input.runtimeReceipt ?? null,
      runtimeTimestampMs: input.runtimeTimestampMs ?? null,
      errorCode: input.errorCode ?? null,
      createdAt,
      updatedAt: input.updatedAt ?? createdAt
    };

    this.messages.push(message);
    return message;
  }

  async findByTenantAndClientMessageId(tenantId: string, clientMessageId: string): Promise<OutboundMessage | null> {
    return this.messages.find((message) => message.tenantId === tenantId && message.clientMessageId === clientMessageId) ?? null;
  }
}

class InMemoryOutboundMessageLockRunner {
  private readonly lockQueues = new Map<string, Promise<void>>();
  constructor(private readonly outboundMessageRepository: OutboundMessageRepository) {}

  async runWithSendLocks<T>(
    input: { tenantId: string; clientMessageId: string; accountId: string },
    operation: (outboundMessageRepository: OutboundMessageRepository) => Promise<T>
  ): Promise<T> {
    const releases = [];
    for (const key of buildLockKeys(input)) {
      releases.push(await this.acquire(key));
    }

    try {
      return await operation(this.outboundMessageRepository);
    } finally {
      for (const release of releases.reverse()) {
        release();
      }
    }
  }

  private async acquire(key: string): Promise<() => void> {
    const previous = this.lockQueues.get(key) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });

    this.lockQueues.set(key, previous.then(async () => current));
    await previous;

    return () => {
      releaseCurrent();
    };
  }
}

function buildLockKeys(input: { tenantId: string; clientMessageId: string; accountId: string }): string[] {
  return [`account:${input.accountId}`, `client:${input.tenantId}:${input.clientMessageId}`].sort();
}
