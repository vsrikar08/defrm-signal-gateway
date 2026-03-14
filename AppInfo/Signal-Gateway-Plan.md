# Signal Gateway API Implementation Plan

Last updated: March 4, 2026

## 1. Objective
Build a Railway-hosted Signal Gateway API that:
- Supports many linked Signal accounts.
- Sends and receives messages on behalf of those accounts.
- Exposes a tenant-safe external API your main app (Convex backend + frontend) can call.
- Uses cron-friendly incremental polling for inbound events (no webhook dependency for backend ingestion).

## 2. Locked Product Decisions
- Account onboarding: linked-device flow (`startLink` / `finishLink`) in v1.
- Inbound delivery to your app: incremental pull only (cursor-based), designed for cron polling.
- Isolation model: single shared multi-account gateway service in v1.
- Auth model: per-tenant API keys.
- v1 message scope: text messages for 1:1 and groups, no media initially.
- Initial scale target: up to 100 linked accounts.
- Retention: short-term event retention in gateway (up to 30 days), with long-term metadata stored in your receiving system.
- Account setup UX: main app owns QR rendering and user flow; gateway returns link URI/session primitives.

## 3. What We Reuse from signal-cli
Use `signal-cli` daemon JSON-RPC multi-account mode as the core transport layer.

Key capabilities already present:
- Multi-account daemon mode (no `-a` at startup).
- Linked-device account onboarding via `startLink` / `finishLink`.
- Send and receive primitives for direct and group messaging.
- HTTP RPC and events stream endpoints.

Reference:
- https://github.com/AsamK/signal-cli/blob/master/man/signal-cli-jsonrpc.5.adoc

## 4. Deployment Strategy on Railway (No Docker Assumption)

### Option A: API on Railpack + Signal Runtime on Dedicated Service (Recommended)
- `gateway-api` service: deployed from source using Railway Railpack (Node/TypeScript).
- `signal-runtime` service: runs `signal-cli` daemon from a dedicated container image service (Phase 0.5 baseline: `ghcr.io/asamk/signal-cli:latest`).
- Internal communication via Railway private networking.
- Shared persistent storage only where signal account state lives (signal-runtime side).

Why this is the recommended default:
- Keeps your app service simple (no process supervisor for 2 long-running processes in one container).
- Lets you keep Railway source-based flow for API changes.
- Isolates signal runtime crashes/restarts from API process.

### Option B: Single Service with Dockerfile
- One container runs both API and signal-cli daemon.
- Requires process supervision and careful lifecycle handling.

When to choose:
- You want one deployable unit and deterministic OS/runtime packaging.
- You accept tighter coupling between API and signal runtime.

### Option C: Full Railpack in One Service (Not Recommended for v1)
- Attempt to install/run both Node API and signal runtime in one Railpack build.
- Harder to keep deterministic for native/runtime dependencies.

## 5. High-Level Architecture
Services:
1. `gateway-api` (public)
2. `signal-runtime` (private)
3. `postgres` (Railway managed)
4. `cron-poller` in your Convex side (external consumer)

Core components in API:
- Auth middleware for tenant API keys.
- Account/link controller.
- Outbound messaging controller.
- Event cursor API controller.
- RPC client for signal-runtime.
- Persistence layer (Postgres).

Core components in signal-runtime:
- `signal-cli daemon` startup and health supervision.
- Persistent data directory mount for account keys/state.
- Internal HTTP endpoint exposed only on private network.

## 6. External API Spec (v1)

### Authentication
- Header: `Authorization: Bearer <tenant_api_key>`.
- Key format with prefix (`sgk_live_...`) and hashed storage.

### Endpoints
1. `POST /v1/link-sessions`
- Creates link session.
- Calls `startLink`.
- Returns: `linkSessionId`, `deviceLinkUri`, `expiresAt`.

2. `POST /v1/link-sessions/:id/complete`
- Completes provisioning.
- Calls `finishLink`.
- Returns connected `accountId` + status.

3. `GET /v1/accounts`
- Lists tenant-connected signal accounts + health.

4. `POST /v1/messages/send`
- Send text to recipient or group.
- Requires client idempotency key (`clientMessageId`).

5. `GET /v1/events/incoming?cursor=<c>&limit=<n>&accountId=<optional>`
- Incremental pull endpoint for cron consumers.
- Returns ordered events + `nextCursor`.

