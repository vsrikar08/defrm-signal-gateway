import { afterEach, describe, expect, it, vi } from "vitest";

import { ConfigValidationError, loadAppConfig } from "../../src/config/app-config.js";
import { logBootstrapFailure } from "../../src/lib/logger.js";

describe("startup guardrails", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("emits structured bootstrap failure output when config is invalid", () => {
    const writeSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    let thrown: unknown;
    try {
      loadAppConfig({
        PORT: "0",
        NODE_ENV: "invalid"
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ConfigValidationError);
    logBootstrapFailure(thrown, {
      serviceName: "gateway-api",
      event: "startup.config_invalid"
    });

    expect(writeSpy).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(String(writeSpy.mock.calls[0]?.[0] ?? "{}")) as {
      event: string;
      error: {
        name: string;
        message: string;
      };
    };

    expect(payload.event).toBe("startup.config_invalid");
    expect(payload.error.name).toBe("ConfigValidationError");
    expect(payload.error.message).toContain("Invalid environment configuration");
    expect(payload.error.message).toContain("PORT");
    expect(payload.error.message).toContain("NODE_ENV");
    expect(payload.error.message).toContain("DATABASE_URL");
  });
});
