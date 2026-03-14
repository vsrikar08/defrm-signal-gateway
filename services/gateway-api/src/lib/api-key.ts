import { createHash, randomBytes } from "node:crypto";

const API_KEY_SCOPE = "sgk_live";

export interface GeneratedApiKey {
  rawKey: string;
  keyPrefix: string;
}

export function generateApiKey(): GeneratedApiKey {
  const keyPrefix = randomBytes(6).toString("hex");
  const secretPart = randomBytes(24).toString("hex");

  return {
    rawKey: `${API_KEY_SCOPE}_${keyPrefix}_${secretPart}`,
    keyPrefix
  };
}

export function extractApiKeyPrefix(rawKey: string): string | null {
  const parts = rawKey.split("_");
  if (parts.length !== 4) {
    return null;
  }

  const scope = parts[0];
  const environment = parts[1];
  const prefix = parts[2];
  const secretPart = parts[3];

  if (scope !== "sgk" || environment !== "live") {
    return null;
  }

  if (!prefix || !secretPart) {
    return null;
  }

  if (prefix.length < 4 || secretPart.length < 16) {
    return null;
  }

  return prefix;
}

export function hashApiKey(rawKey: string, pepper = ""): string {
  return createHash("sha256")
    .update(`${pepper}:${rawKey}`)
    .digest("hex");
}
