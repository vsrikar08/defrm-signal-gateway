# Phase 1 Plan: Control Plane (Agent-Executable)

## Summary
Create a decision-complete implementation plan for Phase 1 that delivers tenant auth, API key enforcement, account linking (`startLink`/`finishLink`), and account listing with health.

Phase 1 output is split into agent-sized parts that can be implemented independently and merged sequentially.

## Scope
1. Tenant model and API key auth middleware.
2. Link session lifecycle endpoints.
3. Account persistence and listing endpoint.
4. Health computation for accounts using live runtime probe with short TTL cache.
5. Tests and runbook-level verification for control-plane behavior.

## Out of Scope
1. Message send endpoint and idempotency enforcement for outbound sends.
2. Event ingestion worker and cursor-based event pull API.
3. Dead-letter handling and retention jobs beyond minimal fields needed now.

## Public APIs / Interfaces / Types

### HTTP Endpoints
1. `POST /v1/link-sessions`
- Auth: tenant API key required.
- Request body: `{ "deviceName": string, "accountHintE164"?: string }`
- Behavior: create DB link session, call signal-runtime `startLink`.
- Response `201`: `{ "linkSessionId": string, "deviceLinkUri": string, "expiresAt": string, "status": "pending" }`

2. `POST /v1/link-sessions/:id/complete`
- Auth: tenant API key required.
- Request body: `{ "deviceName": string }`
- Behavior: validate session ownership/status/expiry, call signal-runtime `finishLink`, upsert account, close link session.
- Response `200`: `{ "accountId": string, "e164": string, "status": "connected" }`

3. `GET /v1/accounts`
- Auth: tenant API key required.
- Behavior: list tenant accounts and enrich health by live probe + TTL cache.
- Response `200`: `{ "accounts": [ { "accountId": string, "e164": string, "health": "connected|degraded|relink_required", "lastHealthCheckedAt": string|null } ] }`

4. `GET /status`
- Existing from Phase 0; remains unchanged except dependency readiness includes DB + runtime client health.

### Internal Interfaces
1. `AuthContext`
- `{ tenantId: string, apiKeyId: string, keyPrefix: string }`

2. `SignalRuntimeClient`
- `startLink(input: { accountHintE164?: string }): Promise<{ deviceLinkUri: string }>`
- `finishLink(input: { deviceLinkUri: string, deviceName: string }): Promise<{ e164: string, externalAccountRef?: string }>`
- `check(): Promise<{ ok: boolean }>`

3. `AccountHealthResolver`
- `resolveForTenant(tenantId: string, accounts: Account[]): Promise<AccountHealthResult[]>`
- TTL cache default: `30s`.

### Data Model (Phase 1 DDL)
1. `tenants`
- `id uuid pk`
- `name text not null`
- timestamps

2. `api_keys`
- `id uuid pk`
- `tenant_id uuid fk tenants(id) not null`
- `key_prefix text not null`
- `key_hash text not null`
- `status text not null check in ('active','revoked')`
- `last_used_at timestamptz null`
- timestamps
- unique `(tenant_id, key_prefix)`

3. `link_sessions`
- `id uuid pk`
- `tenant_id uuid fk tenants(id) not null`
- `status text not null check in ('pending','completed','expired','failed','superseded')`
- `device_name text not null`
- `device_link_uri text not null`
- `expires_at timestamptz not null`
- `completed_at timestamptz null`
- `failure_reason text null`
- timestamps
- index `(tenant_id, status, expires_at)`

4. `accounts`
- `id uuid pk` (gateway UUID canonical primary key)
- `tenant_id uuid fk tenants(id) not null`
- `e164 text not null`
- `external_account_ref text null`
- `link_session_id uuid fk link_sessions(id) null`
- `health_state text not null default 'degraded' check in ('connected','degraded','relink_required')`
- `last_health_checked_at timestamptz null`
- `last_health_error text null`
- timestamps
- unique `(tenant_id, e164)`

## Multi-Part Breakdown (Coding-Agent Ready)

## Part 1.1: Persistence Foundation
1. Add DB migration framework and initial Phase 1 migrations for `tenants`, `api_keys`, `link_sessions`, `accounts`.
2. Add repository layer contracts for each table.
3. Add seed utility for one test tenant + one active API key (manual-seed workflow).
4. Acceptance:
- migrations apply/rollback cleanly,
- unique and FK constraints enforced,
- seeded key authenticates in local smoke test.

## Part 1.2: Auth Middleware + Tenant Scoping
1. Implement bearer token parser requiring `Authorization: Bearer <key>`.
2. Implement API key verification by prefix lookup + hash compare.
3. Attach `AuthContext` to request.
4. Enforce tenant scoping guard in service layer for all Phase 1 reads/writes.
5. Acceptance:
- missing/invalid/revoked key returns `401`,
- key from tenant A cannot access tenant B data,
- `last_used_at` updated on successful auth.

