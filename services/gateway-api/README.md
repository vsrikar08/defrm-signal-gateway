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

## Database migrations (Phase 1.1)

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

Additional script-only env var:
- `SEED_TENANT_NAME` (used by `db:seed:phase1`, optional).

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
