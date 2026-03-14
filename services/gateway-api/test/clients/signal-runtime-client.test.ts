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
});
