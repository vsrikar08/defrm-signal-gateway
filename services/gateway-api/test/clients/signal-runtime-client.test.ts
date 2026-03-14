import { describe, expect, it, vi } from "vitest";

import {
  HttpSignalRuntimeClient,
  SignalRuntimeAccountProbeUnavailableError,
  SignalRuntimeCheckError
} from "../../src/clients/signal-runtime-client.js";

describe("HttpSignalRuntimeClient", () => {
  it("returns success when the first check attempt succeeds", async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 200 }));
    const client = new HttpSignalRuntimeClient(
      {
        baseUrl: "http://signal-runtime.railway.internal:8080",
        timeoutMs: 5000
      },
      { fetchFn }
    );

    const result = await client.check();

    expect(result.ok).toBe(true);
    expect(result.latencyMs).toEqual(expect.any(Number));
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith("http://signal-runtime.railway.internal:8080/api/v1/check", {
      method: "GET",
      signal: expect.any(AbortSignal)
    });
  });

  it("retries failed attempts with exponential backoff and succeeds on final try", async () => {
    const fetchFn = vi
      .fn()
      .mockRejectedValueOnce(new Error("connect ETIMEDOUT"))
      .mockRejectedValueOnce(new Error("connect ECONNRESET"))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const sleep = vi.fn(async () => {});

    const client = new HttpSignalRuntimeClient(
      {
        baseUrl: "http://signal-runtime.railway.internal:8080",
        timeoutMs: 5000
      },
      {
        fetchFn,
        sleep,
        random: () => 0.5
      }
    );

    const result = await client.check();

    expect(result.ok).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenNthCalledWith(1, 100);
    expect(sleep).toHaveBeenNthCalledWith(2, 300);
  });

  it("throws a typed error after all retry attempts fail", async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 503 }));
    const sleep = vi.fn(async () => {});
    const client = new HttpSignalRuntimeClient(
      {
        baseUrl: "http://signal-runtime.railway.internal:8080",
        timeoutMs: 5000
      },
      {
        fetchFn,
        sleep,
        random: () => 0.5
      }
    );

    try {
      await client.check();
      throw new Error("Expected check() to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(SignalRuntimeCheckError);
      expect(error).toEqual(
        expect.objectContaining({
          name: "SignalRuntimeCheckError",
          message: "signal-runtime check failed after retries",
          attempts: 3
        })
      );
    }

    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("calls startLink over JSON-RPC and returns deviceLinkUri", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "abc",
          result: {
            deviceLinkUri: "sgnl://linkdevice?uuid=X&pub_key=X"
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    const client = new HttpSignalRuntimeClient(
      {
        baseUrl: "http://signal-runtime.railway.internal:8080",
        timeoutMs: 5000
      },
      { fetchFn }
    );

    const result = await client.startLink({ deviceName: "Gateway Device" });

    expect(result).toEqual({
      deviceLinkUri: "sgnl://linkdevice?uuid=X&pub_key=X"
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith("http://signal-runtime.railway.internal:8080/api/v1/rpc", {
      method: "POST",
      headers: {
        "content-type": "application/json"
      },
      body: expect.any(String),
      signal: expect.any(AbortSignal)
    });

    const firstCall = fetchFn.mock.calls[0] as unknown[] | undefined;
    if (firstCall === undefined || firstCall.length < 2) {
      throw new Error("expected startLink rpc call arguments");
    }

    const requestInit = firstCall[1] as { body?: unknown };
    if (typeof requestInit.body !== "string") {
      throw new Error("expected rpc request body to be a string");
    }

    const body = JSON.parse(requestInit.body) as Record<string, unknown>;
    expect(body.jsonrpc).toBe("2.0");
    expect(body.method).toBe("startLink");
    expect(typeof body.id).toBe("string");
  });

  it("throws a typed error when startLink fails", async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 503 }));
    const client = new HttpSignalRuntimeClient(
      {
        baseUrl: "http://signal-runtime.railway.internal:8080",
        timeoutMs: 5000
      },
      { fetchFn }
    );

    await expect(client.startLink({ deviceName: "Gateway Device" })).rejects.toEqual(
      expect.objectContaining({
        name: "SignalRuntimeRpcError",
        method: "startLink"
      })
    );
  });

  it("calls finishLink and returns e164 from result.number", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "abc",
          result: {
            number: "+14155552671"
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    const client = new HttpSignalRuntimeClient(
      {
        baseUrl: "http://signal-runtime.railway.internal:8080",
        timeoutMs: 5000
      },
      { fetchFn }
    );

    const result = await client.finishLink({
      deviceLinkUri: "sgnl://linkdevice?uuid=X&pub_key=X",
      deviceName: "Gateway Device"
    });

    expect(result).toEqual({
      e164: "+14155552671"
    });
  });

  it("calls finishLink and accepts e164 alias field", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "abc",
          result: {
            e164: "+14155552671"
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    const client = new HttpSignalRuntimeClient(
      {
        baseUrl: "http://signal-runtime.railway.internal:8080",
        timeoutMs: 5000
      },
      { fetchFn }
    );

    const result = await client.finishLink({
      deviceLinkUri: "sgnl://linkdevice?uuid=X&pub_key=X",
      deviceName: "Gateway Device"
    });

    expect(result).toEqual({
      e164: "+14155552671"
    });
  });

  it("throws a typed error when finishLink result is missing e164", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "abc",
          result: {
            deviceLinkUri: "sgnl://linkdevice?uuid=X&pub_key=X"
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    const client = new HttpSignalRuntimeClient(
      {
        baseUrl: "http://signal-runtime.railway.internal:8080",
        timeoutMs: 5000
      },
      { fetchFn }
    );

    await expect(
      client.finishLink({
        deviceLinkUri: "sgnl://linkdevice?uuid=X&pub_key=X",
        deviceName: "Gateway Device"
      })
    ).rejects.toEqual(
      expect.objectContaining({
        name: "SignalRuntimeRpcError",
        method: "finishLink"
      })
    );
  });

  it("throws a timeout-specific error when finishLink aborts", async () => {
    const fetchFn = vi.fn(async (_input: unknown, init?: Parameters<typeof fetch>[1]) => {
      const signal = init?.signal;
      return await new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      });
    });
    const client = new HttpSignalRuntimeClient(
      {
        baseUrl: "http://signal-runtime.railway.internal:8080",
        timeoutMs: 5
      },
      { fetchFn }
    );

    await expect(
      client.finishLink({
        deviceLinkUri: "sgnl://linkdevice?uuid=X&pub_key=X",
        deviceName: "Gateway Device"
      })
    ).rejects.toEqual(
      expect.objectContaining({
        name: "SignalRuntimeRpcTimeoutError",
        method: "finishLink",
        timeoutMs: 5
      })
    );
  });

  it("calls listDevices for account health probes and returns connected on success", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "abc",
          result: []
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    const client = new HttpSignalRuntimeClient(
      {
        baseUrl: "http://signal-runtime.railway.internal:8080",
        timeoutMs: 5000
      },
      { fetchFn }
    );

    const result = await client.probeAccount({ e164: "+14155552671" });

    expect(result).toEqual({ health: "connected" });
    const firstCall = fetchFn.mock.calls[0] as unknown[] | undefined;
    if (firstCall === undefined || firstCall.length < 2) {
      throw new Error("expected probeAccount rpc call arguments");
    }

    const requestInit = firstCall[1] as { body?: unknown };
    if (typeof requestInit.body !== "string") {
      throw new Error("expected rpc request body to be a string");
    }

    const body = JSON.parse(requestInit.body) as Record<string, unknown>;
    expect(body.method).toBe("listDevices");
    expect(body.params).toEqual({ account: "+14155552671" });
  });

  it("returns relink_required when the runtime reports the account is not registered", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "abc",
          error: {
            message: "Account not registered on this device"
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    const client = new HttpSignalRuntimeClient(
      {
        baseUrl: "http://signal-runtime.railway.internal:8080",
        timeoutMs: 5000
      },
      { fetchFn }
    );

    const result = await client.probeAccount({ e164: "+14155552671" });

    expect(result).toEqual({
      health: "relink_required",
      errorMessage: "signal-runtime listDevices rpc error: Account not registered on this device"
    });
  });

  it("falls back to runtime check when listDevices is unsupported", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "abc",
            error: {
              message: "Method not found"
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const client = new HttpSignalRuntimeClient(
      {
        baseUrl: "http://signal-runtime.railway.internal:8080",
        timeoutMs: 5000
      },
      { fetchFn }
    );

    const result = await client.probeAccount({ e164: "+14155552671" });

    expect(result).toEqual({ health: "connected" });
    expect(fetchFn).toHaveBeenNthCalledWith(2, "http://signal-runtime.railway.internal:8080/api/v1/check", {
      method: "GET",
      signal: expect.any(AbortSignal)
    });
  });

  it("throws a typed unavailable error when both the account probe and runtime check fail", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValue(new Response(null, { status: 503 }));
    const sleep = vi.fn(async () => {});
    const client = new HttpSignalRuntimeClient(
      {
        baseUrl: "http://signal-runtime.railway.internal:8080",
        timeoutMs: 5000
      },
      {
        fetchFn,
        sleep,
        random: () => 0.5
      }
    );

    await expect(client.probeAccount({ e164: "+14155552671" })).rejects.toBeInstanceOf(
      SignalRuntimeAccountProbeUnavailableError
    );
  });

  it("maps direct-recipient sendText requests onto the runtime send RPC", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "abc",
          result: {
            timestamp: 1700000000000,
            messageId: "msg-123"
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    const client = new HttpSignalRuntimeClient(
      {
        baseUrl: "http://signal-runtime.railway.internal:8080",
        timeoutMs: 5000
      },
      { fetchFn }
    );

    const result = await client.sendText({
      accountE164: "+14155550000",
      text: "hello",
      recipient: {
        type: "e164",
        e164: "+14155552671"
      }
    });

    expect(result).toEqual({
      runtimeTimestampMs: 1700000000000,
      runtimeReceipt: "msg-123"
    });

    const firstCall = fetchFn.mock.calls[0] as unknown[] | undefined;
    if (firstCall === undefined || firstCall.length < 2) {
      throw new Error("expected sendText rpc call arguments");
    }

    const requestInit = firstCall[1] as { body?: unknown };
    if (typeof requestInit.body !== "string") {
      throw new Error("expected rpc request body to be a string");
    }

    const body = JSON.parse(requestInit.body) as Record<string, unknown>;
    expect(body.method).toBe("send");
    expect(body.params).toEqual({
      account: "+14155550000",
      message: "hello",
      recipient: ["+14155552671"]
    });
  });

  it("maps group sendText requests onto the runtime send RPC", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "abc",
          result: {}
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    const client = new HttpSignalRuntimeClient(
      {
        baseUrl: "http://signal-runtime.railway.internal:8080",
        timeoutMs: 5000
      },
      { fetchFn }
    );

    const result = await client.sendText({
      accountE164: "+14155550000",
      text: "hello group",
      recipient: {
        type: "group",
        groupId: "group-123"
      }
    });

    expect(result).toEqual({});

    const firstCall = fetchFn.mock.calls[0] as unknown[] | undefined;
    if (firstCall === undefined || firstCall.length < 2) {
      throw new Error("expected sendText rpc call arguments");
    }

    const requestInit = firstCall[1] as { body?: unknown };
    if (typeof requestInit.body !== "string") {
      throw new Error("expected rpc request body to be a string");
    }

    const body = JSON.parse(requestInit.body) as Record<string, unknown>;
    expect(body.params).toEqual({
      account: "+14155550000",
      message: "hello group",
      groupId: "group-123"
    });
  });

  it("surfaces typed runtime errors when sendText fails", async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 503 }));
    const client = new HttpSignalRuntimeClient(
      {
        baseUrl: "http://signal-runtime.railway.internal:8080",
        timeoutMs: 5000
      },
      { fetchFn }
    );

    await expect(
      client.sendText({
        accountE164: "+14155550000",
        text: "hello",
        recipient: {
          type: "e164",
          e164: "+14155552671"
        }
      })
    ).rejects.toEqual(
      expect.objectContaining({
        name: "SignalRuntimeRpcError",
        method: "send"
      })
    );
  });

  it("consumes runtime_event SSE frames and ignores heartbeat comments", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(
        createSseBody([
          ": keepalive\n\n",
          'event: runtime_event\ndata: {"receivedAt":"2026-03-10T20:00:00.000Z","notification":{"method":"receive","params":{"envelope":{"source":"+14155552671"}}}}\n\n'
        ]),
        {
          status: 200,
          headers: {
            "content-type": "text/event-stream"
          }
        }
      )
    );
    const client = new HttpSignalRuntimeClient(
      {
        baseUrl: "http://signal-runtime.railway.internal:8080",
        timeoutMs: 5000
      },
      { fetchFn }
    );

    let handle: ReturnType<HttpSignalRuntimeClient["consumeEvents"]> | undefined;
    const received = new Promise<Record<string, unknown>>((resolve) => {
      handle = client.consumeEvents({
        onEvent: async (event) => {
          resolve(event.notification);
          handle?.close();
        }
      });
    });

    await expect(received).resolves.toEqual({
      method: "receive",
      params: {
        envelope: {
          source: "+14155552671"
        }
      }
    });
    await handle?.done;
  });

  it("drops malformed JSON SSE payloads and continues consuming later frames", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchFn = vi.fn(async () =>
      new Response(
        createSseBody([
          "event: runtime_event\ndata: {not-valid-json}\n\n",
          'event: runtime_event\ndata: {"receivedAt":"2026-03-10T20:00:01.000Z","notification":{"method":"receive","params":{"envelope":{"source":"+14155550001"}}}}\n\n'
        ]),
        {
          status: 200,
          headers: {
            "content-type": "text/event-stream"
          }
        }
      )
    );
    const client = new HttpSignalRuntimeClient(
      {
        baseUrl: "http://signal-runtime.railway.internal:8080",
        timeoutMs: 5000
      },
      { fetchFn }
    );

    let handle: ReturnType<HttpSignalRuntimeClient["consumeEvents"]> | undefined;
    const received = new Promise<string>((resolve) => {
      handle = client.consumeEvents({
        onEvent: async (event) => {
          const notification = event.notification.params as { envelope?: { source?: string } };
          resolve(notification.envelope?.source ?? "");
          handle?.close();
        }
      });
    });

    await expect(received).resolves.toBe("+14155550001");
    await handle?.done;
    expect(warn).toHaveBeenCalledOnce();
  });

  it("reconnects after stream termination and resumes consuming events", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(createSseBody([]), {
          status: 200,
          headers: { "content-type": "text/event-stream" }
        })
      )
      .mockResolvedValueOnce(
        new Response(
          createSseBody([
            'event: runtime_event\ndata: {"receivedAt":"2026-03-10T20:00:02.000Z","notification":{"method":"receive","params":{"envelope":{"source":"+14155550002"}}}}\n\n'
          ]),
          {
            status: 200,
            headers: { "content-type": "text/event-stream" }
          }
        )
      );
    const onReconnectAttempt = vi.fn(async () => {});
    const client = new HttpSignalRuntimeClient(
      {
        baseUrl: "http://signal-runtime.railway.internal:8080",
        timeoutMs: 5000
      },
      {
        fetchFn,
        random: () => 0.5
      }
    );

    let handle: ReturnType<HttpSignalRuntimeClient["consumeEvents"]> | undefined;
    const received = new Promise<string>((resolve) => {
      handle = client.consumeEvents({
        onReconnectAttempt,
        onEvent: async (event) => {
          const notification = event.notification.params as { envelope?: { source?: string } };
          resolve(notification.envelope?.source ?? "");
          handle?.close();
        }
      });
    });

    await expect(received).resolves.toBe("+14155550002");
    await handle?.done;
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(onReconnectAttempt).toHaveBeenCalledTimes(1);
    expect(onReconnectAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        attempt: 1,
        delayMs: 500
      })
    );
  });
});

function createSseBody(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();

  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }

      controller.close();
    }
  });
}
