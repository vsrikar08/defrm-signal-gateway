import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

const app = createApp();

describe("gateway-api routes", () => {
  beforeAll(async () => {
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it("GET / returns bootstrap payload", async () => {
    const response = await app.inject({ method: "GET", url: "/" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      service: "gateway-api",
      message: "Signal Gateway API bootstrap running"
    });
  });

  it("GET /status returns liveness payload", async () => {
    const response = await app.inject({ method: "GET", url: "/status" });
    const payload = response.json() as {
      service: string;
      status: string;
      timestamp: string;
    };

    expect(response.statusCode).toBe(200);
    expect(payload.service).toBe("gateway-api");
    expect(payload.status).toBe("ok");
    expect(Number.isNaN(Date.parse(payload.timestamp))).toBe(false);
  });
});
