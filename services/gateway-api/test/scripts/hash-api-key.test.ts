import { describe, expect, it } from "vitest";

import { hashApiKey } from "../../src/lib/api-key.js";
import { resolveHashedApiKeyOutput } from "../../src/scripts/hash-api-key.js";

const validRawKey = "sgk_live_abc123_abcdefghijklmnopqrstuvwxyz";

describe("hash-api-key script helper", () => {
  it("returns keyPrefix and keyHash for a valid raw key", () => {
    const result = resolveHashedApiKeyOutput({
      RAW_API_KEY: validRawKey,
      API_KEY_PEPPER: "pepper-1"
    });

    expect(result).toEqual({
      keyPrefix: "abc123",
      keyHash: hashApiKey(validRawKey, "pepper-1")
    });
  });

  it("returns a different deterministic hash when pepper changes", () => {
    const withPepperA = resolveHashedApiKeyOutput({
      RAW_API_KEY: validRawKey,
      API_KEY_PEPPER: "pepper-a"
    });
    const withPepperB = resolveHashedApiKeyOutput({
      RAW_API_KEY: validRawKey,
      API_KEY_PEPPER: "pepper-b"
    });

    expect(withPepperA.keyHash).not.toBe(withPepperB.keyHash);
  });

  it("throws when RAW_API_KEY is missing", () => {
    expect(() => resolveHashedApiKeyOutput({})).toThrowError("RAW_API_KEY is required");
  });

  it("throws when RAW_API_KEY is malformed", () => {
    expect(() =>
      resolveHashedApiKeyOutput({
        RAW_API_KEY: "sgk_live_bad"
      })
    ).toThrowError("RAW_API_KEY must match sgk_live_<prefix>_<secret>");
  });
});
