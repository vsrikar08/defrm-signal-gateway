# Phase 1 Verification Runbook

Last updated: March 5, 2026

## Objective
Verify that Phase 1 control-plane behavior is complete for `gateway-api`:
- tenant API key auth
- link session start (`POST /v1/link-sessions`)
- link session complete (`POST /v1/link-sessions/:id/complete`)
- account listing with health (`GET /v1/accounts`)

This runbook is the canonical operator checklist for Phase `1.6`.

## Phase 1 Complete Criteria
Phase 1 is complete only when all of the following are true:
1. A valid tenant API key authenticates against `/v1/*` routes.
2. `POST /v1/link-sessions` returns `201` with `linkSessionId`, `deviceLinkUri`, `expiresAt`, and `status = "pending"`.
3. `POST /v1/link-sessions/:id/complete` returns `200` with `accountId`, `e164`, and `status = "connected"`.
4. Repeating the complete call returns `200` again and preserves the same logical account linkage.
5. `GET /v1/accounts` returns the linked account with `health` and `lastHealthCheckedAt`.
6. Manual API-key create/revoke operations are documented and runnable.
7. Common failure cases are understood and mapped to operator actions.

## Preconditions
1. Phase 0 is complete and `AppInfo/Signal-Gateway-Phase-0-Verification-Runbook.md` has a passed evidence bundle.
2. `gateway-api`, `signal-runtime`, and `postgres` are available in the target environment.
3. For local verification:
- `services/gateway-api/.env` exists
- Postgres is reachable via `DATABASE_URL`
- `signal-runtime` is reachable via the configured base URL
4. For staging verification:
- deployed base URL for `gateway-api` is known
- a staging tenant API key exists or can be created manually
5. A trusted QR rendering path is available for the returned `deviceLinkUri`:
- preferred: the main app-owned QR UI
- acceptable fallback: a private local QR renderer
- do not paste the link URI into a public QR website

## Local Smoke Flow

### Step 1: Reset and migrate Phase 1 tables
```bash
cd services/gateway-api
DATABASE_URL=postgresql://postgres:password@localhost:5432/signal_gateway pnpm db:rollback:phase1
DATABASE_URL=postgresql://postgres:password@localhost:5432/signal_gateway pnpm db:migrate
```

Expected:
- rollback prints `Phase 1 rollback complete.`
- migrate completes without SQL errors

### Step 2: Seed one tenant and one active API key
```bash
cd services/gateway-api
DATABASE_URL=postgresql://postgres:password@localhost:5432/signal_gateway \
API_KEY_PEPPER=change-me \
SEED_TENANT_NAME="Local Test Tenant" \
pnpm db:seed:phase1
```

Capture and store:
- `tenantId`
- `apiKeyId`
- raw `apiKey`

Expected:
- output prints `Phase 1 seed complete.`
- output includes `apiKey=sgk_live_<prefix>_<secret>`

### Step 3: Start `gateway-api`
```bash
cd services/gateway-api
node --env-file=.env --import tsx src/server.ts
```

Expected:
- server starts without config errors
- `/status` returns ready or degraded `200` depending on runtime health

### Step 4: Auth smoke checks

Missing header:
```bash
curl -sS -i "http://127.0.0.1:3000/v1/accounts"
```

Expected:
- HTTP `401`
- `error.code = "AUTH_INVALID_KEY"`

Valid header:
```bash
curl -sS -i \
  -H "Authorization: Bearer <seeded_api_key>" \
  "http://127.0.0.1:3000/v1/accounts"
```

Expected:
- HTTP `200`
- response body includes `accounts`

### Step 5: Create a link session
```bash
curl -sS -i \
  -X POST "http://127.0.0.1:3000/v1/link-sessions" \
  -H "Authorization: Bearer <seeded_api_key>" \
  -H "Content-Type: application/json" \
  -d '{"deviceName":"Gateway Device"}'
```

Capture and store:
- `linkSessionId`
- `deviceLinkUri`
- `expiresAt`
- `x-request-id`

Expected:
- HTTP `201`
- body includes `status: "pending"`

### Step 6: Render and scan the QR
1. Render the returned `deviceLinkUri` as a QR code using the app-owned UI or a trusted local renderer.
2. Scan it using the Signal app/device you are linking.
3. Wait until the device-link flow is accepted on the Signal side before continuing.

Expected:
- Signal confirms the linked-device flow is accepted

### Step 7: Complete the link session
```bash
curl -sS -i \
  -X POST "http://127.0.0.1:3000/v1/link-sessions/<linkSessionId>/complete" \
  -H "Authorization: Bearer <seeded_api_key>" \
  -H "Content-Type: application/json" \
  -d '{"deviceName":"Gateway Device"}'
```

Capture and store:
- `accountId`
- `e164`
- `x-request-id`

Expected:
- HTTP `200`
- body includes `status: "connected"`

### Step 8: Confirm idempotent completion
Repeat the same complete call from Step 7.

