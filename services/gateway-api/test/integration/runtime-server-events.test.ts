import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { HttpSignalRuntimeClient } from "../../src/clients/signal-runtime-client.js";

describe("signal-runtime events stream", () => {
  const runtimes: RuntimeHarness[] = [];

  afterEach(async () => {
    while (runtimes.length > 0) {
      const runtime = runtimes.pop();
      if (runtime !== undefined) {
        await runtime.close();
      }
    }
  });

  it("returns SSE and forwards a runtime notification", async () => {
    const runtime = await RuntimeHarness.start();
    runtimes.push(runtime);

    const response = await fetch(`${runtime.baseUrl}/api/v1/events`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const eventPromise = readSingleSsePayload(response);
    await runtime.emitNotification({
      jsonrpc: "2.0",
      method: "receive",
      params: {
        envelope: {
          source: "+14155550001"
        }
      }
    });

    await expect(eventPromise).resolves.toEqual(
      expect.objectContaining({
        receivedAt: expect.any(String),
        notification: {
          jsonrpc: "2.0",
          method: "receive",
          params: {
            envelope: {
              source: "+14155550001"
            }
          }
        }
      })
    );
  });

  it("fans out one runtime notification to two SSE clients", async () => {
    const runtime = await RuntimeHarness.start();
    runtimes.push(runtime);

    const firstResponse = await fetch(`${runtime.baseUrl}/api/v1/events`);
    const secondResponse = await fetch(`${runtime.baseUrl}/api/v1/events`);

    const firstEvent = readSingleSsePayload(firstResponse);
    const secondEvent = readSingleSsePayload(secondResponse);

    await runtime.emitNotification({
      jsonrpc: "2.0",
      method: "receive",
      params: {
        envelope: {
          source: "+14155550002"
        }
      }
    });

    await expect(firstEvent).resolves.toEqual(
      expect.objectContaining({
        notification: expect.objectContaining({
          params: {
            envelope: {
              source: "+14155550002"
            }
          }
        })
      })
    );
    await expect(secondEvent).resolves.toEqual(
      expect.objectContaining({
        notification: expect.objectContaining({
          params: {
            envelope: {
              source: "+14155550002"
            }
          }
        })
      })
    );
  });

  it("ignores malformed runtime notification lines without crashing the server", async () => {
    const runtime = await RuntimeHarness.start();
    runtimes.push(runtime);

    const response = await fetch(`${runtime.baseUrl}/api/v1/events`);
    const eventPromise = readSingleSsePayload(response);

    await runtime.emitRawLine("{not-json}");
    await runtime.emitNotification({
      jsonrpc: "2.0",
      method: "receive",
      params: {
        envelope: {
          source: "+14155550003"
        }
      }
    });

    await expect(eventPromise).resolves.toEqual(
      expect.objectContaining({
        notification: expect.objectContaining({
          params: {
            envelope: {
              source: "+14155550003"
            }
          }
        })
      })
    );

    const health = await fetch(`${runtime.baseUrl}/api/v1/check`);
    expect(health.status).toBe(200);
  });

  it(
    "reconnects after the event session is killed and resumes consuming events",
    async () => {
      const runtime = await RuntimeHarness.start();
      runtimes.push(runtime);

      const client = new HttpSignalRuntimeClient(
        {
          baseUrl: runtime.baseUrl,
          timeoutMs: 5000
        },
        {
          random: () => 0.5
        }
      );

      let handle: ReturnType<HttpSignalRuntimeClient["consumeEvents"]> | undefined;
      const reconnectAttempts: Array<{ attempt: number; delayMs: number }> = [];
      let resolveReconnect: (() => void) | undefined;
      const reconnectObserved = new Promise<void>((resolve) => {
        resolveReconnect = resolve;
      });
      const received = new Promise<string>((resolve) => {
        handle = client.consumeEvents({
          onReconnectAttempt: async (input) => {
            reconnectAttempts.push({ attempt: input.attempt, delayMs: input.delayMs });
            resolveReconnect?.();
          },
          onEvent: async (event) => {
            const notification = event.notification.params as { envelope?: { source?: string } };
            resolve(notification.envelope?.source ?? "");
            handle?.close();
          }
        });
      });

      await runtime.wait(150);
      await runtime.killEventSession();
      await reconnectObserved;
      await runtime.emitNotification({
        jsonrpc: "2.0",
        method: "receive",
        params: {
          envelope: {
            source: "+14155550004"
          }
        }
      });

    await expect(received).resolves.toBe("+14155550004");
    await handle?.done;
    expect(reconnectAttempts).toEqual([
      {
        attempt: 1,
        delayMs: 500
      }
    ]);
    },
    12000
  );

  it("preserves /check and /rpc behavior while events support is enabled", async () => {
    const runtime = await RuntimeHarness.start();
    runtimes.push(runtime);

    const health = await fetch(`${runtime.baseUrl}/api/v1/check`);
    expect(health.status).toBe(200);

    const client = new HttpSignalRuntimeClient(
      {
        baseUrl: runtime.baseUrl,
        timeoutMs: 5000
      },
      {
        random: () => 0.5
      }
    );
    const result = await client.sendText({
      accountE164: "+14155550000",
      text: "phase-2.2",
      recipient: {
        type: "e164",
        e164: "+14155552671"
      }
    });

    expect(result).toEqual({
      runtimeTimestampMs: 1700000000000,
      runtimeReceipt: "fake-message-id"
    });
    await expect(runtime.readLastSend()).resolves.toEqual({
      account: "+14155550000",
      message: "phase-2.2",
      recipient: ["+14155552671"]
    });
  });
});

class RuntimeHarness {
  readonly baseUrl: string;
  readonly stateDir: string;
  private readonly rootDir: string;
  private readonly process: ChildProcess;

  private constructor(input: {
    baseUrl: string;
    stateDir: string;
    rootDir: string;
    process: ChildProcess;
  }) {
    this.baseUrl = input.baseUrl;
    this.stateDir = input.stateDir;
    this.rootDir = input.rootDir;
    this.process = input.process;
  }

  static async start(): Promise<RuntimeHarness> {
    const port = await findFreePort();
    const rootDir = await mkdtemp(join(tmpdir(), "signal-runtime-test-"));
    const stateDir = join(rootDir, "state");
    const configDir = join(rootDir, "config");
    await mkdir(stateDir, { recursive: true });
    await mkdir(configDir, { recursive: true });

    const runtimeServerPath = resolve(process.cwd(), "../signal-runtime/runtime_server.py");
    const fakeSignalCliPath = resolve(process.cwd(), "test/fixtures/fake-signal-cli.py");

    const runtimeProcess = spawn("python3", [runtimeServerPath], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(port),
        SIGNAL_CLI_BIN: fakeSignalCliPath,
        SIGNAL_CLI_CONFIG_DIR: configDir,
        FAKE_SIGNAL_CLI_STATE_DIR: stateDir,
        PYTHONDONTWRITEBYTECODE: "1"
      },
      stdio: ["ignore", "pipe", "pipe"]
    });

    runtimeProcess.stdout.on("data", () => {});
    runtimeProcess.stderr.on("data", () => {});

    const harness = new RuntimeHarness({
      baseUrl: `http://127.0.0.1:${port}`,
      stateDir,
      rootDir,
      process: runtimeProcess
    });

    await harness.waitUntilReady();
    return harness;
  }

  async emitNotification(payload: Record<string, unknown>): Promise<void> {
    const filePath = join(this.stateDir, `emit-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
    await writeFile(filePath, JSON.stringify(payload), "utf-8");
  }

  async emitRawLine(rawLine: string): Promise<void> {
    const filePath = join(this.stateDir, `emit-raw-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
    await writeFile(filePath, rawLine, "utf-8");
  }

  async killEventSession(): Promise<void> {
    await writeFile(join(this.stateDir, "kill-event-session"), "", "utf-8");
  }

  async readLastSend(): Promise<unknown> {
    const raw = await readFile(join(this.stateDir, "last-send.json"), "utf-8");
    return JSON.parse(raw);
  }

  async wait(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  async close(): Promise<void> {
    if (this.process.exitCode === null && this.process.signalCode === null) {
      this.process.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.process.kill("SIGKILL");
          resolve();
        }, 2000);

        this.process.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    await rm(this.rootDir, { recursive: true, force: true });
  }

  private async waitUntilReady(): Promise<void> {
    const deadline = Date.now() + 5000;

    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${this.baseUrl}/api/v1/check`);
        if (response.status === 200) {
          return;
        }
      } catch {
        // Continue polling until the server is ready.
      }

      if (this.process.exitCode !== null || this.process.signalCode !== null) {
        throw new Error("runtime_server.py exited before becoming ready");
      }

      await this.wait(100);
    }

    throw new Error("timed out waiting for runtime_server.py to become ready");
  }
}

async function findFreePort(): Promise<number> {
  const server = createServer();

  return await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => {
          reject(new Error("failed to allocate test port"));
        });
        return;
      }

      const { port } = address;
      server.close((error) => {
        if (error !== undefined) {
          reject(error);
          return;
        }

        resolve(port);
      });
    });
  });
}

async function readSingleSsePayload(response: Response): Promise<Record<string, unknown>> {
  if (response.body === null) {
    throw new Error("expected SSE response body");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const dataLines: string[] = [];

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      let newlineIndex = buffer.indexOf("\n");

      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex).replace(/\r$/, "");
        buffer = buffer.slice(newlineIndex + 1);

        if (line.length === 0) {
          if (dataLines.length > 0) {
            return JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
          }
        } else if (!line.startsWith(":") && line.startsWith("data:")) {
          dataLines.push(line.slice("data:".length).trimStart());
        }

        newlineIndex = buffer.indexOf("\n");
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore reader cancellation issues during cleanup.
    }
  }

  throw new Error("expected one SSE event");
}
