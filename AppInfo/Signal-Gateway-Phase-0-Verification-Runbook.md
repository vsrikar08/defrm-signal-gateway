# Phase 0 Verification Runbook

Last updated: March 4, 2026

## Objective
Verify Phase 0 bootstrap is complete for the split Railway topology:
- `gateway-api` (public service)
- `signal-runtime` (private service)
- `postgres` (managed service)

This runbook is the canonical operator checklist for Part `0.6`.

## Phase 0 Complete Criteria
Phase 0 is complete only when all of the following are true:
1. `signal-runtime` responds `HTTP 200` on `GET /api/v1/check`.
2. `gateway-api` can reach `signal-runtime.railway.internal` from private networking.
3. `gateway-api` responds `HTTP 200` on `GET /status`.
4. `GET /status` payload contains `readiness.status = "ready"`.
5. Evidence artifacts are captured and attached to the release notes/PR.

## Preconditions
1. Railway services exist in the same environment with locked names:
- `gateway-api`
- `signal-runtime`
- `postgres`
2. `signal-runtime` deploy source is `ghcr.io/asamk/signal-cli:latest`.
3. `signal-runtime` start command is `daemon --http=0.0.0.0:8080`.
4. `signal-runtime` volume is mounted at `/var/lib/signal-cli`.
5. `gateway-api` root directory is `services/gateway-api`.
6. `gateway-api` deploy healthcheck path is `/status`.

## Primary Smoke Flow (Railway)

### Step 1: Runtime self-health (from `signal-runtime` service shell)
```bash
curl -sS -i "http://127.0.0.1:8080/api/v1/check"
```

Expected:
- status line includes `HTTP/1.1 200` or `HTTP/2 200`.

### Step 2: Private DNS connectivity (from `gateway-api` service shell)
```bash
curl -sS -i "http://signal-runtime.railway.internal:8080/api/v1/check"
```

Expected:
- status line includes `HTTP/1.1 200` or `HTTP/2 200`.
- confirms private hostname resolution and runtime reachability.

### Step 3: Gateway readiness (from `gateway-api` service shell)
```bash
curl -sS -i "http://127.0.0.1:${PORT}/status"
```

Expected:
- status line includes `HTTP/1.1 200` or `HTTP/2 200`.
- response body contains `"service":"gateway-api"`.
- response body contains `"status":"ready"` under `readiness`.

## Staging Live Check (Required Extension)
Run the same three commands in the staging Railway environment before Phase 1 work starts.

Staging pass criteria:
1. Runtime self-health passes.
2. Gateway-to-runtime private DNS path passes.
3. Gateway `/status` is `200` and `readiness.status = "ready"`.

## Evidence Checklist
Capture and store the following with timestamps:
1. Output of Step 1 (`signal-runtime` local health).
2. Output of Step 2 (private DNS health call from `gateway-api`).
3. Output of Step 3 (`gateway-api /status` response).
4. Deployed `signal-runtime` image digest in Railway.
5. Confirmed service names (`gateway-api`, `signal-runtime`) in Railway.

## Known Non-Goals (Phase 0)
1. No tenant auth model.
2. No API key lifecycle endpoints.
3. No account link session APIs (`startLink`/`finishLink`) exposed by gateway.
4. No outbound send API.
5. No inbound event ingestion/poll cursor API.

## Phase 1 Handoff Prerequisites
Before starting Phase 1 implementation:
1. This runbook has a full passed evidence bundle for staging.
2. `gateway-api` config contract is stable and documented in `services/gateway-api/README.md`.
3. `signal-runtime` deployment contract is stable and documented in `services/signal-runtime/README.md`.
4. Runtime endpoint contract is confirmed:
- `GET /api/v1/check`
- `POST /api/v1/rpc`
- `GET /api/v1/events` (for later phases)
5. Any open infra drifts are recorded (if none, record "none").
