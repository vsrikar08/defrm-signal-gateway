# signal-runtime

Private service wrapper for running `signal-cli` through a small HTTP adapter.

This service is internal-only and should not expose public ingress. `gateway-api` connects over Railway private networking to call the runtime health endpoint and JSON-RPC API.

## Railway deployment baseline

Current deployment target for this service:
- Railway service source: `services/signal-runtime/Dockerfile`
- Service name: `signal-runtime` (locked)
- Public networking: disabled (private network only)
- Persistent volume mount path: `/var/lib/signal-cli`
- Container command: `python3 /app/runtime_server.py`

Why this is used now:
- The raw `signal-cli` daemon HTTP JSON-RPC flow was not reliable for the `startLink` / `finishLink` provisioning lifecycle.
- The wrapper keeps a dedicated `signal-cli jsonRpc` process alive per provisioning session so the in-memory link state survives from QR generation through device approval.
- Stateless methods like `listAccounts` and `listDevices` still use fresh one-off `signal-cli jsonRpc` calls.

Version/update policy for `latest`:
- The Dockerfile currently still layers on top of `ghcr.io/asamk/signal-cli:latest`.
- `latest` can drift without code changes in this repo.
- After every runtime deploy, validate both:
  - `http://127.0.0.1:8080/api/v1/check` from the `signal-runtime` shell.
  - `GET /status` on `gateway-api` (readiness must stay `ready`).
- Record deployed image digest in release notes for rollback traceability.

## Runtime contract

HTTP endpoints exposed by this wrapper:
- `GET /api/v1/check` for runtime health
- `POST /api/v1/rpc` for JSON-RPC methods expected by `gateway-api`
- `GET /api/v1/events` for internal SSE delivery of runtime notifications

Current RPC handling:
- `startLink`: starts a dedicated persistent `signal-cli jsonRpc` session and stores it by `deviceLinkUri`
- `finishLink`: resumes the matching persistent provisioning session
- all other methods: run through a fresh one-off `signal-cli jsonRpc` invocation

Event stream handling:
- the wrapper remains the only runtime surface; no separate `signal-cli daemon --http` sidecar is introduced in Phase 2.2
- `/api/v1/events` is synthesized from a dedicated long-lived `signal-cli jsonRpc` subscription session
- stream format is `text/event-stream` with `event: runtime_event`
- payload shape:
  - `receivedAt` (wrapper-generated ISO timestamp)
  - `notification` (raw JSON-RPC notification payload from the subscription session)
- heartbeat comments are emitted every 15 seconds as `: keepalive`
- the Phase 2.2 stream is transport-only; no persistence or replay exists here yet
- event durability is not guaranteed until Phase 2.4 persists inbound events in `gateway-api`

## Environment variables

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` | `8080` | HTTP port exposed by the wrapper |
| `SIGNAL_RUNTIME_BIND` | `0.0.0.0` | HTTP bind address for the wrapper |
| `SIGNAL_CLI_BIN` | `/opt/signal-cli/bin/signal-cli` | Path to signal-cli binary |
| `SIGNAL_CLI_CONFIG_DIR` | `/var/lib/signal-cli` | Persistent account/key state directory |
| `CHECK_TIMEOUT_SECONDS` | `5` | Timeout for `/api/v1/check` one-off `listAccounts` probe |
| `RPC_TIMEOUT_SECONDS` | `20` | Timeout for stateless one-off RPC calls |
| `PROVISIONING_SESSION_TTL_SECONDS` | `900` | How long to keep a provisioning session process alive |
| `JANITOR_INTERVAL_SECONDS` | `15` | Cleanup sweep interval for expired provisioning sessions |

## Persistent volume

Mount a persistent volume at:
- `/var/lib/signal-cli`

Do not use ephemeral storage for this path. Linked device/account state is stored there.

## Container build

Build from:
- [Dockerfile](/home/allisonmahmood/Documents/Dev/defrm-signal-gateway/services/signal-runtime/Dockerfile)

Runtime entrypoint:
- [runtime_server.py](/home/allisonmahmood/Documents/Dev/defrm-signal-gateway/services/signal-runtime/runtime_server.py)

## Smoke checks

Canonical smoke/evidence workflow:
- `AppInfo/Signal-Gateway-Phase-0-Verification-Runbook.md`

From within `signal-runtime`:

```bash
curl -i "http://127.0.0.1:${PORT:-8080}/api/v1/check"
```

From `gateway-api` service shell (private network path):

```bash
curl -i "http://signal-runtime.railway.internal:8080/api/v1/check"
```

Event stream smoke:

```bash
curl -N "http://127.0.0.1:${PORT:-8080}/api/v1/events"
```

Expected:
- HTTP `200`
- `content-type: text/event-stream`
- periodic `: keepalive` comments when idle
