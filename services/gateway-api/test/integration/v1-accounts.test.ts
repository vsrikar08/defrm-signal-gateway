import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../../src/app.js";
import type { SignalRuntimeClient } from "../../src/clients/signal-runtime-client.js";
import { SignalRuntimeAccountProbeUnavailableError } from "../../src/clients/signal-runtime-client.js";
import type { AccountRepository, ApiKeyRepository } from "../../src/db/repositories/contracts.js";
import type { Account, ApiKey } from "../../src/db/schema.js";
import { ApiKeyAuthenticator } from "../../src/http/auth/api-key-authenticator.js";
import { AccountHealthResolver } from "../../src/lib/account-health-resolver.js";
import { hashApiKey } from "../../src/lib/api-key.js";
import v1AccountsRoute from "../../src/routes/v1-accounts.js";

const VALID_API_KEY_TENANT_A = "sgk_live_abc123_abcdefghijklmnopqrstuvwxyz";
const VALID_API_KEY_TENANT_B = "sgk_live_def456_abcdefghijklmnopqrstuvwxyz";

describe("GET /v1/accounts", () => {
  const apps: ReturnType<typeof createApp>[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      if (app !== undefined) {
        await app.close();
      }
    }
  });

  it("returns tenant accounts in created-at order", async () => {
    const accountRepository = new InMemoryAccountRepository();
    await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550002",
      healthState: "connected",
      createdAt: new Date("2026-03-05T02:01:00.000Z")
    });
    await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550003",
      healthState: "degraded",
      createdAt: new Date("2026-03-05T02:02:00.000Z")
    });
    await accountRepository.create({
      tenantId: "tenant-b",
      e164: "+14155559999",
      healthState: "connected",
      createdAt: new Date("2026-03-05T02:03:00.000Z")
    });

    const probeAccount = vi.fn<SignalRuntimeClient["probeAccount"]>(async ({ e164 }) => ({
      health: e164 === "+14155550002" ? "connected" : "degraded"
    }));
    const app = await buildApp({
      accountRepository,
      signalRuntimeClient: createRuntimeClient(probeAccount),
      now: () => new Date("2026-03-05T03:00:00.000Z")
    });
    apps.push(app);

    const response = await app.inject({
      method: "GET",
      url: "/v1/accounts",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      accounts: [
        {
          accountId: expect.any(String),
          e164: "+14155550002",
          health: "connected",
          lastHealthCheckedAt: "2026-03-05T03:00:00.000Z"
        },
        {
          accountId: expect.any(String),
          e164: "+14155550003",
          health: "degraded",
          lastHealthCheckedAt: "2026-03-05T03:00:00.000Z"
        }
      ]
    });
    expect(probeAccount).toHaveBeenCalledTimes(2);
  });

  it("does not probe accounts with fresh cached health", async () => {
    const accountRepository = new InMemoryAccountRepository();
    await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550004",
      healthState: "relink_required",
      lastHealthCheckedAt: new Date("2026-03-05T02:59:45.000Z")
    });
    const probeAccount = vi.fn<SignalRuntimeClient["probeAccount"]>(async () => ({ health: "connected" }));
    const app = await buildApp({
      accountRepository,
      signalRuntimeClient: createRuntimeClient(probeAccount),
      now: () => new Date("2026-03-05T03:00:00.000Z")
    });
    apps.push(app);

    const response = await app.inject({
      method: "GET",
      url: "/v1/accounts",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      accounts: [
        {
          accountId: expect.any(String),
          e164: "+14155550004",
          health: "relink_required",
          lastHealthCheckedAt: "2026-03-05T02:59:45.000Z"
        }
      ]
    });
    expect(probeAccount).not.toHaveBeenCalled();
  });

  it("returns degraded fallback during runtime outage without failing the endpoint", async () => {
    const accountRepository = new InMemoryAccountRepository();
    await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550005",
      healthState: "connected"
    });
    await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155550006",
      healthState: "degraded"
    });

    const probeAccount = vi
      .fn<SignalRuntimeClient["probeAccount"]>()
      .mockRejectedValueOnce(new SignalRuntimeAccountProbeUnavailableError("runtime unavailable"));
    const app = await buildApp({
      accountRepository,
      signalRuntimeClient: createRuntimeClient(probeAccount),
      now: () => new Date("2026-03-05T03:00:00.000Z")
    });
    apps.push(app);

    const response = await app.inject({
      method: "GET",
      url: "/v1/accounts",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      accounts: [
        {
          accountId: expect.any(String),
          e164: "+14155550005",
          health: "connected",
          lastHealthCheckedAt: null
        },
        {
          accountId: expect.any(String),
          e164: "+14155550006",
          health: "degraded",
          lastHealthCheckedAt: null
        }
      ]
    });
    expect(probeAccount).toHaveBeenCalledTimes(1);
  });

  it("returns an empty list when the tenant has no accounts", async () => {
    const accountRepository = new InMemoryAccountRepository();
    const probeAccount = vi.fn<SignalRuntimeClient["probeAccount"]>(async () => ({ health: "connected" }));
    const app = await buildApp({
      accountRepository,
      signalRuntimeClient: createRuntimeClient(probeAccount)
    });
    apps.push(app);

    const response = await app.inject({
      method: "GET",
      url: "/v1/accounts",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ accounts: [] });
    expect(probeAccount).not.toHaveBeenCalled();
  });
});

