import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const testDir = dirname(fileURLToPath(import.meta.url));
const serviceRoot = resolve(testDir, "../..");

describe("startup guardrails", () => {
  it("exits non-zero with clear errors when config is invalid", () => {
    const result = spawnSync("node", ["--import", "tsx", "src/server.ts"], {
      cwd: serviceRoot,
      env: {
        ...process.env,
        PORT: "0",
        NODE_ENV: "invalid"
      },
      encoding: "utf8"
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Invalid environment configuration");
    expect(result.stderr).toContain("PORT");
    expect(result.stderr).toContain("NODE_ENV");
  });
});
