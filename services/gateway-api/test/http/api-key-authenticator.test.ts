import { describe, expect, it, vi } from "vitest";

import type { ApiKeyRepository } from "../../src/db/repositories/contracts.js";
import type { ApiKey } from "../../src/db/schema.js";
import { ApiKeyAuthenticator, extractBearerToken } from "../../src/http/auth/api-key-authenticator.js";
import { AuthError } from "../../src/http/auth/errors.js";
import { hashApiKey } from "../../src/lib/api-key.js";

interface ApiKeyRepositoryMock extends ApiKeyRepository {
  findByPrefix: ReturnType<typeof vi.fn>;
  touchLastUsedAt: ReturnType<typeof vi.fn>;
}

describe("ApiKeyAuthenticator", () => {
  it("rejects missing authorization header", async () => {
    const repository = createRepositoryMock();
    const authenticator = new ApiKeyAuthenticator({ apiKeyRepository: repository });

    await expect(authenticator.authenticate(undefined)).rejects.toEqual(
      expect.objectContaining({
        name: "AuthError",
        code: "AUTH_INVALID_KEY"
      })
    );
    expect(repository.findByPrefix).not.toHaveBeenCalled();
  });

  it("rejects unknown API key", async () => {
    const rawApiKey = "sgk_live_abc123_abcdefghijklmnopqrstuvwxyz";
    const repository = createRepositoryMock({
      findByPrefix: vi.fn(async () => null)
    });
    const authenticator = new ApiKeyAuthenticator({ apiKeyRepository: repository });

    await expect(authenticator.authenticate(`Bearer ${rawApiKey}`)).rejects.toEqual(
      expect.objectContaining({
        name: "AuthError",
        code: "AUTH_INVALID_KEY"
      })
    );
    expect(repository.findByPrefix).toHaveBeenCalledWith("abc123");
  });

  it("rejects revoked keys", async () => {
    const rawApiKey = "sgk_live_abc123_abcdefghijklmnopqrstuvwxyz";
    const repository = createRepositoryMock({
      findByPrefix: vi.fn(async () =>
        buildApiKey({
          keyPrefix: "abc123",
          keyHash: hashApiKey(rawApiKey, "pepper"),
          status: "revoked"
        })
      )
    });
    const authenticator = new ApiKeyAuthenticator({
      apiKeyRepository: repository,
      apiKeyPepper: "pepper"
    });

    await expect(authenticator.authenticate(`Bearer ${rawApiKey}`)).rejects.toEqual(
      expect.objectContaining({
        name: "AuthError",
        code: "AUTH_REVOKED_KEY"
      })
    );
  });

  it("returns auth context and updates last_used_at for valid keys", async () => {
    const rawApiKey = "sgk_live_abc123_abcdefghijklmnopqrstuvwxyz";
    const repository = createRepositoryMock({
      findByPrefix: vi.fn(async () =>
        buildApiKey({
          keyPrefix: "abc123",
          keyHash: hashApiKey(rawApiKey, "pepper"),
          status: "active",
          tenantId: "tenant-1",
          id: "key-1"
        })
      )
    });
    const authenticator = new ApiKeyAuthenticator({
      apiKeyRepository: repository,
      apiKeyPepper: "pepper"
    });

    const authContext = await authenticator.authenticate(`Bearer ${rawApiKey}`);

    expect(authContext).toEqual({
      tenantId: "tenant-1",
      apiKeyId: "key-1",
      keyPrefix: "abc123"
    });
    expect(repository.touchLastUsedAt).toHaveBeenCalledTimes(1);
    expect(repository.touchLastUsedAt).toHaveBeenCalledWith("key-1", expect.any(Date));
  });

  it("does not fail authentication when last_used_at update fails", async () => {
    const rawApiKey = "sgk_live_abc123_abcdefghijklmnopqrstuvwxyz";
    const updateError = new Error("write failure");
    const repository = createRepositoryMock({
      findByPrefix: vi.fn(async () =>
        buildApiKey({
          keyPrefix: "abc123",
          keyHash: hashApiKey(rawApiKey),
          status: "active"
        })
      ),
      touchLastUsedAt: vi.fn(async () => {
        throw updateError;
      })
    });
    const onLastUsedAtUpdateError = vi.fn();
    const authenticator = new ApiKeyAuthenticator({
      apiKeyRepository: repository
    });

    await expect(
      authenticator.authenticate(`Bearer ${rawApiKey}`, {
        onLastUsedAtUpdateError
      })
    ).resolves.toEqual({
      tenantId: "tenant-1",
      apiKeyId: "key-1",
      keyPrefix: "abc123"
    });

    await vi.waitFor(() => {
      expect(onLastUsedAtUpdateError).toHaveBeenCalledWith(updateError);
    });
  });
});

describe("extractBearerToken", () => {
  it("extracts token from a valid bearer header", () => {
    expect(extractBearerToken("Bearer sgk_live_abc123_abcdefghijklmnopqrstuvwxyz")).toBe(
      "sgk_live_abc123_abcdefghijklmnopqrstuvwxyz"
    );
    expect(extractBearerToken("bearer sgk_live_abc123_abcdefghijklmnopqrstuvwxyz")).toBe(
      "sgk_live_abc123_abcdefghijklmnopqrstuvwxyz"
    );
  });

  it("throws auth error for missing or malformed headers", () => {
    expect(() => extractBearerToken(undefined)).toThrowError(AuthError);
    expect(() => extractBearerToken("Basic abc123")).toThrowError(AuthError);
    expect(() => extractBearerToken("Bearer ")).toThrowError(AuthError);
  });
});

function createRepositoryMock(overrides: Partial<ApiKeyRepositoryMock> = {}): ApiKeyRepositoryMock {
  return {
    create: vi.fn(async () => {
      throw new Error("not used");
    }),
    findByPrefix: vi.fn(async () => null),
    findByTenantAndPrefix: vi.fn(async () => null),
    touchLastUsedAt: vi.fn(async () => {}),
    ...overrides
  };
}

function buildApiKey(overrides: Partial<ApiKey>): ApiKey {
  return {
    id: "key-1",
    tenantId: "tenant-1",
    keyPrefix: "abc123",
    keyHash: "hash",
    status: "active",
    lastUsedAt: null,
    createdAt: new Date("2026-03-04T00:00:00.000Z"),
    updatedAt: new Date("2026-03-04T00:00:00.000Z"),
    ...overrides
  };
}