interface BuildAppOptions {
  accountRepository: InMemoryAccountRepository;
  signalRuntimeClient: SignalRuntimeClient;
  now?: () => Date;
}

async function buildApp(options: BuildAppOptions): Promise<ReturnType<typeof createApp>> {
  const authenticator = new ApiKeyAuthenticator({
    apiKeyRepository: createApiKeyRepository()
  });
  const accountHealthResolver = new AccountHealthResolver({
    accountRepository: options.accountRepository,
    signalRuntimeClient: options.signalRuntimeClient,
    ttlSeconds: 30,
    ...(options.now === undefined ? {} : { now: options.now })
  });
  const app = createApp({
    nodeEnv: "test",
    apiKeyAuthenticator: authenticator,
    registerV1Routes: async (v1) => {
      await v1.register(v1AccountsRoute, {
        accountRepository: options.accountRepository,
        accountHealthResolver
      });
    }
  });

  await app.ready();
  return app;
}

function createRuntimeClient(
  probeAccount: ReturnType<typeof vi.fn<SignalRuntimeClient["probeAccount"]>>
): SignalRuntimeClient {
  return {
    check: async () => ({ ok: true, latencyMs: 1 }),
    startLink: async () => ({ deviceLinkUri: "unused" }),
    finishLink: async () => ({ e164: "+14155550000" }),
    probeAccount,
    sendText: async () => ({}),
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
    lastHealthCheckedAt?: Date | null;
    createdAt?: Date;
  }): Promise<Account> {
    const createdAt = input.createdAt ?? new Date();
    const account: Account = {
      id: randomUUID(),
      tenantId: input.tenantId,
      e164: input.e164,
      externalAccountRef: input.externalAccountRef ?? null,
      linkSessionId: input.linkSessionId ?? null,
      healthState: input.healthState ?? "degraded",
      lastHealthCheckedAt: input.lastHealthCheckedAt ?? null,
      lastHealthError: null,
      createdAt,
      updatedAt: createdAt
    };

    this.accounts.push(account);
    return account;
  }

  async upsertLinkedAccount(): Promise<Account> {
    throw new Error("not implemented in accounts tests");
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
    return this.accounts
      .filter((account) => account.tenantId === tenantId)
      .sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime());
  }

  async updateHealthSnapshot(input: {
    accountId: string;
    healthState: "connected" | "degraded" | "relink_required";
    checkedAt: Date;
    errorMessage?: string | null;
  }): Promise<Account | null> {
    const existing = this.accounts.find((account) => account.id === input.accountId);
    if (existing === undefined) {
      return null;
    }

    const updated: Account = {
      ...existing,
      healthState: input.healthState,
      lastHealthCheckedAt: input.checkedAt,
      lastHealthError: input.errorMessage ?? null,
      updatedAt: input.checkedAt
    };

    this.accounts = this.accounts.map((account) => (account.id === existing.id ? updated : account));
    return updated;
  }
}
