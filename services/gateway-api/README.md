# gateway-api

Bootstrap Fastify service for the Signal Gateway project.

## Local development

```bash
pnpm install
cp services/gateway-api/.env.example services/gateway-api/.env
cd services/gateway-api
node --env-file=.env --import tsx --watch src/server.ts
```

## Quality checks

```bash
pnpm --filter gateway-api lint
pnpm --filter gateway-api typecheck
pnpm --filter gateway-api test
pnpm --filter gateway-api build
```

## Database migrations

Drizzle schema and migrations are in:
- `services/gateway-api/src/db/schema.ts`
- `services/gateway-api/drizzle/`

Generate a new migration from schema changes:

```bash
cd services/gateway-api
DATABASE_URL=postgresql://postgres:password@localhost:5432/signal_gateway pnpm db:generate
```

Apply migrations:

```bash
cd services/gateway-api
DATABASE_URL=postgresql://postgres:password@localhost:5432/signal_gateway pnpm db:migrate
```

Rollback helper for Phase 1 local smoke/reset:

```bash
cd services/gateway-api
DATABASE_URL=postgresql://postgres:password@localhost:5432/signal_gateway pnpm db:rollback:phase1
```

Phase 2.1 local rollback helper:

```bash
cd services/gateway-api
DATABASE_URL=postgresql://postgres:password@localhost:5432/signal_gateway pnpm db:rollback:phase2
```

Notes:
- This is a local reset helper, not a general down-migration framework.
- It assumes the Phase 2.1 migration is the latest applied migration in `drizzle.__drizzle_migrations`.

Phase 2 DB-invariant smoke:

```bash
cd services/gateway-api
DATABASE_URL=postgresql://postgres:password@localhost:5432/signal_gateway pnpm db:smoke:phase2
```

This helper verifies DB invariants only:
- duplicate `(tenant_id, client_message_id)` is rejected
- `incoming_events.cursor_seq` is strictly increasing
- cursor reads remain tenant-scoped, ascending, and account-filterable

## Phase 2 messaging core

Phase 2 is implemented and exposes the tenant-facing messaging surface:
- `POST /v1/messages/send`
- `GET /v1/events/incoming`
- long-lived runtime event consumption via `HttpSignalRuntimeClient.consumeEvents(...)`
- background ingestion worker started during `gateway-api` boot

### `POST /v1/messages/send`

Request body:

```json
{
  "accountId": "uuid",
  "clientMessageId": "client-msg-123",
  "text": "hello direct",
  "recipient": {
    "type": "e164",
    "e164": "+14155552671"
  }
}
```

Group send variant:

```json
{
  "accountId": "uuid",
  "clientMessageId": "client-msg-group",
  "text": "hello group",
  "recipient": {
    "type": "group",
    "groupId": "group-123"
  }
}
```

Success response (`202`):

```json
{
  "messageId": "uuid",
  "clientMessageId": "client-msg-123",
  "status": "accepted",
  "submittedAt": "2026-03-14T10:00:00.000Z"
}
```

Current send-path error codes:
- `VALIDATION_ERROR`
- `ACCOUNT_NOT_FOUND`
- `ACCOUNT_NOT_CONNECTED`
- `MESSAGE_IDEMPOTENCY_CONFLICT`
- `RUNTIME_UNAVAILABLE`

Behavior notes:
- duplicate identical requests with the same `clientMessageId` replay the original accepted response
- duplicate `clientMessageId` with a different payload returns `409 MESSAGE_IDEMPOTENCY_CONFLICT`
- outbound send serialization is enforced per account

### `GET /v1/events/incoming`

Query parameters:
- `cursor` optional unsigned integer string
- `limit` optional integer, default `100`, max `500`
- `accountId` optional UUID, must belong to the authenticated tenant

Success response (`200`):

```json
{
  "events": [
    {
      "eventId": "evt_...",
      "cursorSeq": "1",
      "accountId": "uuid",
      "receivedAt": "2026-03-14T10:00:00.000Z",
      "type": "message_received",
      "payload": {}
    }
  ],
  "nextCursor": "1",
  "hasMore": false
}
```

Current event-fetch error codes:
- `EVENT_CURSOR_INVALID`
- `EVENT_LIMIT_INVALID`
- `ACCOUNT_NOT_FOUND`

