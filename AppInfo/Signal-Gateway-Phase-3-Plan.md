# Phase 3 Plan: Hardening, Operations, and Scale (Agent-Executable)

## Summary
Phase 3 turns the Phase 2 messaging core into a production-ready service by adding:
1. Reliability controls (retry policy, circuit guards, failure classification).
2. Dead-letter handling with manual replay APIs.
3. Outbound reconciliation endpoint (`GET /v1/messages/outgoing`).
4. Retention and cleanup jobs (30-day default).
5. Operational observability (OpenTelemetry + OTLP).
6. Load and soak validation for 100 linked accounts.

This plan is split into independent coding-agent parts with explicit contracts, acceptance criteria, and test scenarios.

## Scope
1. Hardening of send and ingestion paths under partial outages/restarts.
2. Dead-letter persistence and controlled replay workflow.
3. Outbound status lookup by idempotency key.
4. Data retention enforcement and payload minimization.
5. Metrics/traces/logs + dashboards/alerts for operations.
6. Performance and resilience verification at target scale.

## Out of Scope
1. Media send/receive.
2. Multi-region deployment or active-active runtime.
3. Per-tenant retention customization.
4. Auto-retry DLQ worker (manual replay only in this phase).

## Locked Decisions
1. Include `GET /v1/messages/outgoing` in Phase 3.
2. Dead-letter strategy: storage + manual replay API.
3. Load target: 100 linked accounts baseline.
4. Observability stack: OpenTelemetry with OTLP export.
5. Retention default: 30 days.

## Public APIs / Interfaces / Types

### HTTP Endpoints
1. `GET /v1/messages/outgoing?clientMessageId=<id>`
- Auth: tenant API key.
- Behavior: fetch outbound message for `(tenant_id, clientMessageId)`.
- Response `200`:
```json
{
  "messageId": "uuid",
  "clientMessageId": "string",
  "accountId": "uuid",
  "status": "accepted|runtime_failed|delivered|unknown",
  "runtimeReceipt": "string|null",
  "errorCode": "string|null",
  "submittedAt": "ISO-8601",
  "updatedAt": "ISO-8601"
}
```
- Response `404` if not found in tenant scope.

2. `GET /v1/dead-letters?cursor=<c>&limit=<n>&accountId=<optional>`
- Auth: internal ops key (not tenant key), private network only.
- Behavior: paged list of dead-letter records for triage.
- Response includes `deadLetterId`, `category`, `reason`, `attemptCount`, `firstFailedAt`, `lastFailedAt`.

3. `POST /v1/dead-letters/:id/replay`
- Auth: internal ops key, private network only.
- Behavior: validates replay eligibility, re-enqueues exactly once with replay marker.
- Response `202`: replay accepted with operation id.

### Error Codes (Additions)
1. `OUTGOING_MESSAGE_NOT_FOUND`
2. `DEAD_LETTER_NOT_FOUND`
3. `DEAD_LETTER_REPLAY_NOT_ALLOWED`
4. `CIRCUIT_OPEN`
5. `RATE_LIMITED_ACCOUNT_SEND`
6. `RETENTION_JOB_FAILED`

### Internal Interfaces
1. `RetryPolicy`
- config: `maxAttempts`, `baseDelayMs`, `maxDelayMs`, `jitter`, `retryableErrorCodes`.

2. `CircuitGuard`
- per dependency/account state: `closed|open|half_open`.
- methods: `execute(key, fn)`, `recordSuccess`, `recordFailure`.

3. `DeadLetterService`
- `recordFailure(input)`, `list(input)`, `replay(id, actor)`.

4. `RetentionService`
- `runPayloadPurge(now)`, `runRowExpiry(now)`.

## Data Model (Phase 3 DDL)
1. `dead_letters`
- `id uuid pk`
- `tenant_id uuid not null`
- `account_id uuid not null`
- `source text not null` (`send|ingest|replay`)
- `category text not null` (`validation|runtime_timeout|runtime_5xx|mapping_error|unknown`)
- `reason text not null`
- `payload_json jsonb not null`
- `fingerprint text not null`
- `status text not null` (`open|replayed|resolved`)
- `attempt_count int not null default 1`
- `first_failed_at timestamptz not null`
- `last_failed_at timestamptz not null`
- `replayed_at timestamptz null`
- unique `(tenant_id, fingerprint, status)` for open dedup
- indexes on `(status, last_failed_at desc)`, `(tenant_id, account_id, status)`

2. `outbound_messages` additions
- `delivered_at timestamptz null`
- `failure_class text null`
- index `(tenant_id, client_message_id)`

3. `incoming_events` retention support
- `payload_purged_at timestamptz null`
- `payload_json` can be replaced with redacted object after TTL.

## Multi-Part Breakdown (Coding-Agent Ready)

## Part 3.1: Reliability Policy Layer
1. Implement shared retry/circuit configuration module with typed defaults.
2. Add failure classification matrix for runtime errors (retryable vs terminal).
3. Wire into send path and ingestion reconnect path.
4. Acceptance:
- retry behavior deterministic in tests,
- circuit opens after threshold and recovers via half-open,
- terminal errors skip retry and can dead-letter.

