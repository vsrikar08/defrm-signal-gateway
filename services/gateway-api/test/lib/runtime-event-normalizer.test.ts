import { describe, expect, it } from "vitest";

import { normalizeRuntimeEvent } from "../../src/lib/runtime-event-normalizer.js";

describe("normalizeRuntimeEvent", () => {
  it("normalizes receive data messages with non-empty text into message_received", () => {
    const result = normalizeRuntimeEvent({
      receivedAt: "2026-03-11T12:00:00.000Z",
      notification: {
        method: "receive",
        params: {
          account: "+14155550000",
          envelope: {
            sourceNumber: "+14155552671",
            sourceUuid: "source-uuid",
            sourceServiceId: "service-id",
            sourceDevice: 2,
            timestamp: 1700000001000,
            dataMessage: {
              message: "hello from signal",
              timestamp: 1700000000000,
              groupInfo: {
                groupId: "group-123"
              }
            }
          }
        }
      }
    });

    expect(result.eventType).toBe("message_received");
    expect(result.runtimeAccountHandle).toBe("+14155550000");
    expect(result.payload).toEqual({
      schemaVersion: 1,
      runtimeAccountHandle: "+14155550000",
      source: {
        e164: "+14155552671",
        uuid: "source-uuid",
        serviceId: "service-id",
        device: 2
      },
      message: {
        text: "hello from signal",
        timestampMs: 1700000000000,
        groupId: "group-123"
      },
      rawNotification: {
        method: "receive",
        params: {
          account: "+14155550000",
          envelope: {
            sourceNumber: "+14155552671",
            sourceUuid: "source-uuid",
            sourceServiceId: "service-id",
            sourceDevice: 2,
            timestamp: 1700000001000,
            dataMessage: {
              message: "hello from signal",
              timestamp: 1700000000000,
              groupInfo: {
                groupId: "group-123"
              }
            }
          }
        }
      }
    });
  });

  it("normalizes receiptMessage payloads into receipt events", () => {
    const result = normalizeRuntimeEvent({
      receivedAt: "2026-03-11T12:00:00.000Z",
      notification: {
        method: "receive",
        params: {
          account: "runtime-account-1",
          envelope: {
            source: "+14155552671",
            receiptMessage: {
              type: "read",
              when: 1700000001000,
              timestamps: [1700000003000, 1700000002000]
            }
          }
        }
      }
    });

    expect(result.eventType).toBe("receipt");
    expect(result.payload).toEqual({
      schemaVersion: 1,
      runtimeAccountHandle: "runtime-account-1",
      source: {
        e164: "+14155552671"
      },
      receipt: {
        kind: "read",
        whenMs: 1700000001000,
        timestampsMs: [1700000002000, 1700000003000]
      },
      rawNotification: {
        method: "receive",
        params: {
          account: "runtime-account-1",
          envelope: {
            source: "+14155552671",
            receiptMessage: {
              type: "read",
              when: 1700000001000,
              timestamps: [1700000003000, 1700000002000]
            }
          }
        }
      }
    });
  });

  it("normalizes sync messages into runtime_raw", () => {
    const result = normalizeRuntimeEvent({
      receivedAt: "2026-03-11T12:00:00.000Z",
      notification: {
        method: "receive",
        params: {
          account: "+14155550000",
          envelope: {
            syncMessage: {
              sentMessage: {
                message: "outbound echo"
              }
            }
          }
        }
      }
    });

    expect(result.eventType).toBe("runtime_raw");
    expect(result.payload).toEqual({
      schemaVersion: 1,
      runtimeAccountHandle: "+14155550000",
      rawNotification: {
        method: "receive",
        params: {
          account: "+14155550000",
          envelope: {
            syncMessage: {
              sentMessage: {
                message: "outbound echo"
              }
            }
          }
        }
      }
    });
  });

  it("uses a stable event id for repeated identical notifications", () => {
    const first = normalizeRuntimeEvent({
      receivedAt: "2026-03-11T12:00:00.000Z",
      notification: {
        method: "receive",
        params: {
          account: "+14155550000",
          envelope: {
            sourceNumber: "+14155552671",
            dataMessage: {
              message: "same payload",
              timestamp: 1700000000000
            }
          }
        }
      }
    });
    const second = normalizeRuntimeEvent({
      receivedAt: "2026-03-11T12:05:00.000Z",
      notification: {
        method: "receive",
        params: {
          account: "+14155550000",
          envelope: {
            sourceNumber: "+14155552671",
            dataMessage: {
              message: "same payload",
              timestamp: 1700000000000
            }
          }
        }
      }
    });

    expect(first.eventId).toBe(second.eventId);
  });
});
