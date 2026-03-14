import { describe, expect, it } from "vitest";

import { extractApiKeyPrefix, generateApiKey, hashApiKey } from "../../src/lib/api-key.js";

describe("api-key utilities", () => {
  it("generates sgk_live keys with an extractable prefix", () => {
    const generated = generateApiKey();

    expect(generated.rawKey.startsWith("sgk_live_")).toBe(true);
    expect(extractApiKeyPrefix(generated.rawKey)).toBe(generated.keyPrefix);
  });

  it("returns null for malformed key format", () => {
    expect(extractApiKeyPrefix("sgk_live_onlyprefix")).toBeNull();
    expect(extractApiKeyPrefix("other_live_abcdef_1234567890abcdef")).toBeNull();
  });

  it("hashes keys deterministically with pepper", () => {
    const rawKey = "sgk_live_abc123_abcdefghijklmnopqrstuvwxyz";
    const hashA = hashApiKey(rawKey, "pepper-1");
    const hashB = hashApiKey(rawKey, "pepper-1");
    const hashC = hashApiKey(rawKey, "pepper-2");

    expect(hashA).toBe(hashB);
    expect(hashA).not.toBe(hashC);
  });
});
