export const METRIC_NAMES = [
  "send.accepted",
  "send.runtime_failed",
  "ingest.events_received",
  "ingest.events_deduped",
  "events.fetch.calls",
  "events.fetch.rows"
] as const;

export type MetricName = (typeof METRIC_NAMES)[number];

export type MetricsSnapshot = Record<MetricName, number>;

const EMPTY_SNAPSHOT = Object.freeze(
  Object.fromEntries(METRIC_NAMES.map((name) => [name, 0])) as MetricsSnapshot
);

export class InMemoryMetricsRegistry {
  private readonly counters = new Map<MetricName, number>(
    METRIC_NAMES.map((name) => [name, 0] satisfies [MetricName, number])
  );

  increment(name: MetricName, delta = 1): number {
    if (!Number.isFinite(delta) || delta < 0) {
      throw new Error("metrics increment delta must be a finite non-negative number");
    }

    const nextValue = (this.counters.get(name) ?? 0) + delta;
    this.counters.set(name, nextValue);
    return nextValue;
  }

  getCount(name: MetricName): number {
    return this.counters.get(name) ?? 0;
  }

  snapshot(): MetricsSnapshot {
    return METRIC_NAMES.reduce((snapshot, name) => {
      snapshot[name] = this.counters.get(name) ?? 0;
      return snapshot;
    }, { ...EMPTY_SNAPSHOT });
  }
}
