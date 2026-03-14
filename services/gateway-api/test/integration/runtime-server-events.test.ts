import { afterEach, describe, expect, it } from "vitest";

import { HttpSignalRuntimeClient } from "../../src/clients/signal-runtime-client.js";
import { RuntimeHarness } from "../support/runtime-harness.js";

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
