import { pathToFileURL } from "node:url";

import { extractApiKeyPrefix, hashApiKey } from "../lib/api-key.js";

export interface HashedApiKeyOutput {
  keyPrefix: string;
  keyHash: string;
}

export function resolveHashedApiKeyOutput(env: Record<string, string | undefined>): HashedApiKeyOutput {
  const rawApiKey = env.RAW_API_KEY?.trim() ?? "";
  const pepper = env.API_KEY_PEPPER?.trim() ?? "";

  if (rawApiKey.length === 0) {
    throw new Error("RAW_API_KEY is required");
  }

  const keyPrefix = extractApiKeyPrefix(rawApiKey);
  if (keyPrefix === null) {
    throw new Error("RAW_API_KEY must match sgk_live_<prefix>_<secret>");
  }

  const keyHash = hashApiKey(rawApiKey, pepper);

  return {
    keyPrefix,
    keyHash
  };
}

async function run(): Promise<void> {
  const output = resolveHashedApiKeyOutput(process.env);

  process.stdout.write(`keyPrefix=${output.keyPrefix}\n`);
  process.stdout.write(`keyHash=${output.keyHash}\n`);
}

if (isDirectExecution()) {
  run().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`API key hash failed: ${message}\n`);
    process.exit(1);
  });
}

function isDirectExecution(): boolean {
  const entrypoint = process.argv[1];
  if (entrypoint === undefined) {
    return false;
  }

  return import.meta.url === pathToFileURL(entrypoint).href;
}
