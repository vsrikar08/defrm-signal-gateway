import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  assertReplayCursorSemantics,
  assertStatusSupportsGatewaySmoke,
  buildFakeRuntimeNotification,
  parsePhase2GatewaySmokeConfig,
  writeFakeRuntimeNotification,
  type IncomingEventsPage
} from "../../src/scripts/smoke-phase2-gateway.js";
import type { StatusResponse } from "../../src/types/health.js";

describe("phase 2 gateway smoke helper", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const tempDir = tempDirs.pop();
      if (tempDir !== undefined) {
        await rm(tempDir, { recursive: true, force: true });
      }
    }
  });

  it("parses the default smoke environment", () => {
    expect(
      parsePhase2GatewaySmokeConfig({
        PHASE2_GATEWAY_BASE_URL: "http://127.0.0.1:3000/",
        PHASE2_API_KEY: "sgk_live_abc123_abcdefghijklmnopqrstuvwxyz",
        PHASE2_ACCOUNT_ID: "account-123"
      })
    ).toEqual({
      gatewayBaseUrl: "http://127.0.0.1:3000",
      apiKey: "sgk_live_abc123_abcdefghijklmnopqrstuvwxyz",
      accountId: "account-123",
      directRecipientE164: "+14155552671",
      cursorLimit: 2
    });
  });

  it("requires a runtime account handle when using a fake runtime state dir", () => {
    expect(() =>
      parsePhase2GatewaySmokeConfig({
        PHASE2_GATEWAY_BASE_URL: "http://127.0.0.1:3000",
        PHASE2_API_KEY: "sgk_live_abc123_abcdefghijklmnopqrstuvwxyz",
        PHASE2_ACCOUNT_ID: "account-123",
        PHASE2_FAKE_RUNTIME_STATE_DIR: "/tmp/fake-runtime"
      })
    ).toThrowError("PHASE2_RUNTIME_ACCOUNT_HANDLE is required when PHASE2_FAKE_RUNTIME_STATE_DIR is set.");
  });

  it("validates the direct recipient and cursor limit overrides", () => {
    expect(() =>
      parsePhase2GatewaySmokeConfig({
        PHASE2_GATEWAY_BASE_URL: "http://127.0.0.1:3000",
        PHASE2_API_KEY: "sgk_live_abc123_abcdefghijklmnopqrstuvwxyz",
        PHASE2_ACCOUNT_ID: "account-123",
        PHASE2_DIRECT_RECIPIENT_E164: "not-e164"
      })
    ).toThrowError("PHASE2_DIRECT_RECIPIENT_E164 must be a valid E.164 phone number.");

    expect(() =>
      parsePhase2GatewaySmokeConfig({
        PHASE2_GATEWAY_BASE_URL: "http://127.0.0.1:3000",
        PHASE2_API_KEY: "sgk_live_abc123_abcdefghijklmnopqrstuvwxyz",
        PHASE2_ACCOUNT_ID: "account-123",
        PHASE2_CURSOR_LIMIT: "0"
      })
    ).toThrowError("PHASE2_CURSOR_LIMIT must be a positive integer.");
  });

  it("accepts an ingest-stream degraded status but rejects other degraded checks", () => {
    expect(() =>
      assertStatusSupportsGatewaySmoke({
        service: "gateway-api",
        timestamp: "2026-03-14T10:00:00.000Z",
        liveness: { status: "alive" },
        readiness: {
          status: "degraded",
          checks: [
            { name: "process", status: "up", critical: true, latencyMs: 1 },
            { name: "signal-runtime", status: "up", critical: true, latencyMs: 2 },
            {
              name: "ingest-stream",
              status: "degraded",
              critical: false,
              latencyMs: 3,
              message: "reconnecting"
            }
          ]
        }
      })
    ).not.toThrow();

    expect(() =>
      assertStatusSupportsGatewaySmoke({
        service: "gateway-api",
        timestamp: "2026-03-14T10:00:00.000Z",
        liveness: { status: "alive" },
        readiness: {
          status: "degraded",
          checks: [
            { name: "process", status: "up", critical: true, latencyMs: 1 },
            { name: "signal-runtime", status: "degraded", critical: true, latencyMs: 2 }
          ]
        }
      } satisfies StatusResponse)
    ).toThrowError("Gateway /status contains non-ingest degraded checks: signal-runtime");
  });

  it("writes a fake runtime notification in the expected receive shape", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "phase2-gateway-smoke-"));
    tempDirs.push(tempDir);

    const filePath = await writeFakeRuntimeNotification({
      stateDir: tempDir,
      runtimeAccountHandle: "+14155550000",
      text: "hello from smoke"
    });
    const payload = JSON.parse(await readFile(filePath, "utf-8"));

    expect(payload).toEqual(
      expect.objectContaining({
        jsonrpc: "2.0",
        method: "receive",
        params: expect.objectContaining({
          account: "+14155550000",
          envelope: expect.objectContaining({
            sourceNumber: "+14155550123",
            dataMessage: expect.objectContaining({
              message: "hello from smoke"
            })
          })
        })
      })
    );
  });

  it("builds fake runtime notifications with override fields", () => {
    expect(
      buildFakeRuntimeNotification({
        runtimeAccountHandle: "gateway-account",
        text: "custom inbound",
        sourceNumber: "+14155550999",
        timestampMs: 1700000000000
      })
    ).toEqual({
      jsonrpc: "2.0",
      method: "receive",
      params: {
        account: "gateway-account",
        envelope: {
          sourceNumber: "+14155550999",
          dataMessage: {
            message: "custom inbound",
            timestamp: 1700000000000
          }
        }
      }
    });
  });

  it("validates replay cursor semantics for at-least-once polling", () => {
    const initialPage: IncomingEventsPage = {
      events: [
        {
          eventId: "evt-1",
          cursorSeq: "1",
          accountId: "account-123",
          receivedAt: "2026-03-14T10:00:00.000Z",
          type: "message_received",
          payload: {
            schemaVersion: 1,
            message: {
              text: "hello inbound"
            }
          }
        }
      ],
      nextCursor: "1",
      hasMore: false
    };
    const replayPage: IncomingEventsPage = {
      ...initialPage
    };
    const emptyPage: IncomingEventsPage = {
      events: [],
      nextCursor: "1",
      hasMore: false
    };

    expect(() =>
      assertReplayCursorSemantics({
        initialPage,
        replayPage,
        emptyPage,
        expectedEventId: "evt-1"
      })
    ).not.toThrow();

    expect(() =>
      assertReplayCursorSemantics({
        initialPage,
        replayPage: {
          ...replayPage,
          events: []
        },
        emptyPage,
        expectedEventId: "evt-1"
      })
    ).toThrowError("Replay cursor page did not contain expected eventId evt-1.");
  });
});
