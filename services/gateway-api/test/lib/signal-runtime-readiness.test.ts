import { describe, expect, it } from "vitest";

import type { SignalRuntimeHealthClient } from "../../src/clients/signal-runtime-client.js";
import { createSignalRuntimeReadinessCheck } from "../../src/lib/signal-runtime-readiness.js";

describe("createSignalRuntimeReadinessCheck", () => {
  it("returns an up dependency check when runtime health succeeds", async () => {
    const client: SignalRuntimeHealthClient = {
      check: async () => ({ ok: true, latencyMs: 12 })
    };

    const check = createSignalRuntimeReadinessCheck(client);
    const result = await check.run();

    expect(check.name).toBe("signal-runtime");
    expect(check.critical).toBe(true);
    expect(result).toEqual({ status: "up" });
  });

  it("returns down with error message when runtime health fails", async () => {
    const client: SignalRuntimeHealthClient = {
      check: async () => {
        throw new Error("runtime timeout");
      }
    };

    const check = createSignalRuntimeReadinessCheck(client);
    const result = await check.run();

    expect(result).toEqual({
      status: "down",
      message: "runtime timeout"
    });
  });
});
