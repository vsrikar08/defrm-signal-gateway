import { afterEach, describe, expect, it } from "vitest";

import { createApp } from "../../src/app.js";
import type { ApiKeyRepository } from "../../src/db/repositories/contracts.js";
import type { ApiKey } from "../../src/db/schema.js";
import { ApiKeyAuthenticator } from "../../src/http/auth/api-key-authenticator.js";
import { assertTenantScope } from "../../src/http/auth/tenant-scope.js";
import { hashApiKey } from "../../src/lib/api-key.js";

const VALID_API_KEY = "sgk_live_abc123_abcdefghijklmnopqrstuvwxyz";
const REVOKED_API_KEY = "sgk_live_rev123_abcdefghijklmnopqrstuvwxyz";

describe("v1 auth middleware", () => {
  const apps: ReturnType<typeof createApp>[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      if (app !== undefined) {
        await app.close();
      }
    }
  });

  it("returns 401 with error envelope when auth header is missing", async () => {
    const app = await buildApp();

    const response = await app.inject({
      method: "GET",
      url: "/v1/test/tenant-a"
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({
      error: {
        code: "AUTH_INVALID_KEY",
        message: "Missing bearer token.",
        requestId: expect.any(String)
      }
    });
  });

  it("returns 401 for invalid key", async () => {
    const app = await buildApp();

    const response = await app.inject({
      method: "GET",
      url: "/v1/test/tenant-a",
      headers: {
        authorization: "Bearer sgk_live_bad123_notavalidkey"
      }
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({
      error: {
        code: "AUTH_INVALID_KEY",
        message: "Invalid API key.",
        requestId: expect.any(String)
      }
    });
  });

  it("returns 401 for revoked key", async () => {
    const app = await buildApp();

    const response = await app.inject({
      method: "GET",
      url: "/v1/test/tenant-a",
      headers: {
        authorization: `Bearer ${REVOKED_API_KEY}`
      }
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({
      error: {
        code: "AUTH_REVOKED_KEY",
        message: "API key has been revoked.",
        requestId: expect.any(String)
      }
    });
  });

  it("allows valid key and attaches auth context", async () => {
    const app = await buildApp();

    const response = await app.inject({
      method: "GET",
      url: "/v1/test/tenant-a",
      headers: {
        authorization: `Bearer ${VALID_API_KEY}`
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      ok: true,
      tenantId: "tenant-a",
      auth: {
        tenantId: "tenant-a",
        apiKeyId: "key-active",
        keyPrefix: "abc123"
      }
    });
  });

  it("blocks cross-tenant access via tenant scope guard", async () => {
    const app = await buildApp();

    const response = await app.inject({
      method: "GET",
      url: "/v1/test/tenant-b",
      headers: {
        authorization: `Bearer ${VALID_API_KEY}`
      }
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({
      error: {
        code: "TENANT_SCOPE_VIOLATION",
        message: "Resource does not belong to the authenticated tenant.",
        requestId: expect.any(String)
      }
    });
  });
});

async function buildApp(): Promise<ReturnType<typeof createApp>> {
  const repository = createApiKeyRepository();
  const authenticator = new ApiKeyAuthenticator({
    apiKeyRepository: repository
  });
  const app = createApp({
    nodeEnv: "test",
    apiKeyAuthenticator: authenticator,
    registerV1Routes: (v1) => {
      v1.get<{
        Params: {
          tenantId: string;
        };
      }>("/test/:tenantId", async (request) => {
        if (request.authContext === null) {
          throw new Error("auth context missing");
        }

        assertTenantScope(request.authContext, request.params.tenantId);

        return {
          ok: true,
          tenantId: request.params.tenantId,
          auth: request.authContext
        };
      });
    }
  });

  await app.ready();
  return app;
}

function createApiKeyRepository(): ApiKeyRepository {
  const activeKeyHash = hashApiKey(VALID_API_KEY);
  const revokedKeyHash = hashApiKey(REVOKED_API_KEY);
  const byPrefix = new Map<string, ApiKey>([
    [
      "abc123",
      {
        id: "key-active",
        tenantId: "tenant-a",
        keyPrefix: "abc123",
        keyHash: activeKeyHash,
        status: "active",
        lastUsedAt: null,
        createdAt: new Date("2026-03-04T00:00:00.000Z"),
        updatedAt: new Date("2026-03-04T00:00:00.000Z")
      }
    ],
    [
      "rev123",
      {
        id: "key-revoked",
        tenantId: "tenant-a",
        keyPrefix: "rev123",
        keyHash: revokedKeyHash,
        status: "revoked",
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