## Part 1.3: Link Session Start (`POST /v1/link-sessions`)
1. Validate input schema and normalize `deviceName`.
2. Enforce policy: one active link session per tenant; creating new session supersedes previous `pending`.
3. Call `SignalRuntimeClient.startLink`.
4. Persist `pending` session with explicit TTL (`10 minutes` default).
5. Acceptance:
- new session returns URI + expiry,
- previous pending session transitions to `superseded`,
- runtime failure maps to `502` with stable error envelope.

## Part 1.4: Link Session Complete (`POST /v1/link-sessions/:id/complete`)
1. Validate ownership, status, and expiry before runtime call.
2. Call `SignalRuntimeClient.finishLink` using stored URI + request `deviceName`.
3. Upsert account `(tenant_id, e164)` and set `health_state='connected'` on success.
4. Transition session to `completed` with `completed_at`.
5. Handle idempotent completion: repeated calls on completed session return same account payload.
6. Acceptance:
- happy path creates/updates account,
- expired session returns `409`,
- invalid tenant/session combo returns `404`,
- repeated complete returns consistent result.

## Part 1.5: Accounts Listing + Live Health Cache (`GET /v1/accounts`)
1. Implement account list query by tenant.
2. For each account, resolve health by runtime probe with `30s` TTL cache using `accounts.last_health_*` fields.
3. Health mapping:
- probe success -> `connected`,
- probe timeout/transient runtime errors -> `degraded`,
- explicit relink-required runtime signal -> `relink_required`.
4. Persist refreshed health snapshots opportunistically.
5. Acceptance:
- endpoint returns deterministic ordering (created_at asc),
- runtime outage does not fail endpoint; returns stale/derived health with `degraded`,
- TTL behavior covered by tests.

## Part 1.6: Verification, Docs, and Handoff
1. Add Phase 1 smoke script/checklist for link + complete + list flow.
2. Document manual API-key lifecycle operations (create/revoke SQL + hashing helper).
3. Record operational troubleshooting for common failures (expired session, runtime unavailable, relink-required).
4. Acceptance:
- fresh env can execute end-to-end control-plane smoke run,
- docs provide exact command sequence and expected responses.

## Error Contract (All Phase 1 Endpoints)
1. JSON envelope:
- `{ "error": { "code": string, "message": string, "requestId": string } }`
2. Stable error codes:
- `AUTH_INVALID_KEY`
- `AUTH_REVOKED_KEY`
- `LINK_SESSION_NOT_FOUND`
- `LINK_SESSION_EXPIRED`
- `LINK_SESSION_NOT_PENDING`
- `RUNTIME_UNAVAILABLE`
- `VALIDATION_ERROR`

## Test Cases and Scenarios

### Unit
1. API key parsing, hashing, and tenant resolution.
2. Link session state transitions (`pending -> superseded/completed/expired`).
3. Health mapping logic and TTL decisions.
4. Error translation from runtime errors to API error codes.

### Integration
1. `POST /v1/link-sessions` creates pending row and returns URI.
2. `POST /v1/link-sessions/:id/complete` upserts account and marks session complete.
3. Re-complete call is idempotent.
4. `GET /v1/accounts` includes health fields and tenant isolation.
5. Revoked key denied across all endpoints.

### Failure and Edge
1. Runtime timeout on start/finish.
2. Complete called after expiry boundary.
3. Concurrent start-link requests for same tenant.
4. Duplicate E164 linking behavior (upsert, no duplicate account rows).
5. Runtime unavailable during accounts list (returns degraded, not 500).

## Acceptance Criteria for Phase 1 Exit
1. Tenant-authenticated client can create and complete a link session through app-owned QR flow primitives.
2. Linked account appears in `GET /v1/accounts` with health metadata.
3. Tenant isolation proven by tests (no cross-tenant access).
4. All Phase 1 tests pass in CI (unit + integration subset).
5. Docs include runnable smoke flow for operators and agents.

## Assumptions and Defaults Chosen
1. API key lifecycle: manual seed and revocation in Phase 1, no public key-management endpoints.
2. Link session concurrency: one active session per tenant; new session supersedes prior pending.
3. Account identity: store both `e164` and gateway UUID; UUID is PK, `e164` is tenant-unique identity surface.
4. Health strategy: live probe + short TTL cache (30s) with graceful degraded fallback.
5. Phase 1 is greenfield implementation based on current repo state (planning docs only).

## Research References
1. signal-cli JSON-RPC man page: https://github.com/AsamK/signal-cli/blob/master/man/signal-cli-jsonrpc.5.adoc
2. signal-cli raw man page (for method specifics): https://raw.githubusercontent.com/AsamK/signal-cli/master/man/signal-cli-jsonrpc.5.adoc