Cursor semantics:
- rows are returned in ascending `cursorSeq`
- the server returns rows where `cursor_seq > cursor`
- `nextCursor` is the last returned `cursorSeq`
- an empty page returns the input cursor unchanged as `nextCursor`
- replaying an older cursor is expected and safe
- consumers must dedup by `eventId`
- consumers must only advance stored cursor after downstream processing succeeds
- `hasMore` only indicates that more rows remain after the current page

### Phase 2 gateway smoke helper

Canonical operator verification for Phase 2 lives in:
- `AppInfo/Signal-Gateway-Phase-2-Verification-Runbook.md`

For a prepared local hybrid environment, run:

```bash
cd services/gateway-api
PHASE2_GATEWAY_BASE_URL=http://127.0.0.1:3000 \
PHASE2_API_KEY='<seeded_api_key>' \
PHASE2_ACCOUNT_ID='<linked_account_id>' \
PHASE2_RUNTIME_ACCOUNT_HANDLE='<linked_account_e164>' \
PHASE2_FAKE_RUNTIME_STATE_DIR=/tmp/signal-runtime-state \
pnpm smoke:phase2:gateway
```

Script-only env contract:
- `PHASE2_GATEWAY_BASE_URL` required
- `PHASE2_API_KEY` required
- `PHASE2_ACCOUNT_ID` required
- `PHASE2_RUNTIME_ACCOUNT_HANDLE` required when `PHASE2_FAKE_RUNTIME_STATE_DIR` is set
- `PHASE2_FAKE_RUNTIME_STATE_DIR` optional; when set, the helper injects one fake inbound event into the local fake runtime
- `PHASE2_DIRECT_RECIPIENT_E164` optional, defaults to `+14155552671`
- `PHASE2_CURSOR_LIMIT` optional, defaults to `2`

The helper assumes:
- `gateway-api` and `signal-runtime` are already running
- the database was freshly reset for the verification flow
- the linked account already exists
- the local runtime state dir matches the one passed to `runtime_server.py`

### Transport and reliability notes

Phase 2.6 operational visibility is in place:
- in-memory counters for send, ingest, and event-fetch paths
- structured logs for outbound send acceptance/failure, stream reconnects, and cursor fetches
- non-critical `ingest-stream` readiness on `/status`

Current non-goals in this slice:
- no `/metrics` endpoint yet
- no Prometheus or OpenTelemetry export yet
- no database-backed metrics/history

The counters are process-local and observable through logs and tests only in this phase.

Focused transport/runtime tests:

```bash
cd services/gateway-api
pnpm test -- test/clients/signal-runtime-client.test.ts test/integration/runtime-server-events.test.ts
```

These tests cover:
- direct and group send payload mapping
- SSE parsing and reconnect behavior
- `signal-runtime` `/api/v1/events` fan-out using a fake `signal-cli` fixture

## Phase 1 seed utility

Create one tenant + one active API key:

```bash
cd services/gateway-api
DATABASE_URL=postgresql://postgres:password@localhost:5432/signal_gateway \
API_KEY_PEPPER=change-me \
SEED_TENANT_NAME="Local Test Tenant" \
pnpm db:seed:phase1
```

Output includes:
- `tenantId`
- `apiKeyId`
- raw `apiKey` (`sgk_live_<prefix>_<secret>`)

The raw API key is only printed by the seed command; store it when generated.

## Manual API-key operations

Hash a raw API key for manual DB inserts or verification:

```bash
cd services/gateway-api
RAW_API_KEY='sgk_live_abc123_abcdefghijklmnopqrstuvwxyz' \
API_KEY_PEPPER='change-me' \
pnpm api-key:hash
```

Expected output:
- `keyPrefix=<prefix>`
- `keyHash=<sha256>`

For the full manual create/revoke SQL workflow, use:
- `AppInfo/Signal-Gateway-Phase-1-Verification-Runbook.md`

## Railway deployment baseline (Phase 0.5)

This service is deployed from source with Railpack.

Service-level Railway settings:
- Service name: `gateway-api` (locked for internal hostname conventions)
- Root directory: `services/gateway-api`
- Builder: `RAILPACK`
- Config-as-code file: `services/gateway-api/railway.toml`
- Healthcheck path: `/status`

