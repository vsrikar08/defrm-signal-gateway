import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../../src/app.js";
import type { SignalRuntimeClient } from "../../src/clients/signal-runtime-client.js";
import type {
  AccountRepository,
  ApiKeyRepository,
  OutboundMessageRepository
} from "../../src/db/repositories/contracts.js";
import type { Account, ApiKey, OutboundMessage } from "../../src/db/schema.js";
import { ApiKeyAuthenticator } from "../../src/http/auth/api-key-authenticator.js";
import { OutboundMessageService } from "../../src/lib/outbound-message-service.js";
import { hashApiKey } from "../../src/lib/api-key.js";
import { InMemoryMetricsRegistry } from "../../src/lib/metrics.js";
import v1MessagesRoute from "../../src/routes/v1-messages.js";

const VALID_API_KEY_TENANT_A = "sgk_live_abc123_abcdefghijklmnopqrstuvwxyz";
const VALID_API_KEY_TENANT_B = "sgk_live_def456_abcdefghijklmnopqrstuvwxyz";

describe("POST /v1/messages/send", () => {
  const apps: ReturnType<typeof createApp>[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      if (app !== undefined) {
        await app.close();
      }
    }
  });

  it("accepts direct-recipient sends and persists the outbound row", async () => {
    const accountRepository = new InMemoryAccountRepository();
    const outboundMessageRepository = new InMemoryOutboundMessageRepository();
    const account = await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550001",
      healthState: "connected"
    });
    const sendText = vi.fn<SignalRuntimeClient["sendText"]>(async () => ({
      runtimeReceipt: "runtime-direct-1",
      runtimeTimestampMs: 1700000000000
    }));
    const app = await buildApp({
      accountRepository,
      outboundMessageRepository,
      signalRuntimeClient: createRuntimeClient(sendText)
    });
    apps.push(app);

    const response = await app.inject({
      method: "POST",
      url: "/v1/messages/send",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        accountId: account.id,
        clientMessageId: "client-msg-1",
        text: "hello direct",
        recipient: {
          type: "e164",
          e164: "+14155552671"
        }
      }
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({
      messageId: expect.any(String),
      clientMessageId: "client-msg-1",
      status: "accepted",
      submittedAt: expect.any(String)
    });
    expect(sendText).toHaveBeenCalledWith({
      accountE164: "+14155550001",
      text: "hello direct",
      recipient: {
        type: "e164",
        e164: "+14155552671"
      }
    });

    expect(outboundMessageRepository.list()).toEqual([
      expect.objectContaining({
        tenantId: "tenant-a",
        accountId: account.id,
        clientMessageId: "client-msg-1",
        recipientType: "e164",
        recipientE164: "+14155552671",
        textBody: "hello direct",
        runtimeReceipt: "runtime-direct-1",
        runtimeTimestampMs: 1700000000000
      })
    ]);
  });

  it("accepts group sends", async () => {
    const accountRepository = new InMemoryAccountRepository();
    const outboundMessageRepository = new InMemoryOutboundMessageRepository();
    const account = await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550002",
      healthState: "connected"
    });
    const sendText = vi.fn<SignalRuntimeClient["sendText"]>(async () => ({}));
    const app = await buildApp({
      accountRepository,
      outboundMessageRepository,
      signalRuntimeClient: createRuntimeClient(sendText)
    });
    apps.push(app);

    const response = await app.inject({
      method: "POST",
      url: "/v1/messages/send",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        accountId: account.id,
        clientMessageId: "client-msg-group",
        text: "hello group",
        recipient: {
          type: "group",
          groupId: "group-123"
        }
      }
    });

    expect(response.statusCode).toBe(202);
    expect(sendText).toHaveBeenCalledWith({
      accountE164: "+14155550002",
      text: "hello group",
      recipient: {
        type: "group",
        groupId: "group-123"
      }
    });
  });

  it("returns the same accepted response for duplicate identical requests", async () => {
    const accountRepository = new InMemoryAccountRepository();
    const outboundMessageRepository = new InMemoryOutboundMessageRepository();
    const account = await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550003",
      healthState: "connected"
    });
    const sendText = vi.fn<SignalRuntimeClient["sendText"]>(async () => ({
      runtimeReceipt: "runtime-dup"
    }));
    const app = await buildApp({
      accountRepository,
      outboundMessageRepository,
      signalRuntimeClient: createRuntimeClient(sendText)
    });
    apps.push(app);

    const payload = {
      accountId: account.id,
      clientMessageId: "client-msg-duplicate",
      text: "hello duplicate",
      recipient: {
        type: "e164" as const,
        e164: "+14155552671"
      }
    };

    const firstResponse = await app.inject({
      method: "POST",
      url: "/v1/messages/send",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload
    });
    const secondResponse = await app.inject({
      method: "POST",
      url: "/v1/messages/send",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload
    });

    expect(firstResponse.statusCode).toBe(202);
    expect(secondResponse.statusCode).toBe(202);
    expect(secondResponse.json()).toEqual(firstResponse.json());
    expect(sendText).toHaveBeenCalledTimes(1);
  });

  it("returns 409 for the same clientMessageId with different text", async () => {
    const accountRepository = new InMemoryAccountRepository();
    const outboundMessageRepository = new InMemoryOutboundMessageRepository();
    const account = await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550004",
      healthState: "connected"
    });
    const app = await buildApp({
      accountRepository,
      outboundMessageRepository,
      signalRuntimeClient: createRuntimeClient(vi.fn(async () => ({})))
    });
    apps.push(app);

    await app.inject({
      method: "POST",
      url: "/v1/messages/send",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        accountId: account.id,
        clientMessageId: "client-msg-conflict",
        text: "first text",
        recipient: {
          type: "e164",
          e164: "+14155552671"
        }
      }
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/messages/send",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        accountId: account.id,
        clientMessageId: "client-msg-conflict",
        text: "different text",
        recipient: {
          type: "e164",
          e164: "+14155552671"
        }
      }
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: {
        code: "MESSAGE_IDEMPOTENCY_CONFLICT",
        message: "clientMessageId is already bound to a different request.",
        requestId: expect.any(String)
      }
    });
  });

  it("returns 409 for the same clientMessageId with a different recipient", async () => {
    const accountRepository = new InMemoryAccountRepository();
    const outboundMessageRepository = new InMemoryOutboundMessageRepository();
    const account = await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550005",
      healthState: "connected"
    });
    const app = await buildApp({
      accountRepository,
      outboundMessageRepository,
      signalRuntimeClient: createRuntimeClient(vi.fn(async () => ({})))
    });
    apps.push(app);

    await app.inject({
      method: "POST",
      url: "/v1/messages/send",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        accountId: account.id,
        clientMessageId: "client-msg-recipient-conflict",
        text: "hello",
        recipient: {
          type: "e164",
          e164: "+14155552671"
        }
      }
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/messages/send",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        accountId: account.id,
        clientMessageId: "client-msg-recipient-conflict",
        text: "hello",
        recipient: {
          type: "group",
          groupId: "group-123"
        }
      }
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: {
        code: "MESSAGE_IDEMPOTENCY_CONFLICT",
        message: "clientMessageId is already bound to a different request.",
        requestId: expect.any(String)
      }
    });
  });

  it("returns 404 when the account does not belong to the authenticated tenant", async () => {
    const accountRepository = new InMemoryAccountRepository();
    const outboundMessageRepository = new InMemoryOutboundMessageRepository();
    const tenantBAccount = await accountRepository.create({
      tenantId: "tenant-b",
      e164: "+14155550006",
      healthState: "connected"
    });
    const app = await buildApp({
      accountRepository,
      outboundMessageRepository,
      signalRuntimeClient: createRuntimeClient(vi.fn(async () => ({})))
    });
    apps.push(app);

    const response = await app.inject({
      method: "POST",
      url: "/v1/messages/send",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        accountId: tenantBAccount.id,
        clientMessageId: "client-msg-cross-tenant",
        text: "hello",
        recipient: {
          type: "e164",
          e164: "+14155552671"
        }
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

  it("returns 409 when the account is not connected", async () => {
    const accountRepository = new InMemoryAccountRepository();
    const outboundMessageRepository = new InMemoryOutboundMessageRepository();
    const account = await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550007",
      healthState: "degraded"
    });
    const app = await buildApp({
      accountRepository,
      outboundMessageRepository,
      signalRuntimeClient: createRuntimeClient(vi.fn(async () => ({})))
    });
    apps.push(app);

    const response = await app.inject({
      method: "POST",
      url: "/v1/messages/send",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        accountId: account.id,
        clientMessageId: "client-msg-not-connected",
        text: "hello",
        recipient: {
          type: "e164",
          e164: "+14155552671"
        }
      }
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: {
        code: "ACCOUNT_NOT_CONNECTED",
        message: "Account is not connected.",
        requestId: expect.any(String)
      }
    });
  });

  it("returns 502 on runtime failure and does not persist an outbound row", async () => {
    const accountRepository = new InMemoryAccountRepository();
    const outboundMessageRepository = new InMemoryOutboundMessageRepository();
    const account = await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550008",
      healthState: "connected"
    });
    const app = await buildApp({
      accountRepository,
      outboundMessageRepository,
      signalRuntimeClient: createRuntimeClient(
        vi.fn(async () => {
          throw new Error("connect ECONNREFUSED");
        })
      )
    });
    apps.push(app);

    const response = await app.inject({
      method: "POST",
      url: "/v1/messages/send",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        accountId: account.id,
        clientMessageId: "client-msg-runtime-failure",
        text: "hello",
        recipient: {
          type: "e164",
          e164: "+14155552671"
        }
      }
    });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({
      error: {
        code: "RUNTIME_UNAVAILABLE",
        message: "Signal runtime unavailable.",
        requestId: expect.any(String)
      }
    });
    expect(outboundMessageRepository.list()).toEqual([]);
  });

  it("records send metrics and emits structured send logs", async () => {
    const accountRepository = new InMemoryAccountRepository();
    const outboundMessageRepository = new InMemoryOutboundMessageRepository();
    const account = await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550009",
      healthState: "connected"
    });
    const metricsRegistry = new InMemoryMetricsRegistry();
    const loggerStream = new MemoryLogStream();
    const sendText = vi
      .fn<SignalRuntimeClient["sendText"]>()
      .mockResolvedValueOnce({ runtimeReceipt: "runtime-ok" })
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
    const app = await buildApp({
      accountRepository,
      outboundMessageRepository,
      signalRuntimeClient: createRuntimeClient(sendText),
      metricsRegistry,
      loggerStream
    });
    apps.push(app);

    const payload = {
      accountId: account.id,
      clientMessageId: "client-msg-log",
      text: "hello",
      recipient: {
        type: "e164" as const,
        e164: "+14155552671"
      }
    };

    const accepted = await app.inject({
      method: "POST",
      url: "/v1/messages/send",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload
    });
    const replayed = await app.inject({
      method: "POST",
      url: "/v1/messages/send",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload
    });
    const failed = await app.inject({
      method: "POST",
      url: "/v1/messages/send",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        ...payload,
        clientMessageId: "client-msg-failure"
      }
    });

    expect(accepted.statusCode).toBe(202);
    expect(replayed.statusCode).toBe(202);
    expect(failed.statusCode).toBe(502);
    expect(metricsRegistry.snapshot()).toEqual({
      "send.accepted": 1,
      "send.runtime_failed": 1,
      "ingest.events_received": 0,
      "ingest.events_deduped": 0,
      "events.fetch.calls": 0,
      "events.fetch.rows": 0
    });
    const logs = parseJsonLogs(loggerStream.entries);
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "send.accepted",
        tenantId: "tenant-a",
        accountId: account.id,
        clientMessageId: "client-msg-log",
        recipientType: "e164"
      })
    );
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "send.idempotent_replay",
        tenantId: "tenant-a",
        accountId: account.id,
        clientMessageId: "client-msg-log"
      })
    );
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "send.runtime_failed",
        tenantId: "tenant-a",
        accountId: account.id,
        clientMessageId: "client-msg-failure",
        recipientType: "e164"
      })
    );
  });
});

