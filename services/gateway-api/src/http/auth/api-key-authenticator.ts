import { timingSafeEqual } from "node:crypto";

import type { ApiKeyRepository } from "../../db/repositories/contracts.js";
import { extractApiKeyPrefix, hashApiKey } from "../../lib/api-key.js";
import { AuthError } from "./errors.js";
import type { AuthContext } from "./types.js";

interface ApiKeyAuthenticatorOptions {
  apiKeyRepository: ApiKeyRepository;
  apiKeyPepper?: string;
}

interface AuthenticateOptions {
  onLastUsedAtUpdateError?: (error: unknown) => void;
}

export class ApiKeyAuthenticator {
  private readonly apiKeyRepository: ApiKeyRepository;
  private readonly apiKeyPepper: string;

  constructor(options: ApiKeyAuthenticatorOptions) {
    this.apiKeyRepository = options.apiKeyRepository;
    this.apiKeyPepper = options.apiKeyPepper ?? "";
  }

  async authenticate(
    authorizationHeader: string | undefined,
    options: AuthenticateOptions = {}
  ): Promise<AuthContext> {
    const rawApiKey = extractBearerToken(authorizationHeader);
    const keyPrefix = extractApiKeyPrefix(rawApiKey);
    if (keyPrefix === null) {
      throw new AuthError("AUTH_INVALID_KEY", "Invalid API key.");
    }

    const apiKey = await this.apiKeyRepository.findByPrefix(keyPrefix);
    if (apiKey === null) {
      throw new AuthError("AUTH_INVALID_KEY", "Invalid API key.");
    }

    const computedHash = hashApiKey(rawApiKey, this.apiKeyPepper);
    if (!constantTimeEqual(apiKey.keyHash, computedHash)) {
      throw new AuthError("AUTH_INVALID_KEY", "Invalid API key.");
    }

    if (apiKey.status === "revoked") {
      throw new AuthError("AUTH_REVOKED_KEY", "API key has been revoked.");
    }

    const usedAt = new Date();
    void this.apiKeyRepository.touchLastUsedAt(apiKey.id, usedAt).catch((error) => {
      options.onLastUsedAtUpdateError?.(error);
    });

    return {
      tenantId: apiKey.tenantId,
      apiKeyId: apiKey.id,
      keyPrefix: apiKey.keyPrefix
    };
  }
}

export function extractBearerToken(authorizationHeader: string | undefined): string {
  if (authorizationHeader === undefined) {
    throw new AuthError("AUTH_INVALID_KEY", "Missing bearer token.");
  }

  const match = authorizationHeader.match(/^Bearer\s+(.+)$/i);
  if (match === null) {
    throw new AuthError("AUTH_INVALID_KEY", "Missing bearer token.");
  }

  const token = match[1]?.trim() ?? "";
  if (token.length === 0) {
    throw new AuthError("AUTH_INVALID_KEY", "Missing bearer token.");
  }

  return token;
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, "utf8");
  const rightBuffer = Buffer.from(right, "utf8");

  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }

  return timingSafeEqual(leftBuffer, rightBuffer);
}
