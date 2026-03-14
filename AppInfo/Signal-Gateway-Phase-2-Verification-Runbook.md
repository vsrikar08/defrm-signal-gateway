# Phase 2 Verification Runbook

Last updated: March 14, 2026

## Objective
Verify that Phase 2 messaging-core behavior is complete for `gateway-api`:
- outbound direct-message send (`POST /v1/messages/send`)
- inbound event ingestion from `signal-runtime`
- cursor-based polling (`GET /v1/events/incoming`)
- at-least-once replay semantics and consumer handoff guidance

This runbook is the canonical operator checklist for Phase `2.7`.

## Phase 2 Complete Criteria
Phase 2 is complete only when all of the following are true:
1. `POST /v1/messages/send` returns `202` for a direct message from a linked account.
2. An inbound event is persisted and becomes visible through `GET /v1/events/incoming`.
3. Replaying cursor `0` returns the same `eventId` again, demonstrating at-least-once semantics.
4. Polling from the returned `nextCursor` yields an empty page and preserves the same `nextCursor`.
5. Consumer guidance for `eventId` dedup and cursor advancement is documented and understood.
6. One full local hybrid evidence bundle exists.
7. One full staging evidence bundle exists.

## Preconditions
1. Phase 0 and Phase 1 are complete:
- `AppInfo/Signal-Gateway-Phase-0-Verification-Runbook.md`
- `AppInfo/Signal-Gateway-Phase-1-Verification-Runbook.md`
2. `gateway-api`, `signal-runtime`, and `postgres` are available in the target environment.
3. For local verification:
- `services/gateway-api/.env` exists
- Postgres is reachable via `DATABASE_URL`
- local name resolution sends `signal-runtime.railway.internal` to `127.0.0.1`
- `INGEST_PAUSE` is unset or `false`
4. For staging verification:
- deployed base URL for `gateway-api` is known
- a staging tenant API key exists
- one linked staging account already exists, or can be created via the Phase 1 runbook
- one controlled recipient exists for outbound verification
- one second real Signal sender exists for inbound verification
5. The local hybrid smoke helper assumes a freshly reset Phase 1 + Phase 2 database state.

## Local Smoke Flow

### Step 1: Reset and migrate Phase 1 + Phase 2 tables
```bash
cd services/gateway-api
DATABASE_URL=postgresql://postgres:password@localhost:5432/signal_gateway pnpm db:rollback:phase2
DATABASE_URL=postgresql://postgres:password@localhost:5432/signal_gateway pnpm db:rollback:phase1
DATABASE_URL=postgresql://postgres:password@localhost:5432/signal_gateway pnpm db:migrate
```

Expected:
- rollback prints `Phase 2 rollback complete.`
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

### Step 3: Route local runtime DNS to `127.0.0.1`
Add a temporary hosts entry so the existing gateway config resolves the local runtime:

```text
127.0.0.1 signal-runtime.railway.internal
```

Expected:
- `ping -c 1 signal-runtime.railway.internal` resolves to `127.0.0.1`

Note:
- remove the temporary hosts entry when local verification is complete if your workstation does not need it afterward

### Step 4: Start local `signal-runtime` against the fake CLI
Use a writable state dir and reuse that same path in the Phase 2 smoke helper:

```bash
mkdir -p /tmp/signal-runtime-config /tmp/signal-runtime-state
cd services/signal-runtime
PORT=8080 \
SIGNAL_CLI_BIN=../gateway-api/test/fixtures/fake-signal-cli.py \
SIGNAL_CLI_CONFIG_DIR=/tmp/signal-runtime-config \
FAKE_SIGNAL_CLI_STATE_DIR=/tmp/signal-runtime-state \
PYTHONDONTWRITEBYTECODE=1 \
python3 runtime_server.py
```

Expected:
- server starts without Python errors
- `curl -sS -i "http://127.0.0.1:8080/api/v1/check"` returns `HTTP 200`

### Step 5: Start `gateway-api`
```bash
cd services/gateway-api
node --env-file=.env --import tsx src/server.ts
```

Expected:
- server starts without config errors
- `curl -sS -i "http://127.0.0.1:3000/status"` returns `HTTP 200`
- readiness is `ready` or `degraded`
- if degraded, only the non-critical `ingest-stream` check is degraded

### Step 6: Create a local fake-runtime link session
The fake runtime does not require a real QR scan. Still execute the Phase 1 API flow so the account is created the same way as production.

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

### Step 7: Complete the local link session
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

