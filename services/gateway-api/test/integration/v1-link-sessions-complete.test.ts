import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../../src/app.js";
import {
  SignalRuntimeRpcTimeoutError,
  type SignalRuntimeClient
} from "../../src/clients/signal-runtime-client.js";
import type {
  AccountRepository,
  ApiKeyRepository,
  LinkSessionRepository
} from "../../src/db/repositories/contracts.js";
import type { Account, ApiKey, LinkSession } from "../../src/db/schema.js";
import { ApiKeyAuthenticator } from "../../src/http/auth/api-key-authenticator.js";
import { hashApiKey } from "../../src/lib/api-key.js";
import { LinkSessionFinishWaiter } from "../../src/lib/link-session-finish-waiter.js";
import v1LinkSessionsRoute from "../../src/routes/v1-link-sessions.js";

const VALID_API_KEY_TENANT_A = "sgk_live_abc123_abcdefghijklmnopqrstuvwxyz";
const VALID_API_KEY_TENANT_B = "sgk_live_def456_abcdefghijklmnopqrstuvwxyz";

describe("POST /v1/link-sessions/:id/complete", () => {
  const apps: ReturnType<typeof createApp>[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      if (app !== undefined) {
        await app.close();
      }
    }
  });

  it("completes pending link session and upserts account", async () => {
    const now = new Date("2026-03-04T20:00:00.000Z");
    const linkSessionRepository = new InMemoryLinkSessionRepository();
    const accountRepository = new InMemoryAccountRepository();
    const session = await linkSessionRepository.create({
      tenantId: "tenant-a",
      status: "pending",
      deviceName: "Gateway Device",
      deviceLinkUri: "sgnl://linkdevice?uuid=1&pub_key=1",
      expiresAt: new Date("2026-03-04T20:10:00.000Z")
    });
    const finishLink = vi.fn(async () => ({ e164: "+14155552671" }));
    const app = await buildApp({
      now: () => now,
      linkSessionRepository,
      accountRepository,
      signalRuntimeClient: createRuntimeClient(finishLink),
      preloadWaiters: [
        {
          linkSessionId: session.id,
          deviceLinkUri: session.deviceLinkUri,
          deviceName: session.deviceName
        }
      ]
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/link-sessions/${session.id}/complete`,
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        deviceName: "  Primary Gateway Device  "
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      accountId: expect.any(String),
      e164: "+14155552671",
      status: "connected"
    });
    expect(finishLink).toHaveBeenCalledWith({
      deviceLinkUri: "sgnl://linkdevice?uuid=1&pub_key=1",
      deviceName: "Gateway Device"
    });

    const updatedSession = await linkSessionRepository.findById(session.id);
    expect(updatedSession?.status).toBe("completed");
    expect(updatedSession?.completedAt?.toISOString()).toBe("2026-03-04T20:00:00.000Z");

    const account = await accountRepository.findByTenantAndE164("tenant-a", "+14155552671");
    expect(account).not.toBeNull();
    expect(account?.linkSessionId).toBe(session.id);
    expect(account?.healthState).toBe("connected");
  });

  it("returns 404 when session does not exist", async () => {
    const linkSessionRepository = new InMemoryLinkSessionRepository();
    const accountRepository = new InMemoryAccountRepository();
    const finishLink = vi.fn(async () => ({ e164: "+14155552671" }));
    const app = await buildApp({
      linkSessionRepository,
      accountRepository,
      signalRuntimeClient: createRuntimeClient(finishLink)
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/link-sessions/${randomUUID()}/complete`,
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        deviceName: "Gateway Device"
      }
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: {
        code: "LINK_SESSION_NOT_FOUND",
        message: "Link session not found.",
        requestId: expect.any(String)
      }
    });
  });

  it("returns 404 when tenant tries to complete another tenant session", async () => {
    const linkSessionRepository = new InMemoryLinkSessionRepository();
    const accountRepository = new InMemoryAccountRepository();
    const session = await linkSessionRepository.create({
      tenantId: "tenant-b",
      status: "pending",
      deviceName: "Gateway Device",
      deviceLinkUri: "sgnl://linkdevice?uuid=2&pub_key=2",
      expiresAt: new Date("2026-03-04T20:10:00.000Z")
    });
    const finishLink = vi.fn(async () => ({ e164: "+14155552671" }));
    const app = await buildApp({
      linkSessionRepository,
      accountRepository,
      signalRuntimeClient: createRuntimeClient(finishLink)
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/link-sessions/${session.id}/complete`,
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        deviceName: "Gateway Device"
      }
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: {
        code: "LINK_SESSION_NOT_FOUND",
        message: "Link session not found.",
        requestId: expect.any(String)
      }
    });
    expect(finishLink).not.toHaveBeenCalled();
  });

  it("marks session expired and returns 409 when completion happens after expiry", async () => {
    const now = new Date("2026-03-04T20:00:00.000Z");
    const linkSessionRepository = new InMemoryLinkSessionRepository();
    const accountRepository = new InMemoryAccountRepository();
    const session = await linkSessionRepository.create({
      tenantId: "tenant-a",
      status: "pending",
      deviceName: "Gateway Device",
      deviceLinkUri: "sgnl://linkdevice?uuid=3&pub_key=3",
      expiresAt: new Date("2026-03-04T19:59:59.000Z")
    });
    const finishLink = vi.fn(async () => ({ e164: "+14155552671" }));
    const app = await buildApp({
      now: () => now,
      linkSessionRepository,
      accountRepository,
      signalRuntimeClient: createRuntimeClient(finishLink),
      preloadWaiters: [
        {
          linkSessionId: session.id,
          deviceLinkUri: session.deviceLinkUri,
          deviceName: session.deviceName
        }
      ]
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/link-sessions/${session.id}/complete`,
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        deviceName: "Gateway Device"
      }
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: {
        code: "LINK_SESSION_EXPIRED",
        message: "Link session has expired.",
        requestId: expect.any(String)
      }
    });
    const updatedSession = await linkSessionRepository.findById(session.id);
    expect(updatedSession?.status).toBe("expired");
    expect(finishLink).toHaveBeenCalledTimes(1);
  });

  it("returns 409 when session status is not pending", async () => {
    const linkSessionRepository = new InMemoryLinkSessionRepository();
    const accountRepository = new InMemoryAccountRepository();
    const session = await linkSessionRepository.create({
      tenantId: "tenant-a",
      status: "superseded",
      deviceName: "Gateway Device",
      deviceLinkUri: "sgnl://linkdevice?uuid=4&pub_key=4",
      expiresAt: new Date("2026-03-04T20:10:00.000Z")
    });
    const finishLink = vi.fn(async () => ({ e164: "+14155552671" }));
    const app = await buildApp({
      linkSessionRepository,
      accountRepository,
      signalRuntimeClient: createRuntimeClient(finishLink)
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/link-sessions/${session.id}/complete`,
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        deviceName: "Gateway Device"
      }
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: {
        code: "LINK_SESSION_NOT_PENDING",
        message: "Link session is not pending.",
        requestId: expect.any(String)
      }
    });
    expect(finishLink).not.toHaveBeenCalled();
  });

  it("returns 409 when finishLink times out but runtime health is still up", async () => {
    const now = new Date("2026-03-04T20:00:00.000Z");
    const linkSessionRepository = new InMemoryLinkSessionRepository();
    const accountRepository = new InMemoryAccountRepository();
    const session = await linkSessionRepository.create({
      tenantId: "tenant-a",
      status: "pending",
      deviceName: "Gateway Device",
      deviceLinkUri: "sgnl://linkdevice?uuid=5&pub_key=5",
      expiresAt: new Date("2026-03-04T20:10:00.000Z")
    });
    const finishLink = vi.fn(async () => {
      throw new SignalRuntimeRpcTimeoutError("finishLink", 5000, "signal-runtime finishLink timeout after 5000ms");
    });
    const app = await buildApp({
      now: () => now,
      linkSessionRepository,
      accountRepository,
      signalRuntimeClient: createRuntimeClient(finishLink),
      preloadWaiters: [
        {
          linkSessionId: session.id,
          deviceLinkUri: session.deviceLinkUri,
          deviceName: session.deviceName
        }
      ]
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/link-sessions/${session.id}/complete`,
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        deviceName: "Gateway Device"
      }
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: {
        code: "LINK_SESSION_AWAITING_SCAN",
        message: "Link session is still awaiting QR scan or approval in Signal. Scan and approve the QR code, then retry before it expires.",
        requestId: expect.any(String),
        details: {
          expiresAt: "2026-03-04T20:10:00.000Z"
        }
      }
    });

    const unchangedSession = await linkSessionRepository.findById(session.id);
    expect(unchangedSession?.status).toBe("pending");
  });

  it("returns 502 when finishLink times out and runtime health check also fails", async () => {
    const now = new Date("2026-03-04T20:00:00.000Z");
    const linkSessionRepository = new InMemoryLinkSessionRepository();
    const accountRepository = new InMemoryAccountRepository();
    const session = await linkSessionRepository.create({
      tenantId: "tenant-a",
      status: "pending",
      deviceName: "Gateway Device",
      deviceLinkUri: "sgnl://linkdevice?uuid=timeout&pub_key=timeout",
      expiresAt: new Date("2026-03-04T20:10:00.000Z")
    });
    const finishLink = vi.fn(async () => {
      throw new SignalRuntimeRpcTimeoutError("finishLink", 5000, "signal-runtime finishLink timeout after 5000ms");
    });
    const app = await buildApp({
      now: () => now,
      linkSessionRepository,
      accountRepository,
      signalRuntimeClient: createRuntimeClient(finishLink, {
        check: async () => {
          throw new Error("runtime check failed");
        }
      }),
      preloadWaiters: [
        {
          linkSessionId: session.id,
          deviceLinkUri: session.deviceLinkUri,
          deviceName: session.deviceName
        }
      ]
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/link-sessions/${session.id}/complete`,
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        deviceName: "Gateway Device"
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
  });

  it("returns existing account payload on repeated completion for completed session", async () => {
    const linkSessionRepository = new InMemoryLinkSessionRepository();
    const accountRepository = new InMemoryAccountRepository();
    const session = await linkSessionRepository.create({
      tenantId: "tenant-a",
      status: "completed",
      deviceName: "Gateway Device",
      deviceLinkUri: "sgnl://linkdevice?uuid=6&pub_key=6",
      expiresAt: new Date("2026-03-04T20:10:00.000Z"),
      completedAt: new Date("2026-03-04T20:01:00.000Z")
    });
    const account = await accountRepository.create({
      tenantId: "tenant-a",
      e164: "+14155552671",
      linkSessionId: session.id,
      healthState: "connected"
    });
    const finishLink = vi.fn(async () => ({ e164: "+14155552671" }));
    const app = await buildApp({
      linkSessionRepository,
      accountRepository,
      signalRuntimeClient: createRuntimeClient(finishLink)
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/link-sessions/${session.id}/complete`,
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        deviceName: "Gateway Device"
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      accountId: account.id,
      e164: "+14155552671",
      status: "connected"
    });
    expect(finishLink).not.toHaveBeenCalled();
  });

  it("re-runs finishLink when session is completed but account row is missing", async () => {
    const now = new Date("2026-03-04T20:02:00.000Z");
    const linkSessionRepository = new InMemoryLinkSessionRepository();
    const accountRepository = new InMemoryAccountRepository();
    const session = await linkSessionRepository.create({
      tenantId: "tenant-a",
      status: "completed",
      deviceName: "Gateway Device",
      deviceLinkUri: "sgnl://linkdevice?uuid=7&pub_key=7",
      expiresAt: new Date("2026-03-04T20:10:00.000Z"),
      completedAt: new Date("2026-03-04T20:01:00.000Z")
    });
    const finishLink = vi.fn(async () => ({ e164: "+14155559999" }));
    const app = await buildApp({
      now: () => now,
      linkSessionRepository,
      accountRepository,
      signalRuntimeClient: createRuntimeClient(finishLink),
      preloadWaiters: [
        {
          linkSessionId: session.id,
          deviceLinkUri: session.deviceLinkUri,
          deviceName: session.deviceName
        }
      ]
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/link-sessions/${session.id}/complete`,
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        deviceName: "Gateway Device"
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      accountId: expect.any(String),
      e164: "+14155559999",
      status: "connected"
    });
    expect(finishLink).toHaveBeenCalledTimes(1);

    const account = await accountRepository.findByTenantAndE164("tenant-a", "+14155559999");
    expect(account).not.toBeNull();
    expect(account?.linkSessionId).toBe(session.id);
  });
});

interface BuildAppOptions {
  now?: () => Date;
  linkSessionRepository: InMemoryLinkSessionRepository;
  accountRepository: InMemoryAccountRepository;
  signalRuntimeClient: SignalRuntimeClient;
  preloadWaiters?: Array<{
    linkSessionId: string;
    deviceLinkUri: string;
    deviceName: string;
  }>;
}

async function buildApp(options: BuildAppOptions): Promise<ReturnType<typeof createApp>> {
  const authenticator = new ApiKeyAuthenticator({
    apiKeyRepository: createApiKeyRepository()
  });
  const linkSessionFinishWaiter = new LinkSessionFinishWaiter({
    runtimeClient: options.signalRuntimeClient
  });
  for (const waiter of options.preloadWaiters ?? []) {
    linkSessionFinishWaiter.begin(waiter);
  }
  const app = createApp({
    nodeEnv: "test",
    apiKeyAuthenticator: authenticator,
    registerV1Routes: async (v1) => {
      await v1.register(v1LinkSessionsRoute, {
        linkSessionRepository: options.linkSessionRepository,
        accountRepository: options.accountRepository,
        signalRuntimeClient: options.signalRuntimeClient,
        linkSessionFinishWaiter,
        linkSessionTtlSeconds: 600,
        ...(options.now === undefined ? {} : { now: options.now })
      });
    }
  });

  await app.ready();
  return app;
}

function createRuntimeClient(
  finishLink: ReturnType<typeof vi.fn<SignalRuntimeClient["finishLink"]>>,
  overrides: Partial<SignalRuntimeClient> = {}
): SignalRuntimeClient {
  return {
    check: async () => ({ ok: true, latencyMs: 1 }),
    startLink: async () => ({ deviceLinkUri: "unused" }),
    finishLink,
    probeAccount: async () => {
      throw new Error("not implemented in complete-link tests");
    },
    sendText: async () => ({}),
    consumeEvents: () => ({
      close: () => {},
      done: Promise.resolve()
    }),
    ...overrides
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

class InMemoryLinkSessionRepository implements LinkSessionRepository {
  private sessions: LinkSession[] = [];

  async create(input: {
    tenantId: string;
    status: "pending" | "completed" | "expired" | "failed" | "superseded";
    deviceName: string;
    deviceLinkUri: string;
    expiresAt: Date;
    completedAt?: Date | null;
    failureReason?: string | null;
  }): Promise<LinkSession> {
    const createdAt = new Date();
    const session: LinkSession = {
      id: randomUUID(),
      tenantId: input.tenantId,
      status: input.status,
      deviceName: input.deviceName,
      deviceLinkUri: input.deviceLinkUri,
      expiresAt: input.expiresAt,
      completedAt: input.completedAt ?? null,
      failureReason: input.failureReason ?? null,
      createdAt,
      updatedAt: createdAt
    };

    this.sessions.push(session);
    return session;
  }

  async findById(id: string): Promise<LinkSession | null> {
    return this.sessions.find((session) => session.id === id) ?? null;
  }

  async findActivePendingByTenant(tenantId: string, now: Date): Promise<LinkSession | null> {
    const byTenant = this.sessions
      .filter((session) => session.tenantId === tenantId)
      .filter((session) => session.status === "pending" && session.expiresAt.getTime() > now.getTime())
      .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime());
    return byTenant[0] ?? null;
  }

  async supersedePendingByTenant(tenantId: string, supersededAt: Date): Promise<number> {
    let count = 0;
    this.sessions = this.sessions.map((session) => {
      if (
        session.tenantId === tenantId &&
        session.status === "pending" &&
        session.expiresAt.getTime() > supersededAt.getTime()
      ) {
        count += 1;
        return {
          ...session,
          status: "superseded",
          updatedAt: supersededAt
        };
      }

      return session;
    });

    return count;
  }

  async markExpired(id: string, expiredAt: Date): Promise<LinkSession | null> {
    const existing = this.sessions.find((session) => session.id === id);
    if (existing === undefined) {
      return null;
    }

    const updated: LinkSession = {
      ...existing,
      status: "expired",
      updatedAt: expiredAt
    };

    this.sessions = this.sessions.map((session) => (session.id === id ? updated : session));
    return updated;
  }

  async markCompleted(id: string, completedAt: Date): Promise<LinkSession | null> {
    const existing = this.sessions.find((session) => session.id === id);
    if (existing === undefined) {
      return null;
    }

    const updated: LinkSession = {
      ...existing,
      status: "completed",
      completedAt,
      updatedAt: completedAt
    };

    this.sessions = this.sessions.map((session) => (session.id === id ? updated : session));
    return updated;
  }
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

  async upsertLinkedAccount(input: {
    tenantId: string;
    e164: string;
    externalAccountRef?: string | null;
    linkSessionId: string;
    healthState?: "connected" | "degraded" | "relink_required";
    touchedAt: Date;
  }): Promise<Account> {
    const existing = this.accounts.find(
      (account) => account.tenantId === input.tenantId && account.e164 === input.e164
    );

    if (existing !== undefined) {
      const updated: Account = {
        ...existing,
        externalAccountRef: input.externalAccountRef ?? null,
        linkSessionId: input.linkSessionId,
        healthState: input.healthState ?? "connected",
        lastHealthError: null,
        updatedAt: input.touchedAt
      };
      this.accounts = this.accounts.map((account) => (account.id === existing.id ? updated : account));
      return updated;
    }

    const createdAt = input.touchedAt;
    const created: Account = {
      id: randomUUID(),
      tenantId: input.tenantId,
      e164: input.e164,
      externalAccountRef: input.externalAccountRef ?? null,
      linkSessionId: input.linkSessionId,
      healthState: input.healthState ?? "connected",
      lastHealthCheckedAt: null,
      lastHealthError: null,
      createdAt,
      updatedAt: createdAt
    };
    this.accounts.push(created);
    return created;
  }

  async findByTenantAndE164(tenantId: string, e164: string): Promise<Account | null> {
    return this.accounts.find((account) => account.tenantId === tenantId && account.e164 === e164) ?? null;
  }

  async findByTenantAndId(tenantId: string, accountId: string): Promise<Account | null> {
    return this.accounts.find((account) => account.tenantId === tenantId && account.id === accountId) ?? null;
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