Required Railway environment values:

| Variable | Value |
| --- | --- |
| `NODE_ENV` | `production` |
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (or your staging Postgres service reference) |
| `SIGNAL_RUNTIME_SERVICE_NAME` | `signal-runtime` |
| `SIGNAL_RUNTIME_PROTOCOL` | `http` |
| `SIGNAL_RUNTIME_PORT` | `8080` |
| `SIGNAL_RUNTIME_TIMEOUT_MS` | `5000` |

Notes:
- Do not set builder mode to `DOCKERFILE` unless a real Dockerfile is added and intentionally maintained.
- Keep service names stable so `signal-runtime.railway.internal` resolution matches the current gateway config.
- `PORT` is assigned by Railway at runtime and is read automatically by this service.

Phase 0 verification runbook:
- `AppInfo/Signal-Gateway-Phase-0-Verification-Runbook.md`

Phase 1 verification runbook:
- `AppInfo/Signal-Gateway-Phase-1-Verification-Runbook.md`

Phase 2 verification runbook:
- `AppInfo/Signal-Gateway-Phase-2-Verification-Runbook.md`

## Environment contract

Required/defaulted variables:

| Variable | Default | Validation |
| --- | --- | --- |
| `NODE_ENV` | `development` | `development`, `test`, `production` |
| `PORT` | `3000` | integer `1..65535` |
| `SIGNAL_RUNTIME_SERVICE_NAME` | `signal-runtime` | `^[a-z0-9-]+$` |
| `SIGNAL_RUNTIME_PROTOCOL` | `http` | `http` or `https` |
| `SIGNAL_RUNTIME_PORT` | `8080` | integer `1..65535` |
| `SIGNAL_RUNTIME_TIMEOUT_MS` | `5000` | integer `100..30000` |
| `DATABASE_URL` | _required_ | valid `postgres://` or `postgresql://` URL |

Optional placeholders (validated when provided):

| Variable | Validation |
| --- | --- |
| `API_KEY_PEPPER` | non-empty string |
| `LINK_SESSION_TTL_SECONDS` | integer `60..3600` |
| `ACCOUNT_HEALTH_CACHE_TTL_SECONDS` | integer `5..300` |
| `INCOMING_EVENT_RETENTION_DAYS` | integer `1..30` |
| `LAUNCH_FREEZE` | `true` or `false` |
| `INGEST_PAUSE` | `true` or `false` |
| `READ_ONLY_MODE` | `true` or `false` |
| `SEND_GLOBAL_RATE_LIMIT_PER_MIN` | integer `>=1` |

Additional script-only env vars:
- `SEED_TENANT_NAME` (used by `db:seed:phase1`, optional)
- `PHASE2_GATEWAY_BASE_URL` (used by `pnpm smoke:phase2:gateway`)
- `PHASE2_API_KEY` (used by `pnpm smoke:phase2:gateway`)
- `PHASE2_ACCOUNT_ID` (used by `pnpm smoke:phase2:gateway`)
- `PHASE2_RUNTIME_ACCOUNT_HANDLE` (used by `pnpm smoke:phase2:gateway` when fake runtime injection is enabled)
- `PHASE2_FAKE_RUNTIME_STATE_DIR` (used by `pnpm smoke:phase2:gateway` for local hybrid runs)
- `PHASE2_DIRECT_RECIPIENT_E164` (optional override for `pnpm smoke:phase2:gateway`)
- `PHASE2_CURSOR_LIMIT` (optional override for `pnpm smoke:phase2:gateway`)

Startup is fail-fast. If configuration is invalid, the service exits with status code `1` and prints all validation errors in one message.

## Status endpoint

`GET /status` returns liveness/readiness state:

```json
{
  "service": "gateway-api",
  "timestamp": "2026-03-04T16:00:00.000Z",
  "liveness": {
    "status": "alive"
  },
  "readiness": {
    "status": "ready|degraded|unready",
    "checks": [
      {
        "name": "process",
        "status": "up|degraded|down|unknown",
        "critical": true,
        "latencyMs": 1,
        "message": "optional"
      },
      {
        "name": "signal-runtime",
        "status": "up|degraded|down|unknown",
        "critical": true,
        "latencyMs": 12,
        "message": "optional"
      },
      {
        "name": "ingest-stream",
        "status": "up|degraded|down|unknown",
        "critical": false,
        "latencyMs": 2,
        "message": "optional"
      }
    ]
  }
}
```

