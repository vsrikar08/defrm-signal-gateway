import { describe, expect, it, vi } from "vitest";

import {
  HttpSignalRuntimeClient,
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
});
