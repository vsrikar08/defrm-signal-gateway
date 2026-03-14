import { afterEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import type { ReadinessCheck } from "../src/lib/readiness.js";

describe("gateway-api routes", () => {
  const apps: ReturnType<typeof createApp>[] = [];

  async function buildApp(readinessChecks?: readonly ReadinessCheck[]): Promise<ReturnType<typeof createApp>> {
    const app = createApp({
      nodeEnv: "test",
      ...(readinessChecks === undefined ? {} : { readinessChecks })
    });
    apps.push(app);
    await app.ready();
    return app;
  }

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      if (app !== undefined) {
        await app.close();
      }
    }
  });

  it("GET / returns bootstrap payload", async () => {
    const app = await buildApp();
    const response = await app.inject({ method: "GET", url: "/" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      service: "gateway-api",
      message: "Signal Gateway API bootstrap running"
    });
  });

  it("GET /status returns rich health payload when ready", async () => {
    const app = await buildApp();
    const response = await app.inject({ method: "GET", url: "/status" });
    const payload = response.json() as {
      service: string;
      timestamp: string;
      liveness: {
        status: string;
      };
      readiness: {
        status: string;
        checks: Array<Record<string, unknown>>;
      };
    };

    expect(response.statusCode).toBe(200);
    expect(payload.service).toBe("gateway-api");
    expect(payload.liveness).toEqual({ status: "alive" });
    expect(payload.readiness).toEqual({
      status: "ready",
      checks: [
        {
          name: "process",
          status: "up",
          critical: true,
          latencyMs: expect.any(Number)
        }
      ]
    });
    expect(Number.isNaN(Date.parse(payload.timestamp))).toBe(false);
  });

  it("GET /status returns degraded readiness with HTTP 200 for non-critical degraded checks", async () => {
    const app = await buildApp([
      {
        name: "signal-runtime",
        critical: false,
        run: async () => ({
          status: "degraded",
          message: "runtime timeout"
        })
      }
    ]);

    const response = await app.inject({ method: "GET", url: "/status" });
    const payload = response.json() as {
      readiness: {
        status: string;
        checks: Array<Record<string, unknown>>;
      };
    };

    expect(response.statusCode).toBe(200);
    expect(payload.readiness.status).toBe("degraded");
    expect(payload.readiness.checks).toEqual([
      {
        name: "signal-runtime",
        status: "degraded",
        critical: false,
        latencyMs: expect.any(Number),
        message: "runtime timeout"
      }
    ]);
  });

  it("GET /status includes a degraded ingest-stream check without failing readiness", async () => {
    const app = await buildApp([
      {
        name: "process",
        critical: true,
        run: async () => ({
          status: "up"
        })
      },
      {
        name: "signal-runtime",
        critical: true,
        run: async () => ({
          status: "up"
        })
      },
      {
        name: "ingest-stream",
        critical: false,
        run: async () => ({
          status: "degraded",
          message: "stream reconnect scheduled"
        })
      }
    ]);

    const response = await app.inject({ method: "GET", url: "/status" });
    const payload = response.json() as {
      readiness: {
        status: string;
        checks: Array<Record<string, unknown>>;
      };
    };

    expect(response.statusCode).toBe(200);
    expect(payload.readiness.status).toBe("degraded");
    expect(payload.readiness.checks).toEqual([
      {
        name: "process",
        status: "up",
        critical: true,
        latencyMs: expect.any(Number)
      },
      {
        name: "signal-runtime",
        status: "up",
        critical: true,
        latencyMs: expect.any(Number)
      },
      {
        name: "ingest-stream",
        status: "degraded",
        critical: false,
        latencyMs: expect.any(Number),
        message: "stream reconnect scheduled"
      }
    ]);
  });

  it("GET /status returns unready readiness with HTTP 503 for critical down checks", async () => {
    const app = await buildApp([
      {
        name: "signal-runtime",
        critical: true,
        run: async () => ({
          status: "down",
          message: "runtime unavailable"
        })
      }
    ]);

    const response = await app.inject({ method: "GET", url: "/status" });
    const payload = response.json() as {
      readiness: {
        status: string;
      };
    };

    expect(response.statusCode).toBe(503);
    expect(payload.readiness.status).toBe("unready");
  });

  it("echoes incoming x-request-id on responses", async () => {
    const app = await buildApp();
    const response = await app.inject({
      method: "GET",
      url: "/status",
      headers: {
        "x-request-id": "external-request-id"
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["x-request-id"]).toBe("external-request-id");
  });

  it("generates x-request-id when missing and includes it on error responses", async () => {
    const app = await buildApp();
    const response = await app.inject({
      method: "GET",
      url: "/does-not-exist"
    });

    expect(response.statusCode).toBe(404);
    expect(response.headers["x-request-id"]).toEqual(expect.any(String));
    expect((response.headers["x-request-id"] as string).length).toBeGreaterThan(0);
  });
});