6. `GET /v1/messages/outgoing?clientMessageId=<id>`
- Reconciliation endpoint for outbound status.

7. `GET /status`
- Liveness/readiness for Railway.

## 7. Data Model (Postgres)
- `tenants`
- `api_keys`
- `accounts`
- `link_sessions`
- `outbound_messages`
- `incoming_events`
- `account_offsets`

Important constraints:
- Unique `(tenant_id, client_message_id)` for send idempotency.
- Monotonic cursor sequence for event pagination.
- Tenant scoping on all account/message/event queries.

## 8. Message Ingestion & Poll Semantics
- Ingestion worker consumes signal-runtime events stream continuously.
- Normalize and persist each event with stable `eventId` + increasing `cursorSeq`.
- Client polling guarantees:
  - Ordered by `cursorSeq`.
  - At-least-once semantics.
  - Dedup by `eventId` on consumer side.

Convex cron behavior:
- Cron job requests `GET /v1/events/incoming` using last stored cursor.
- Stores processed cursor after successful processing batch.

## 9. Reliability & Safety
- Per-account send locks to avoid command collisions.
- Retry with backoff for transient signal RPC failures.
- Dead-letter marking for malformed/unprocessable events.
- Health states per account: `connected`, `degraded`, `relink_required`.
- Daily cleanup job for retention enforcement.

## 10. Security
- API keys hashed at rest.
- Strict tenant isolation checks in service layer.
- Structured audit logs for link/sends/auth failures.
- Minimal data retention in gateway; payload purge after TTL.
- Private network only between API and signal-runtime.

## 11. Testing Plan
Unit:
- API auth + tenant scoping.
- RPC payload mapping and error translation.
- Idempotency behavior.
- Cursor pagination correctness.

Integration:
- Link flow lifecycle.
- 1:1 + group send path.
- Ingestion worker persistence.
- Retry/backoff behavior.

E2E:
- Link account via generated URI.
- Send message and verify status track.
- Receive inbound and fetch via cursor over multiple cron runs.

Failure tests:
- signal-runtime restart.
- Postgres transient outage.
- Duplicate `clientMessageId`.
- High-burst sends from one account.

## 12. Phase-by-Phase Build Plan

### Phase 0: Bootstrap (Week 1)
- Scaffold API project, typed config, logging, lint/test setup.
- Provision Railway services: API, signal-runtime, Postgres, volume.
- Set private networking and baseline health checks.

Exit criteria:
- `/status` passes.
- API can call signal-runtime check endpoint privately.

### Phase 1: Control Plane (Week 1-2)
- Tenant + API key model and auth middleware.
- Link session endpoints (`startLink` / `finishLink`).
- Account listing and health endpoints.

Exit criteria:
- New account can be linked through your app-owned QR flow.

### Phase 2: Messaging Core (Week 2-3)
- Send endpoint with idempotency and per-account lock.
- Ingestion worker persisting inbound events.
- Cursor-based pull endpoint for Convex cron.

Exit criteria:
- Cron loop can continuously fetch new events without misses.

### Phase 3: Hardening (Week 3-4)
- Retries, circuit guards, dead-letter handling.
- Retention cleanup and operational dashboards.
- Load and soak tests up to 100 accounts.

Exit criteria:
- Stability under restart, retries, and burst traffic.

### Phase 4: Launch + Operations (Week 4+)
- Controlled tenant rollout.
- Runbooks for relink/recovery and incident response.
- Routine signal-cli upgrade procedure.

Exit criteria:
- Production readiness checklist completed.

## 13. Acceptance Criteria
- Tenant can link Signal account via app-provided QR UI.
- API supports send text to user and group.
- Inbound events are retrievable by cursor for cron consumers.
- Duplicate-safe behavior exists across retries and poll reruns.
- Service remains stable through daemon/API restarts.

## 14. Railway Notes (Current)
As of March 2026:
- Railway default builder is Railpack.
- Dockerfile remains supported and auto-selected when present.
- Nixpacks is marked deprecated for new work.
- signal-cli upstream latest release is `v0.14.0` (published March 1, 2026); GHCR semver tags can lag release tags, so runtime image tags/digests should be reviewed during upgrade windows.

References:
- https://docs.railway.com/reference/config-as-code
- https://docs.railway.com/builds
- https://docs.railway.com/deploy/dockerfiles
- https://docs.railway.com/reference/nixpacks