HTTP behavior:
- `200` when readiness is `ready` or `degraded`
- `503` when readiness is `unready`

Runtime probe policy:
- Probe target: `GET http(s)://<SIGNAL_RUNTIME_SERVICE_NAME>.railway.internal:<SIGNAL_RUNTIME_PORT>/api/v1/check`
- `signal-runtime` readiness check is critical.
- `ingest-stream` readiness is non-critical and reports `degraded` while the background ingestion worker is paused, reconnecting, or startup-blocked.
- Retry policy for each `/status` evaluation:
  - up to 3 attempts
  - exponential backoff with jitter (~100ms, then ~300ms)
  - per-attempt timeout derived from `SIGNAL_RUNTIME_TIMEOUT_MS` (minimum `250ms`)

## Request ID policy

- Incoming `x-request-id` is honored when provided.
- Missing request IDs are generated by the API.
- `x-request-id` is always returned in response headers (including errors).

## API auth baseline (Phase 1.2)

- All `/v1/*` routes require `Authorization: Bearer <tenant_api_key>`.
- API keys are validated by prefix lookup + hash verification.
- Revoked keys are denied.
- Successful auth updates `api_keys.last_used_at` on a best-effort basis.

Error envelope for auth failures:

```json
{
  "error": {
    "code": "AUTH_INVALID_KEY|AUTH_REVOKED_KEY",
    "message": "string",
    "requestId": "uuid"
  }
}
```

## Phase 1.2 smoke checks

Use a seeded key from `pnpm db:seed:phase1` and call any available `/v1/*` route.

1. Missing header should return `401` with `AUTH_INVALID_KEY`.
2. Invalid key should return `401` with `AUTH_INVALID_KEY`.
3. Revoked key should return `401` with `AUTH_REVOKED_KEY`.
4. Valid key should authenticate and include `x-request-id` in response headers.

## Link session start endpoint (Phase 1.3)

`POST /v1/link-sessions`

Auth:
- `Authorization: Bearer <tenant_api_key>`

Request body:

```json
{
  "deviceName": "Gateway Device",
  "accountHintE164": "+14155552671"
}
```

`accountHintE164` is optional and accepted for API consistency; Phase 1.3 does not persist it yet.

Success response (`201`):

```json
{
  "linkSessionId": "uuid",
  "deviceLinkUri": "sgnl://linkdevice?uuid=X&pub_key=X",
  "expiresAt": "2026-03-04T18:40:00.000Z",
  "status": "pending"
}
```

Error envelope:

```json
{
  "error": {
    "code": "VALIDATION_ERROR|RUNTIME_UNAVAILABLE",
    "message": "string",
    "requestId": "uuid"
  }
}
```

Phase 1.3 behavior:
- creating a new link session supersedes any existing active pending session for the same tenant.
- default TTL is 10 minutes (`600` seconds); override with `LINK_SESSION_TTL_SECONDS`.

## Phase 1.3 smoke checks

1. Successful create:

```bash
curl -sS -i \
  -X POST "http://127.0.0.1:3000/v1/link-sessions" \
  -H "Authorization: Bearer <seeded_api_key>" \
  -H "Content-Type: application/json" \
  -d '{"deviceName":"Gateway Device"}'
```

Expected:
- HTTP `201`
- body includes `linkSessionId`, `deviceLinkUri`, `expiresAt`, `status: "pending"`.

2. Invalid payload:

```bash
curl -sS -i \
  -X POST "http://127.0.0.1:3000/v1/link-sessions" \
  -H "Authorization: Bearer <seeded_api_key>" \
  -H "Content-Type: application/json" \
  -d '{"deviceName":"   "}'
```

Expected:
- HTTP `422`
- `error.code = "VALIDATION_ERROR"`.

## Link session complete endpoint (Phase 1.4)

`POST /v1/link-sessions/:id/complete`

Auth:
- `Authorization: Bearer <tenant_api_key>`

