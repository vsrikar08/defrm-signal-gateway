import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../../src/app.js";
import type { SignalRuntimeClient } from "../../src/clients/signal-runtime-client.js";
import type {
  AccountRepository,
  ApiKeyRepository,
  LinkSessionRepository
} from "../../src/db/repositories/contracts.js";
import type { ApiKey, LinkSession } from "../../src/db/schema.js";
import { ApiKeyAuthenticator } from "../../src/http/auth/api-key-authenticator.js";
import { hashApiKey } from "../../src/lib/api-key.js";
import { LinkSessionFinishWaiter } from "../../src/lib/link-session-finish-waiter.js";
import v1LinkSessionsRoute from "../../src/routes/v1-link-sessions.js";

const VALID_API_KEY_TENANT_A = "sgk_live_abc123_abcdefghijklmnopqrstuvwxyz";
const VALID_API_KEY_TENANT_B = "sgk_live_def456_abcdefghijklmnopqrstuvwxyz";

describe("POST /v1/link-sessions", () => {
  const apps: ReturnType<typeof createApp>[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      if (app !== undefined) {
        await app.close();
      }
    }
  });

  it("creates a pending link session and returns URI + expiry", async () => {
    const now = new Date("2026-03-04T18:30:00.000Z");
    const linkSessionRepository = new InMemoryLinkSessionRepository();
    const startLink = vi.fn(async () => ({
      deviceLinkUri: "sgnl://linkdevice?uuid=X&pub_key=X"
    }));
    const app = await buildApp({
      now: () => now,
      linkSessionRepository,
      signalRuntimeClient: createRuntimeClient(startLink)
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/link-sessions",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        deviceName: "  Primary Gateway Device  ",
        accountHintE164: "+14155552671"
      }
    });

    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({
      linkSessionId: expect.any(String),
      deviceLinkUri: "sgnl://linkdevice?uuid=X&pub_key=X",
      expiresAt: "2026-03-04T18:40:00.000Z",
      status: "pending"
    });
    expect(startLink).toHaveBeenCalledWith({
      deviceName: "Primary Gateway Device",
      accountHintE164: "+14155552671"
    });

    const sessions = linkSessionRepository.listByTenant("tenant-a");
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.status).toBe("pending");
    expect(sessions[0]?.deviceName).toBe("Primary Gateway Device");
  });

  it("supersedes previous pending session for the same tenant", async () => {
    const now = new Date("2026-03-04T19:00:00.000Z");
    const linkSessionRepository = new InMemoryLinkSessionRepository();
    const startLink = vi
      .fn()
      .mockResolvedValueOnce({ deviceLinkUri: "sgnl://linkdevice?uuid=1&pub_key=1" })
      .mockResolvedValueOnce({ deviceLinkUri: "sgnl://linkdevice?uuid=2&pub_key=2" });
    const app = await buildApp({
      now: () => now,
      linkSessionRepository,
      signalRuntimeClient: createRuntimeClient(startLink)
    });

    await app.inject({
      method: "POST",
      url: "/v1/link-sessions",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        deviceName: "Device One"
      }
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/link-sessions",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        deviceName: "Device Two"
      }
    });

    expect(response.statusCode).toBe(201);
    const sessions = linkSessionRepository.listByTenant("tenant-a");
    expect(sessions).toHaveLength(2);
    const pendingSessions = sessions.filter((session) => session.status === "pending");
    const supersededSessions = sessions.filter((session) => session.status === "superseded");
    expect(pendingSessions).toHaveLength(1);
    expect(pendingSessions[0]?.deviceName).toBe("Device Two");
    expect(supersededSessions).toHaveLength(1);
    expect(supersededSessions[0]?.deviceName).toBe("Device One");
  });

  it("returns 422 VALIDATION_ERROR for invalid payload", async () => {
    const linkSessionRepository = new InMemoryLinkSessionRepository();
    const startLink = vi.fn(async () => ({
      deviceLinkUri: "sgnl://linkdevice?uuid=X&pub_key=X"
    }));
    const app = await buildApp({
      linkSessionRepository,
      signalRuntimeClient: createRuntimeClient(startLink)
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/link-sessions",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        deviceName: "   "
      }
    });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toEqual({
      error: {
        code: "VALIDATION_ERROR",
        message: "deviceName must be non-empty.",
        requestId: expect.any(String)
      }
    });
    expect(startLink).not.toHaveBeenCalled();
    expect(linkSessionRepository.listByTenant("tenant-a")).toHaveLength(0);
  });

  it("returns 502 RUNTIME_UNAVAILABLE when signal runtime call fails", async () => {
    const linkSessionRepository = new InMemoryLinkSessionRepository();
    const startLink = vi.fn(async () => {
      throw new Error("connect ECONNREFUSED");
    });
    const app = await buildApp({
      linkSessionRepository,
      signalRuntimeClient: createRuntimeClient(startLink)
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/link-sessions",
      headers: {
        authorization: `Bearer ${VALID_API_KEY_TENANT_A}`
      },
      payload: {
        deviceName: "Runtime Failure Device"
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
    expect(linkSessionRepository.listByTenant("tenant-a")).toHaveLength(0);
  });
});

interface BuildAppOptions {
  now?: () => Date;
  linkSessionRepository: InMemoryLinkSessionRepository;
  signalRuntimeClient: SignalRuntimeClient;
}

async function buildApp(options: BuildAppOptions): Promise<ReturnType<typeof createApp>> {
  const authenticator = new ApiKeyAuthenticator({
    apiKeyRepository: createApiKeyRepository()
  });
  const app = createApp({
    nodeEnv: "test",
    apiKeyAuthenticator: authenticator,
    registerV1Routes: async (v1) => {
      const linkSessionFinishWaiter = new LinkSessionFinishWaiter({
        runtimeClient: options.signalRuntimeClient
      });
      await v1.register(v1LinkSessionsRoute, {
        linkSessionRepository: options.linkSessionRepository,
        accountRepository: createNoopAccountRepository(),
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
  startLink: ReturnType<typeof vi.fn<SignalRuntimeClient["startLink"]>>
): SignalRuntimeClient {
  return {
    check: async () => ({ ok: true, latencyMs: 1 }),
    startLink,
    finishLink: async () => new Promise<never>(() => {}),
    probeAccount: async () => {
      throw new Error("not implemented in start-link tests");
    },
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

function createNoopAccountRepository(): AccountRepository {
  return {
    create: async () => {
      throw new Error("not implemented in tests");
    },
    upsertLinkedAccount: async () => {
      throw new Error("not implemented in tests");
    },
    findByTenantAndId: async () => null,
    findByTenantAndE164: async () => null,
    findByTenantAndLinkSessionId: async () => null,
    findUniqueByRuntimeAccountHandle: async () => null,
    listDuplicateRuntimeAccountHandles: async () => [],
    listByTenant: async () => [],
    updateHealthSnapshot: async () => null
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

  listByTenant(tenantId: string): LinkSession[] {
    return this.sessions
      .filter((session) => session.tenantId === tenantId)
      .sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime());
  }
}