## Part 3.2: Send Path Hardening + Backpressure
1. Add per-account rate guard (token bucket or fixed window) to prevent collapse under burst.
2. Integrate retry + circuit + lock ordering so idempotency remains correct.
3. Ensure duplicate `clientMessageId` behavior unchanged under retries.
4. Acceptance:
- same-account burst does not violate ordering/idempotency,
- when runtime unstable, errors surface as `CIRCUIT_OPEN`/`RUNTIME_UNAVAILABLE`,
- no duplicate outbound rows from retries.

## Part 3.3: Dead-Letter Capture
1. Persist classified failures from send and ingest paths.
2. Add dedup fingerprinting for repeated identical failures.
3. Emit dead-letter metrics and structured logs with correlation IDs.
4. Acceptance:
- replayable vs non-replayable categories correctly marked,
- duplicate failure storms consolidate into tracked open items,
- no crash on malformed payloads.

## Part 3.4: Manual Replay APIs (Internal Ops)
1. Add internal auth middleware for ops key.
2. Implement `GET /v1/dead-letters` and `POST /v1/dead-letters/:id/replay`.
3. Replay execution must be idempotent and audit-logged.
4. Acceptance:
- unauthorized access blocked,
- replay changes state `open -> replayed` with timestamps,
- replay request does not bypass tenant/account safety checks.

## Part 3.5: Outgoing Reconciliation Endpoint
1. Implement `GET /v1/messages/outgoing`.
2. Map stored runtime receipt/status fields into stable response contract.
3. Add error mapping for not-found and invalid query.
4. Acceptance:
- tenant-scoped lookup works by `clientMessageId`,
- missing message returns stable 404 error contract,
- endpoint supports consumer reconciliation workflow.

## Part 3.6: Retention + Cleanup Jobs
1. Implement scheduled jobs:
- payload redaction/purge after TTL,
- hard delete expired operational rows where policy permits.
2. Default TTL: 30 days from `received_at`/`created_at`.
3. Add dry-run mode and job execution metrics.
4. Acceptance:
- eligible rows are purged/redacted,
- fresh rows untouched,
- job can resume safely after interruption.

## Part 3.7: Observability and Dashboards
1. Instrument OpenTelemetry traces for send/ingest/poll/replay paths.
2. Export metrics via OTLP:
- success/failure counters,
- latency histograms,
- retry/circuit states,
- dead-letter volume.
3. Define dashboard panels + alerts:
- runtime availability,
- circuit open duration,
- dead-letter backlog growth,
- p95 send latency,
- ingest lag.
4. Acceptance:
- traces include request and tenant-safe correlation metadata,
- alerts trigger in fault-injection tests,
- dashboard supports incident triage without DB access.

## Part 3.8: Load/Soak + Failure Validation
1. Build load harness for 100-account profile:
- steady sends + burst windows,
- ingestion continuity under reconnects.
2. Run soak test (minimum 12h) with periodic runtime restarts.
3. Capture SLO report and bottleneck notes.
4. Acceptance:
- no data corruption or idempotency regressions,
- bounded error rate under injected faults,
- recovery within defined windows after restart/outage.

## Test Cases and Scenarios

### Unit
1. Retry classifier and backoff calculations.
2. Circuit transition logic (closed/open/half-open).
3. Dead-letter fingerprint and dedup.
4. Retention eligibility and purge/redaction behavior.

### Integration
1. Send path under transient runtime failure eventually succeeds (within policy).
2. Terminal send error becomes dead-letter once.
3. Replay endpoint reprocesses eligible dead-letter and updates state.
4. Outgoing reconciliation returns correct status for accepted/failed records.
5. Retention job mutates only TTL-expired rows.

### Failure / Chaos
1. signal-runtime restart loop during active ingest.
2. Postgres transient errors during send + ingest.
3. Circuit-open periods with recovery validation.
4. Burst traffic on single account and many-account mixed load.
5. OTLP exporter unavailable (service continues with degraded telemetry path).

### Performance Acceptance
1. 100 linked accounts active.
2. No unbounded queue growth in send/ingest workers.
3. p95 send latency and error-rate thresholds documented and met.
4. Inbound cursor continuity preserved through failures and replay operations.

## Phase 3 Exit Criteria
1. Service remains stable across runtime restarts, transient outages, and burst traffic.
2. Dead-letter backlog is inspectable and replayable via controlled ops APIs.
3. Outbound reconciliation endpoint is available and tenant-safe.
4. 30-day retention cleanup runs automatically with observability.
5. Load/soak report demonstrates readiness at 100-account baseline.

## Implementation File Target
1. Create plan document at: `AppInfo/Signal-Gateway-Phase-3-Plan.md`.
2. Keep structure consistent with Phase 1/2 plan format for agent handoff.

## Assumptions and Defaults
1. Existing auth model (tenant API keys) is already implemented from earlier phases.
2. Internal ops endpoints are private-network-only and protected by dedicated ops key.
3. No media payload support in Phase 3.
4. Replay is manual-trigger only; no autonomous retry queue yet.
5. Retention applies uniformly (not per-tenant configurable).

## Research References
1. Signal CLI JSON-RPC/REST daemon docs: https://github.com/AsamK/signal-cli/blob/master/man/signal-cli-jsonrpc.5.adoc
2. Railway config/build/deploy docs: https://docs.railway.com/reference/config-as-code
3. OpenTelemetry docs: https://opentelemetry.io/docs/