### Step 8: Run the Phase 2 gateway smoke helper
Use the linked account `e164` from Step 7 as `PHASE2_RUNTIME_ACCOUNT_HANDLE`.

```bash
cd services/gateway-api
PHASE2_GATEWAY_BASE_URL=http://127.0.0.1:3000 \
PHASE2_API_KEY='<seeded_api_key>' \
PHASE2_ACCOUNT_ID='<accountId>' \
PHASE2_RUNTIME_ACCOUNT_HANDLE='<e164>' \
PHASE2_FAKE_RUNTIME_STATE_DIR=/tmp/signal-runtime-state \
pnpm smoke:phase2:gateway
```

Expected:
- script prints `Phase 2 gateway smoke passed.`
- outbound send returns `202`
- one inbound message event is injected and then visible through `/v1/events/incoming`
- replay from cursor `0` sees the same `eventId`
- polling from `nextCursor` returns an empty page with unchanged `nextCursor`

### Step 9: Capture supporting API evidence
If deeper evidence is needed beyond the helper success line, record these calls directly:

Direct send:
```bash
curl -sS -i \
  -X POST "http://127.0.0.1:3000/v1/messages/send" \
  -H "Authorization: Bearer <seeded_api_key>" \
  -H "Content-Type: application/json" \
  -d '{
    "accountId":"<accountId>",
    "clientMessageId":"manual-phase2-check",
    "text":"manual outbound",
    "recipient":{"type":"e164","e164":"+14155552671"}
  }'
```

Cursor poll:
```bash
curl -sS -i \
  -X GET "http://127.0.0.1:3000/v1/events/incoming?cursor=0&limit=2&accountId=<accountId>" \
  -H "Authorization: Bearer <seeded_api_key>"
```

Replay same cursor:
```bash
curl -sS -i \
  -X GET "http://127.0.0.1:3000/v1/events/incoming?cursor=0&limit=2&accountId=<accountId>" \
  -H "Authorization: Bearer <seeded_api_key>"
```

Empty page from `nextCursor`:
```bash
curl -sS -i \
  -X GET "http://127.0.0.1:3000/v1/events/incoming?cursor=<nextCursor>&limit=2&accountId=<accountId>" \
  -H "Authorization: Bearer <seeded_api_key>"
```

## Staging Smoke Flow
1. Confirm gateway health:
```bash
curl -sS -i "<gateway_base_url>/status"
```

Expected:
- HTTP `200`
- readiness is `ready` or acceptable `degraded`

2. Send a direct outbound message:
```bash
curl -sS -i \
  -X POST "<gateway_base_url>/v1/messages/send" \
  -H "Authorization: Bearer <staging_api_key>" \
  -H "Content-Type: application/json" \
  -d '{
    "accountId":"<staging_account_id>",
    "clientMessageId":"staging-phase2-<timestamp>",
    "text":"staging outbound verification",
    "recipient":{"type":"e164","e164":"<controlled_recipient_e164>"}
  }'
```

Capture and store:
- `messageId`
- `clientMessageId`
- `submittedAt`
- `x-request-id`

Expected:
- HTTP `202`
- response body includes `status: "accepted"`

3. From the second real Signal account, send one inbound message to the linked staging account.

Expected:
- the message is delivered to the linked account on Signal

4. Poll the first cursor page:
```bash
curl -sS -i \
  -X GET "<gateway_base_url>/v1/events/incoming?cursor=0&limit=2&accountId=<staging_account_id>" \
  -H "Authorization: Bearer <staging_api_key>"
```

Capture and store:
- `eventId`
- `cursorSeq`
- `nextCursor`
- `hasMore`
- `x-request-id`

Expected:
- HTTP `200`
- response contains the inbound event for the linked staging account

5. Replay the same cursor:
```bash
curl -sS -i \
  -X GET "<gateway_base_url>/v1/events/incoming?cursor=0&limit=2&accountId=<staging_account_id>" \
  -H "Authorization: Bearer <staging_api_key>"
```

Expected:
- HTTP `200`
- the same `eventId` appears again

6. Poll from the returned `nextCursor`:
```bash
curl -sS -i \
  -X GET "<gateway_base_url>/v1/events/incoming?cursor=<nextCursor>&limit=2&accountId=<staging_account_id>" \
  -H "Authorization: Bearer <staging_api_key>"
```

Expected:
- HTTP `200`
- `events` is empty after the already-recorded event has been consumed from that cursor position
- `nextCursor` remains unchanged on the empty page

