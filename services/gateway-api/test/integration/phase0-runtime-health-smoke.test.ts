import { once } from "node:events";
import { createServer, type Server } from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import { createApp } from "../../src/app.js";
import { HttpSignalRuntimeClient } from "../../src/clients/signal-runtime-client.js";
import { createProcessReadinessCheck } from "../../src/lib/readiness.js";
import { createSignalRuntimeReadinessCheck } from "../../src/lib/signal-runtime-readiness.js";

interface RuntimeStub {
  baseUrl: string;
  getCheckRequests: () => number;
  close: () => Promise<void>;
}

describe("phase 0 smoke: gateway to runtime health", () => {
  const apps: ReturnType<typeof createApp>[] = [];
  const runtimeStubs: RuntimeStub[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      if (app !== undefined) {
        await app.close();
      }
    }

    while (runtimeStubs.length > 0) {
      const runtimeStub = runtimeStubs.pop();
      if (runtimeStub !== undefined) {
        await runtimeStub.close();
      }
    }
  });

  it("returns ready when runtime check endpoint is healthy", async () => {
    const runtimeStub = await startRuntimeStub(200);
    runtimeStubs.push(runtimeStub);

    const app = buildApp(runtimeStub.baseUrl);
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
    expect(runtimeStub.getCheckRequests()).toBe(1);
  });

  it("returns unready when runtime check endpoint keeps failing", async () => {
    const runtimeStub = await startRuntimeStub(503);
    runtimeStubs.push(runtimeStub);

    const app = buildApp(runtimeStub.baseUrl);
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
    expect(runtimeStub.getCheckRequests()).toBe(3);
  });
});

function buildApp(runtimeBaseUrl: string): ReturnType<typeof createApp> {
  const signalRuntimeClient = new HttpSignalRuntimeClient(
    {
      baseUrl: runtimeBaseUrl,
      timeoutMs: 1200
    },
    {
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

async function startRuntimeStub(statusCode: number): Promise<RuntimeStub> {
  let checkRequests = 0;
  const server = createServer((request, response) => {
    if (request.url === "/api/v1/check" && request.method === "GET") {
      checkRequests += 1;
      response.statusCode = statusCode;
      response.end();
      return;
    }

    response.statusCode = 404;
    response.end();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();

  if (address === null || typeof address === "string") {
    throw new Error("runtime stub failed to bind a TCP port");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    getCheckRequests: () => checkRequests,
    close: () => closeServer(server)
  };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error !== undefined) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}