Expected:
- HTTP `200`
- same logical account linkage is returned
- no duplicate account row is created

### Step 9: Verify accounts listing
```bash
curl -sS -i \
  -X GET "http://127.0.0.1:3000/v1/accounts" \
  -H "Authorization: Bearer <seeded_api_key>"
```

Expected:
- HTTP `200`
- `accounts` contains the linked account
- each account includes:
  - `accountId`
  - `e164`
  - `health`
  - `lastHealthCheckedAt`

## Staging Smoke Flow
1. Confirm Phase 0 health prerequisites first:
```bash
curl -sS -i "<gateway_base_url>/status"
```

2. Run the same auth, link-session create, link-session complete, idempotent re-complete, and `/v1/accounts` checks against the deployed base URL.
3. Record the environment, timestamp, request IDs, and returned identifiers.
4. Use a staging tenant key, not a local seed key.

Minimum staging evidence:
1. `/status` response
2. link-session create response
3. link-session complete response
4. repeated complete response
5. `/v1/accounts` response

## Manual API-Key Lifecycle Operations

## Hash helper
Compute the DB-safe prefix/hash pair for a raw key:
```bash
cd services/gateway-api
RAW_API_KEY='sgk_live_abc123_abcdefghijklmnopqrstuvwxyz' \
API_KEY_PEPPER='change-me' \
pnpm api-key:hash
```

Expected output:
```text
keyPrefix=abc123
keyHash=<sha256>
```

## Create a manual API key
1. Generate or obtain a raw key in the format `sgk_live_<prefix>_<secret>`.
2. Run `pnpm api-key:hash` to get `keyPrefix` and `keyHash`.
3. Insert the row manually:

```bash
psql "$DATABASE_URL" <<'SQL'
insert into api_keys (
  tenant_id,
  key_prefix,
  key_hash,
  status,
  created_at,
  updated_at
) values (
  '<tenant_id>',
  '<keyPrefix>',
  '<keyHash>',
  'active',
  now(),
  now()
);
SQL
```

4. Store the raw key outside the database. The DB stores only the prefix and hash.

## Revoke an API key
```bash
psql "$DATABASE_URL" <<'SQL'
update api_keys
set status = 'revoked',
    updated_at = now()
where tenant_id = '<tenant_id>'
  and key_prefix = '<keyPrefix>';
SQL
```

Expected:
- exactly the intended row is updated
- future requests with that raw key return `401 AUTH_REVOKED_KEY`

## Verify API-key state
```bash
psql "$DATABASE_URL" <<'SQL'
select id, tenant_id, key_prefix, status, last_used_at, created_at, updated_at
from api_keys
where tenant_id = '<tenant_id>'
order by created_at asc;
SQL
```

## Troubleshooting

### `409 LINK_SESSION_EXPIRED`
Symptom:
- complete call returns `LINK_SESSION_EXPIRED`

Likely cause:
- the operator attempted completion after `expiresAt`

Action:
1. create a new link session
2. re-render the new `deviceLinkUri`
3. complete the new session before expiry

### `409 LINK_SESSION_AWAITING_SCAN`
Symptom:
- link-session complete returns `409`
- `error.code = "LINK_SESSION_AWAITING_SCAN"`
- `error.details.expiresAt` identifies the retry deadline

Likely cause:
- the QR has not been scanned yet, or the linked-device flow has not been approved in Signal

Action:
1. render the latest `deviceLinkUri` as a QR code
2. scan and approve it in Signal
3. retry the complete call before `error.details.expiresAt`
4. if the session expires first, create a new link session

### `502 RUNTIME_UNAVAILABLE`
Symptom:
- link-session create or complete returns `502`
- `/v1/accounts` may degrade instead of failing hard

Action:
1. check runtime self-health:
```bash
curl -sS -i "http://127.0.0.1:8080/api/v1/check"
```
2. check gateway readiness:
```bash
curl -sS -i "<gateway_base_url>/status"
```
3. verify `signal-runtime` private reachability and deployment health
4. retry only after runtime health is restored

### `relink_required` in `/v1/accounts`
Symptom:
- `GET /v1/accounts` returns `health: "relink_required"`

Likely cause:
- runtime probe indicates the linked account needs to be re-established

Action:
1. create a fresh link session
2. re-scan the new QR
3. complete the new link flow
4. re-check `/v1/accounts` for `health: "connected"`

## Evidence Checklist
Capture and store the following with timestamps:
1. auth smoke response with a valid key
2. create-link request/response
3. complete-link request/response
4. repeated complete request/response
5. `/v1/accounts` response
6. request IDs for all recorded calls
7. environment/base URL used
8. resulting `tenantId`, `accountId`, and `e164`

## Phase 2 Handoff Prerequisites
Before starting Phase 2 implementation:
1. This runbook has one full passed local verification bundle.
2. This runbook has one full passed staging verification bundle.
3. Manual API-key creation and revocation procedures are tested by an operator.
4. Any observed Phase 1 drift or paper cuts are recorded before Phase 2 work starts.