interface BuildAppOptions {
  accountRepository: InMemoryAccountRepository;
  outboundMessageRepository: InMemoryOutboundMessageRepository;
  signalRuntimeClient: SignalRuntimeClient;
  metricsRegistry?: InMemoryMetricsRegistry;
  loggerStream?: { write(message: string): void };
}

async function buildApp(options: BuildAppOptions): Promise<ReturnType<typeof createApp>> {
  const authenticator = new ApiKeyAuthenticator({
    apiKeyRepository: createApiKeyRepository()
  });
  const outboundMessageService = new OutboundMessageService({
    accountRepository: options.accountRepository,
    outboundMessageRepository: options.outboundMessageRepository,
    signalRuntimeClient: options.signalRuntimeClient,
    lockRunner: new InMemoryOutboundMessageLockRunner(options.outboundMessageRepository),
    ...(options.metricsRegistry === undefined ? {} : { metricsRegistry: options.metricsRegistry })
  });
  const app = createApp({
    nodeEnv: "test",
    ...(options.loggerStream === undefined ? {} : { loggerStream: options.loggerStream }),
    apiKeyAuthenticator: authenticator,
    registerV1Routes: async (v1) => {
      await v1.register(v1MessagesRoute, {
        outboundMessageService
      });
    }
  });

  outboundMessageService.setLogger(app.log);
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
    throw new Error("not implemented in messages tests");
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
    throw new Error("not implemented in messages tests");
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

  list(): OutboundMessage[] {
    return [...this.messages];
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
