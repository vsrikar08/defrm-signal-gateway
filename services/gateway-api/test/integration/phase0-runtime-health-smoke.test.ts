import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../../src/app.js";
import { HttpSignalRuntimeClient } from "../../src/clients/signal-runtime-client.js";
import { createProcessReadinessCheck } from "../../src/lib/readiness.js";
import { createSignalRuntimeReadinessCheck } from "../../src/lib/signal-runtime-readiness.js";

describe("phase 0 smoke: gateway to runtime health", () => {
  const apps: ReturnType<typeof createApp>[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      if (app !== undefined) {
        await app.close();
      }
    }
  });

  it("returns ready when runtime check endpoint is healthy", async () => {
    let checkRequests = 0;
    const fetchFn = vi.fn(async () => {
      checkRequests += 1;
      return new Response(null, { status: 200 });
    });

    const app = buildApp(fetchFn);
    apps.push(app);
    await app.ready();

    const response = await app.inject({ method: "GET", url: "/status" });
    const payload = response.json() as {
      readiness: {
        status: string;
      };
    };

    expect(response.statusCode).toBe(200);
    expect(payload.readiness.status).toBe("ready");
    expect(checkRequests).toBe(1);
  });

  it("returns unready when runtime check endpoint keeps failing", async () => {
    let checkRequests = 0;
    const fetchFn = vi.fn(async () => {
      checkRequests += 1;
      return new Response(null, { status: 503 });
    });

    const app = buildApp(fetchFn);
    apps.push(app);
    await app.ready();

    const response = await app.inject({ method: "GET", url: "/status" });
    const payload = response.json() as {
      readiness: {
        status: string;
        checks: Array<{
          name: string;
          status: string;
          message?: string;
        }>;
      };
    };

    expect(response.statusCode).toBe(503);
    expect(payload.readiness.status).toBe("unready");
    expect(payload.readiness.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "signal-runtime",
          status: "down",
          message: "signal-runtime check failed after retries"
        })
      ])
    );
    expect(checkRequests).toBe(3);
  });
});

function buildApp(fetchFn: typeof fetch): ReturnType<typeof createApp> {
  const signalRuntimeClient = new HttpSignalRuntimeClient(
    {
      baseUrl: "http://signal-runtime.railway.internal:8080",
      timeoutMs: 1200
    },
    {
      fetchFn,
      sleep: async () => {},
      random: () => 0.5
    }
  );

  return createApp({
    nodeEnv: "test",
    readinessChecks: [
      createProcessReadinessCheck(),
      createSignalRuntimeReadinessCheck(signalRuntimeClient)
    ]
  });
}
