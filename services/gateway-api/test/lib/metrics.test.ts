import { describe, expect, it } from "vitest";

import { InMemoryMetricsRegistry } from "../../src/lib/metrics.js";

describe("InMemoryMetricsRegistry", () => {
  it("increments fixed counters and snapshots deterministically", () => {
    const metrics = new InMemoryMetricsRegistry();

    metrics.increment("send.accepted");
    metrics.increment("events.fetch.rows", 3);

    expect(metrics.getCount("send.accepted")).toBe(1);
    expect(metrics.snapshot()).toEqual({
      "send.accepted": 1,
      "send.runtime_failed": 0,
      "ingest.events_received": 0,
      "ingest.events_deduped": 0,
      "events.fetch.calls": 0,
      "events.fetch.rows": 3
    });
  });
});
