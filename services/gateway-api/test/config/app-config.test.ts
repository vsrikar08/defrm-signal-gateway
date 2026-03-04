import { describe, expect, it } from "vitest";

import { ConfigValidationError, loadAppConfig } from "../../src/config/app-config.js";

describe("loadAppConfig", () => {
  it("returns defaults for required config and derived runtime URL", () => {
    const config = loadAppConfig({
      DATABASE_URL: "postgresql://user:pass@localhost:5432/gateway"
    });

    expect(config.serviceName).toBe("gateway-api");
    expect(config.nodeEnv).toBe("development");
    expect(config.port).toBe(3000);
    expect(config.signalRuntime).toEqual({
      serviceName: "signal-runtime",
      protocol: "http",
      port: 8080,
      timeoutMs: 5000,
      host: "signal-runtime.railway.internal",
      baseUrl: "http://signal-runtime.railway.internal:8080"
    });
    expect(config.databaseUrl).toBe("postgresql://user:pass@localhost:5432/gateway");
    expect(config.launchFreeze).toBeUndefined();
  });

  it("accepts explicit overrides and optional placeholders", () => {
    const config = loadAppConfig({
      NODE_ENV: "production",
      PORT: "8081",
      SIGNAL_RUNTIME_SERVICE_NAME: "signal-runtime-prod",
      SIGNAL_RUNTIME_PROTOCOL: "https",
      SIGNAL_RUNTIME_PORT: "8443",
      SIGNAL_RUNTIME_TIMEOUT_MS: "8000",
      DATABASE_URL: "postgresql://user:pass@localhost:5432/gateway",
      API_KEY_PEPPER: "pepper-value",
      LINK_SESSION_TTL_SECONDS: "600",
      ACCOUNT_HEALTH_CACHE_TTL_SECONDS: "30",
      INCOMING_EVENT_RETENTION_DAYS: "14",
      LAUNCH_FREEZE: "true",
      INGEST_PAUSE: "false",
      READ_ONLY_MODE: "true",
      SEND_GLOBAL_RATE_LIMIT_PER_MIN: "120"
    });

    expect(config.nodeEnv).toBe("production");
    expect(config.port).toBe(8081);
    expect(config.signalRuntime.baseUrl).toBe("https://signal-runtime-prod.railway.internal:8443");
    expect(config.databaseUrl).toBe("postgresql://user:pass@localhost:5432/gateway");
    expect(config.apiKeyPepper).toBe("pepper-value");
    expect(config.linkSessionTtlSeconds).toBe(600);
    expect(config.accountHealthCacheTtlSeconds).toBe(30);
    expect(config.incomingEventRetentionDays).toBe(14);
    expect(config.launchFreeze).toBe(true);
    expect(config.ingestPause).toBe(false);
    expect(config.readOnlyMode).toBe(true);
    expect(config.sendGlobalRateLimitPerMin).toBe(120);
  });

  it("aggregates invalid values into a single config error", () => {
    const run = (): void => {
      loadAppConfig({
        NODE_ENV: "staging",
        PORT: "0",
        SIGNAL_RUNTIME_SERVICE_NAME: "bad_name",
        SIGNAL_RUNTIME_PROTOCOL: "ftp",
        SIGNAL_RUNTIME_PORT: "70000",
        SIGNAL_RUNTIME_TIMEOUT_MS: "20",
        DATABASE_URL: "mysql://localhost/db",
        API_KEY_PEPPER: "   ",
        LINK_SESSION_TTL_SECONDS: "5",
        ACCOUNT_HEALTH_CACHE_TTL_SECONDS: "500",
        INCOMING_EVENT_RETENTION_DAYS: "31",
        LAUNCH_FREEZE: "yes",
        INGEST_PAUSE: "1",
        READ_ONLY_MODE: "enabled",
        SEND_GLOBAL_RATE_LIMIT_PER_MIN: "0"
      });
    };

    expect(run).toThrowError(ConfigValidationError);

    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigValidationError);
      const configError = error as ConfigValidationError;
      expect(configError.issues.length).toBeGreaterThan(5);
      expect(configError.message).toContain("Invalid environment configuration");
      expect(configError.message).toContain("NODE_ENV");
      expect(configError.message).toContain("PORT");
      expect(configError.message).toContain("SIGNAL_RUNTIME_SERVICE_NAME");
      expect(configError.message).toContain("DATABASE_URL");
      expect(configError.message).toContain("LAUNCH_FREEZE");
    }
  });
});
