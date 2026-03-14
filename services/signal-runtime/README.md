# signal-runtime

Private service wrapper for running `signal-cli` in daemon HTTP mode.

This service is internal-only and should not expose public ingress. `gateway-api` connects over Railway private networking to call the runtime health endpoint and JSON-RPC API.

## Railway deployment baseline (Phase 0.5)

Phase 0.5 deployment target for this service:
- Railway service source: prebuilt OCI image `ghcr.io/asamk/signal-cli:latest`
- Service name: `signal-runtime` (locked)
- Public networking: disabled (private network only)
- Persistent volume mount path: `/var/lib/signal-cli`
- Start command (required): `daemon --http=0.0.0.0:8080`

Why this is used now:
- No Dockerfile maintenance burden during bootstrap.
- Keeps API deploy flow source-based while isolating signal-cli runtime behavior.

Version/update policy for `latest`:
- `latest` can drift without code changes in this repo.
- As of March 4, 2026, upstream release `v0.14.0` exists, while GHCR semver tags are still published up to `0.13.2`; use `latest` or a tested digest until newer semver tags appear.
- After every runtime deploy, validate both:
  - `http://127.0.0.1:8080/api/v1/check` from the `signal-runtime` shell.
  - `GET /status` on `gateway-api` (readiness must stay `ready`).
- Record deployed image digest in release notes for rollback traceability.

## Runtime contract

`signal-cli` daemon HTTP endpoints used by the gateway:
- `GET /api/v1/check` for runtime health
- `POST /api/v1/rpc` for JSON-RPC methods
- `GET /api/v1/events` for SSE event stream (later phases)

## Environment variables

| Variable | Default | Notes |
| --- | --- | --- |
| `SIGNAL_CLI_BIN` | `signal-cli` | Path to signal-cli binary |
| `SIGNAL_CLI_CONFIG_DIR` | `/var/lib/signal-cli` | Persistent account/key state directory |
| `SIGNAL_CLI_HTTP_BIND` | `0.0.0.0` | Bind address for daemon HTTP server |
| `SIGNAL_CLI_HTTP_PORT` | `8080` | Port for daemon HTTP server |
| `SIGNAL_CLI_EXTRA_ARGS` | _empty_ | Optional extra daemon args |

## Persistent volume

Mount a persistent volume at:
- `/var/lib/signal-cli`

Do not use ephemeral storage for this path. Linked device/account state is stored there.

## Start command

Use the included startup wrapper:

```bash
./start-runtime.sh
```

Equivalent command:

```bash
signal-cli --config=/var/lib/signal-cli daemon --http=0.0.0.0:8080
```

When deployed via the `ghcr.io/asamk/signal-cli` image, use Railway's service start command override:

```bash
daemon --http=0.0.0.0:8080
```

The container image entrypoint already executes `signal-cli --config=/var/lib/signal-cli`, so only daemon args are required here.

## Smoke checks

Canonical smoke/evidence workflow:
- `AppInfo/Signal-Gateway-Phase-0-Verification-Runbook.md`

From within `signal-runtime`:

```bash
curl -i "http://127.0.0.1:${SIGNAL_CLI_HTTP_PORT:-8080}/api/v1/check"
```

From `gateway-api` service shell (private network path):

```bash
curl -i "http://signal-runtime.railway.internal:8080/api/v1/check"
```
