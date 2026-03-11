import { describe, expect, it, vi } from "vitest";

import { DrizzleIncomingEventRepository } from "../../src/db/repositories/incoming-event-repository.js";

describe("DrizzleIncomingEventRepository.insertIfAbsent", () => {
  it("returns null when the insert is ignored by the unique constraint", async () => {
    const returning = vi.fn(async () => []);
    const onConflictDoNothing = vi.fn(() => ({
      returning
    }));
    const values = vi.fn(() => ({
      onConflictDoNothing
    }));
    const insert = vi.fn(() => ({
      values
    }));

    const repository = new DrizzleIncomingEventRepository({
      insert
    } as never);

    const result = await repository.insertIfAbsent({
      eventId: "evt_duplicate",
      tenantId: "tenant-a",
      accountId: "account-a",
      eventType: "message_received",
      receivedAt: new Date("2026-03-11T12:00:00.000Z"),
      payloadJson: { hello: "world" }
    });

    expect(result).toBeNull();
    expect(onConflictDoNothing).toHaveBeenCalledOnce();
    expect(returning).toHaveBeenCalledOnce();
  });
});
