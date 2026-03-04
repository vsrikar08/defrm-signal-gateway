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

Optional placeholders (validated when provided):

| Variable | Validation |
| --- | --- |
| `DATABASE_URL` | valid `postgres://` or `postgresql://` URL |
| `API_KEY_PEPPER` | non-empty string |
| `LINK_SESSION_TTL_SECONDS` | integer `60..3600` |
| `ACCOUNT_HEALTH_CACHE_TTL_SECONDS` | integer `5..300` |
| `INCOMING_EVENT_RETENTION_DAYS` | integer `1..30` |
| `LAUNCH_FREEZE` | `true` or `false` |
| `INGEST_PAUSE` | `true` or `false` |
| `READ_ONLY_MODE` | `true` or `false` |
| `SEND_GLOBAL_RATE_LIMIT_PER_MIN` | integer `>=1` |

Startup is fail-fast. If configuration is invalid, the service exits with status code `1` and prints all validation errors in one message.
