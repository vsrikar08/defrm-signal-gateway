import { describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import { REDACTED_LOG_PATHS, buildLoggerOptions } from "../src/lib/logger.js";

class MemoryLogStream {
  readonly entries: string[] = [];

  write(message: string): void {
    this.entries.push(message);
  }
}

describe("logging baseline", () => {
  it("builds logger options with service metadata and redaction paths", () => {
    const loggerOptions = buildLoggerOptions({
      serviceName: "gateway-api",
      nodeEnv: "production"
    });

    expect(loggerOptions.base).toEqual({
      service: "gateway-api",
      env: "production"
    });
    expect(loggerOptions.level).toBe("info");
    expect(loggerOptions.redact).toEqual({
      paths: [...REDACTED_LOG_PATHS],
      censor: "[REDACTED]"
    });
  });

  it("emits JSON request logs with request id and service metadata", async () => {
    const stream = new MemoryLogStream();
    const app = createApp({
      serviceName: "gateway-api",
      nodeEnv: "test",
      loggerStream: stream
    });

    await app.ready();
    await app.inject({
      method: "GET",
      url: "/status",
      headers: {
        "x-request-id": "request-log-test-id"
      }
    });
    await app.close();

    const parsedEntries = stream.entries
      .flatMap((entry) => entry.trim().split("\n"))
      .filter((entry) => entry.length > 0)
      .map((entry) => JSON.parse(entry) as Record<string, unknown>);

    const incomingRequestLog = parsedEntries.find((entry) => entry.msg === "incoming request");
    expect(incomingRequestLog).toBeDefined();
    expect(incomingRequestLog?.service).toBe("gateway-api");
    expect(incomingRequestLog?.env).toBe("test");
    expect(incomingRequestLog?.reqId).toBe("request-log-test-id");
  });
});
