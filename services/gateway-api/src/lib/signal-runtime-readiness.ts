import type { SignalRuntimeClient } from "../clients/signal-runtime-client.js";
import type { ReadinessCheck } from "./readiness.js";

export function createSignalRuntimeReadinessCheck(client: SignalRuntimeClient): ReadinessCheck {
  return {
    name: "signal-runtime",
    critical: true,
    run: async () => {
      try {
        await client.check();
        return { status: "up" };
      } catch (error) {
        return {
          status: "down",
          message: error instanceof Error ? error.message : "signal-runtime check failed"
        };
      }
    }
  };
}