Request body:

```json
{
  "deviceName": "Gateway Device"
}
```

Success response (`200`):

```json
{
  "accountId": "uuid",
  "e164": "+14155552671",
  "status": "connected"
}
```

Error envelope:

```json
{
  "error": {
    "code": "VALIDATION_ERROR|RUNTIME_UNAVAILABLE|LINK_SESSION_AWAITING_SCAN|LINK_SESSION_NOT_FOUND|LINK_SESSION_EXPIRED|LINK_SESSION_NOT_PENDING",
    "message": "string",
    "requestId": "uuid",
    "details": {
      "expiresAt": "2026-03-04T18:40:00.000Z"
    }
  }
}
```

Phase 1.4 behavior:
- session must exist and belong to authenticated tenant (`404` otherwise).
- `pending` sessions are completable until `expiresAt`.
- completion after expiry marks session `expired` and returns `409 LINK_SESSION_EXPIRED`.
- if `finishLink` times out but runtime health is still up, gateway returns `409 LINK_SESSION_AWAITING_SCAN` with `details.expiresAt`.
- non-pending states (`superseded`, `failed`, `expired`) return `409 LINK_SESSION_NOT_PENDING`.
- repeated completion for an already `completed` session is idempotent and returns existing account payload.
- if a completed session has missing account row drift, gateway re-runs `finishLink` and recovers account linkage.

## Phase 1.4 smoke checks

1. Successful complete (use `linkSessionId` from Phase 1.3 create response):

```bash
curl -sS -i \
  -X POST "http://127.0.0.1:3000/v1/link-sessions/<linkSessionId>/complete" \
  -H "Authorization: Bearer <seeded_api_key>" \
  -H "Content-Type: application/json" \
  -d '{"deviceName":"Gateway Device"}'
```

Expected:
- HTTP `200`
- body includes `accountId`, `e164`, `status: "connected"`.

2. Repeat complete call is idempotent:

```bash
curl -sS -i \
  -X POST "http://127.0.0.1:3000/v1/link-sessions/<linkSessionId>/complete" \
  -H "Authorization: Bearer <seeded_api_key>" \
  -H "Content-Type: application/json" \
  -d '{"deviceName":"Gateway Device"}'
```

Expected:
- HTTP `200`
- returns the same logical account linkage (idempotent outcome).

## Accounts endpoint (Phase 1.5)

`GET /v1/accounts`

Auth:
- `Authorization: Bearer <tenant_api_key>`

Success response (`200`):

```json
{
  "accounts": [
    {
      "accountId": "uuid",
      "e164": "+14155552671",
      "health": "connected",
      "lastHealthCheckedAt": "2026-03-05T03:00:00.000Z"
    }
  ]
}
```

Phase 1.5 behavior:
- accounts are returned in `created_at` ascending order.
- health uses a DB-backed TTL cache (`ACCOUNT_HEALTH_CACHE_TTL_SECONDS`, default `30`).
- stale accounts are probed live against the runtime.
- explicit account-loss signals map to `relink_required`.
- runtime outages do not fail the endpoint; cached/stale health is returned and unresolved accounts degrade gracefully.

## Phase 1.5 smoke checks

1. List linked accounts:

```bash
curl -sS -i \
  -X GET "http://127.0.0.1:3000/v1/accounts" \
  -H "Authorization: Bearer <seeded_api_key>"
```

Expected:
- HTTP `200`
- body includes `accounts`
- linked accounts include `accountId`, `e164`, `health`, and `lastHealthCheckedAt`

For the full end-to-end Phase 1 operator checklist, including link completion, API-key lifecycle SQL, and troubleshooting:
- `AppInfo/Signal-Gateway-Phase-1-Verification-Runbook.md`

## Logging baseline

- Structured JSON logs via Fastify/Pino.
- Common metadata fields on every log line:
  - `service` (`gateway-api`)
  - `env` (`NODE_ENV`)
  - `reqId` for request lifecycle logs
- Sensitive fields are redacted:
  - `req.headers.authorization`
  - `req.headers.cookie`
  - `req.headers["set-cookie"]`
  - `res.headers["set-cookie"]`
- Startup failures are emitted as structured JSON to `stderr`.