## Consumer Guidance
1. Treat `eventId` as the stable dedup key.
2. The API provides at-least-once delivery semantics, not exactly-once delivery semantics.
3. Only advance the consumer’s stored cursor after downstream processing succeeds.
4. If downstream processing fails after fetching a page, retry from the prior stored cursor.
5. `nextCursor` is the last returned `cursorSeq`; an empty page echoes the input cursor back.
6. `hasMore` only means additional rows remain after the current page.
7. If using `accountId`, pass only an account that belongs to the authenticated tenant.

## Troubleshooting

### `502 RUNTIME_UNAVAILABLE`
Symptom:
- send, link, or polling-related readiness checks return `502`

Action:
1. check runtime self-health:
```bash
curl -sS -i "http://127.0.0.1:8080/api/v1/check"
```
2. check gateway readiness:
```bash
curl -sS -i "<gateway_base_url>/status"
```
3. verify the local or staging runtime is reachable at `signal-runtime.railway.internal:8080`
4. retry only after runtime health is restored

### `/status` is degraded for more than `ingest-stream`
Symptom:
- `/status` returns `degraded`
- a check other than `ingest-stream` is not `up`

Action:
1. do not treat the environment as Phase 2 verification-ready
2. restore the critical dependency first
3. rerun the verification sequence from the beginning

### `404 ACCOUNT_NOT_FOUND`
Symptom:
- send or event-poll request returns `ACCOUNT_NOT_FOUND`

Likely cause:
- `accountId` does not belong to the authenticated tenant
- local link completion did not finish successfully

Action:
1. re-run `GET /v1/accounts` with the same tenant API key
2. confirm the intended `accountId` is present
3. if not present, rerun the Phase 1 link flow

### `409 MESSAGE_IDEMPOTENCY_CONFLICT`
Symptom:
- resend with the same `clientMessageId` returns conflict

Likely cause:
- the same `clientMessageId` was previously used with different text or recipient data

Action:
1. generate a new `clientMessageId`
2. keep client-generated message IDs stable across retries for the same logical send

### `422 EVENT_CURSOR_INVALID` or `422 EVENT_LIMIT_INVALID`
Symptom:
- `/v1/events/incoming` rejects the query

Action:
1. pass `cursor` as an unsigned integer string
2. keep `limit` within `1..500`
3. do not send UUIDs, timestamps, or opaque tokens as the cursor value

### Local hybrid helper times out waiting for inbound event
Symptom:
- `pnpm smoke:phase2:gateway` fails while polling `/v1/events/incoming`

Likely cause:
- `PHASE2_FAKE_RUNTIME_STATE_DIR` does not match the runtime’s `FAKE_SIGNAL_CLI_STATE_DIR`
- `PHASE2_RUNTIME_ACCOUNT_HANDLE` does not match the linked account `e164`
- the database was not freshly reset and the helper is running against a noisy history

Action:
1. confirm the runtime state dir is exactly the same path in both commands
2. set `PHASE2_RUNTIME_ACCOUNT_HANDLE` to the linked account `e164`
3. rerun the reset + migrate steps and repeat the local flow

## Evidence Checklist
Capture and store the following with timestamps:
1. `/status` response for the target environment
2. direct-send request/response
3. first cursor-poll request/response
4. replay-cursor request/response
5. empty-page request/response from `nextCursor`
6. request IDs for all recorded calls
7. environment/base URL used
8. resulting `tenantId`, `accountId`, and linked account `e164`
9. helper output for the local hybrid run

## Phase 3 Handoff Prerequisites
Before starting Phase 3 implementation:
1. This runbook has one full passed local hybrid verification bundle.
2. This runbook has one full passed staging verification bundle.
3. Consumer guidance for cursor storage, replay, and `eventId` dedup has been handed off to the downstream poller owner.
4. Any observed Phase 2 drift or paper cuts are recorded before Phase 3 work starts.

## Appendix: Optional Group Send Check
Group send is supported in Phase 2, but it is not a required signoff criterion for this runbook.

Optional smoke call:
```bash
curl -sS -i \
  -X POST "<gateway_base_url>/v1/messages/send" \
  -H "Authorization: Bearer <tenant_api_key>" \
  -H "Content-Type: application/json" \
  -d '{
    "accountId":"<accountId>",
    "clientMessageId":"group-phase2-<timestamp>",
    "text":"group verification",
    "recipient":{"type":"group","groupId":"<group_id>"}
  }'
```

Expected:
- HTTP `202`
- body includes `status: "accepted"`
