# signal-runtime

Private service wrapper for running `signal-cli` in daemon HTTP mode.

This service is internal-only and should not expose public ingress. `gateway-api` connects over Railway private networking to call the runtime health endpoint and JSON-RPC API.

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

## Smoke checks

From within `signal-runtime`:

```bash
curl -i "http://127.0.0.1:${SIGNAL_CLI_HTTP_PORT:-8080}/api/v1/check"
```

From `gateway-api` service shell (private network path):

```bash
curl -i "http://signal-runtime.railway.internal:8080/api/v1/check"
```
