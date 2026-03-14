# Phase 0 Plan: Signal Gateway Bootstrap (Agent-Executable)

## Summary
Phase 0 will deliver a runnable, observable bootstrap for the Signal Gateway using Option A split topology:
- `gateway-api` (Node LTS + Fastify + TypeScript)
- `signal-runtime` (signal-cli daemon, private/internal only)
- Postgres provisioned and reachable
- Railway private networking wired
- Baseline health and connectivity checks passing

This phase is intentionally split into PR-sized vertical slices so each part can be owned by a coding agent end-to-end.

## Bun vs Node Decision (Arguments + Chosen Default)
- `Node runtime + Fastify` (chosen for Phase 0):
  - Pros: highest ecosystem compatibility for SDKs, ORM/migrations, tooling, CI, and Railway operational patterns.
  - Pros: lower bootstrap risk while infra and service boundaries are still forming.
  - Cons: lower raw runtime performance potential vs Bun in some workloads.
- `Bun runtime now`:
  - Pros: faster startup and strong performance profile.
  - Pros: integrated tooling/runtime can simplify some scripts.
  - Cons: compatibility edge cases can appear with Node-focused libs/tooling and can slow early delivery.
- `Dual runtime now`:
  - Pros: flexibility and optionality.
  - Cons: added Phase 0 complexity and larger test matrix.

Default: ship Node in Phase 0; add a scoped Bun evaluation task for later re-baselining.

## Public APIs / Interfaces / Types Added in Phase 0
1. External endpoint:
- `GET /status` returns liveness/readiness payload for Railway health checks.

2. Internal service-to-service check path (gateway -> signal-runtime):
- gateway-side internal probe abstraction (no public exposure).
- signal-runtime health target based on signal-cli daemon check endpoint.

3. Initial core types/interfaces:
- `AppConfig` (typed env/config contract)
- `HealthStatus` response schema
- `SignalRuntimeClient` interface with `check()` method
- structured log event schema (startup/health/connectivity failures)

## Multi-Part Breakdown (Coding-Agent Ready)

### Part 0.1: API Service Scaffold
Scope:
- Create `gateway-api` project skeleton (TypeScript, Fastify, test/lint tooling).
- Establish directory conventions (`src/config`, `src/http`, `src/clients`, `src/lib`).
- Add scripts for dev/build/test/typecheck.

Deliverables:
- Bootable API service with a minimal root route and startup path.
- CI-ready script set (`lint`, `typecheck`, `test`, `build`).

Acceptance:
- `npm run build` and `npm test` pass locally.
- Service starts and binds configured `PORT`.

### Part 0.2: Typed Config + Startup Guardrails
Scope:
- Add strict env parsing/validation (required vars, defaults, fail-fast).
- Define environment contract for Railway and local dev.
- Add `.env.example` and config docs.

Deliverables:
- Central config module returning typed `AppConfig`.
- Startup fails with explicit error if required env vars missing/invalid.

Acceptance:
- Unit tests for config parsing/defaults/failure cases.
- Misconfigured env exits non-zero with clear error text.

### Part 0.3: Health + Logging Baseline
Scope:
- Implement `GET /status` returning liveness/readiness JSON.
- Add structured logger and request logging middleware.
- Add correlation/request ID propagation baseline.

Deliverables:
- Health contract and response schema.
- Log conventions documented (fields, severity, error envelope).

Acceptance:
- `/status` returns 200 in healthy boot.
- Health/readiness tests cover healthy + dependency-degraded states.
- Logs are JSON and include request id + service metadata.

Implementation notes (locked for 0.3):
- `/status` response uses explicit `liveness` + `readiness` objects and dependency checks.
- HTTP code is `503` only when readiness is `unready`; `ready`/`degraded` return `200`.
- Request correlation uses `x-request-id` (honor incoming, generate otherwise, always echo response header).
- Logging baseline is Fastify/Pino JSON with service metadata and sensitive header redaction.

### Part 0.4: Signal Runtime Service Baseline
Scope:
- Stand up `signal-runtime` service config (daemon mode, persistent volume mount).
- Define gateway internal client probe to signal-runtime health endpoint.
- Add retry/backoff for probe used during readiness evaluation.

Deliverables:
- Runtime service runbook (env vars, volume path, start command).
- `SignalRuntimeClient.check()` implementation in gateway-api.

Acceptance:
- From `gateway-api`, internal check to signal-runtime succeeds over private network.
- Gateway readiness reflects runtime connectivity status.

Implementation notes (locked for 0.4):
- Runtime health probe target is `GET /api/v1/check` on the signal-cli daemon HTTP endpoint.
- Gateway readiness treats `signal-runtime` connectivity as critical (`down` => overall `unready` => HTTP `503`).
- Probe retry policy is 3 attempts with jittered exponential backoff (`~100ms`, then `~300ms`).
- Part 0.4 includes runtime runbook + service skeleton only; Railway topology/config-as-code updates remain in Part 0.5.

### Part 0.5: Railway Topology + Config-as-Code Alignment
Scope:
- Align repo Railway config with chosen split topology.
- Resolve builder mismatch risk (`DOCKERFILE` selected without a maintained Dockerfile for API service).
- Document service creation order and required Railway vars for all Phase 0 services.

Deliverables:
- `services/gateway-api/railway.toml` committed with explicit build/deploy settings.
- Updated per-service Railway deployment guidance (`gateway-api` + `signal-runtime`).
- Explicit internal hostname conventions (`<service>.railway.internal`) usage docs.

Acceptance:
- Deploy docs produce working `gateway-api` + `signal-runtime` + Postgres setup.
- Railway health checks for API succeed against `/status`.

Implementation notes (locked for 0.5):
- Service creation order:
  1. `postgres` (Railway managed)
  2. `signal-runtime` (private service from `ghcr.io/asamk/signal-cli:latest`)
  3. `gateway-api` (source deploy via Railpack)
- Required stable service names: `gateway-api`, `signal-runtime`.
- `gateway-api` must use service root `services/gateway-api` and load config from `services/gateway-api/railway.toml`.
- `gateway-api` deploy healthcheck is `GET /status`.
- `signal-runtime` requires persistent volume mounted at `/var/lib/signal-cli`.
- `signal-runtime` start command in Railway is `daemon --http=0.0.0.0:8080`.
- Internal runtime target for gateway remains `http://signal-runtime.railway.internal:8080`.
- `signal-runtime` image tag strategy for Phase 0.5 is `latest` with post-deploy verification and digest recording.

### Part 0.6: Phase 0 Verification Harness + Handoff
Scope:
- Add smoke verification checklist and commands.
- Add minimal integration smoke test for gateway->runtime health path.
- Document known non-goals (no link/send/events business logic yet).

Deliverables:
- `AppInfo` Phase 0 verification section with copy-paste commands.
- Dedicated runbook: `AppInfo/Signal-Gateway-Phase-0-Verification-Runbook.md`.
- Agent handoff notes for Phase 1 prerequisites.

Acceptance:
- Fresh environment can run through smoke steps and reach "Phase 0 complete".
- Explicit evidence checklist captured (endpoint responses + connectivity pass).

## Test Cases and Scenarios
1. Config validation:
- missing required env
- invalid numeric/timeouts
- valid minimal config

2. API health:
- `/status` returns 200 when app booted
- readiness marks degraded/unready when signal-runtime probe fails
- health payload schema stability

3. Private networking:
- gateway resolves `signal-runtime.railway.internal`
- runtime check endpoint reachable from gateway service only

4. Deployment consistency:
- Railway build strategy matches repository reality (no dangling Dockerfile config)
- healthcheck path matches actual endpoint contract
- `signal-runtime` image startup args expose `GET /api/v1/check` on port `8080`

5. Logging baseline:
- request logs emitted with request ID
- startup/dependency failure logs include structured error fields

## Assumptions and Defaults
- Deployment topology: Option A split services.
- Runtime baseline: Node LTS + Fastify for Phase 0.
- Runtime service source in 0.5: prebuilt image `ghcr.io/asamk/signal-cli:latest`.
- Service name lock in 0.5: `gateway-api` and `signal-runtime`.
- Bun handling: deferred as explicit evaluation track after bootstrap stability.
- Task sizing: PR-sized vertical slices.
- Phase 0 doc filename target: `AppInfo/Signal-Gateway-Phase-0-Plan.md`.
- Phase 0 excludes tenant auth, linking, send, ingestion business logic (starts in later phases).

## Research References Used
- Railway Builds: https://docs.railway.com/guides/builds
- Railway Dockerfiles: https://docs.railway.com/guides/dockerfiles
- Railway Private Networking: https://docs.railway.com/guides/private-networking
- Railway Config as Code: https://docs.railway.com/reference/config-as-code
- Railway Monorepo Guide: https://docs.railway.com/guides/monorepo
- signal-cli JSON-RPC man page (methods/endpoints): https://github.com/AsamK/signal-cli/blob/master/man/signal-cli-jsonrpc.5.adoc
- signal-cli releases: https://github.com/AsamK/signal-cli/releases
- signal-cli binary/container distribution notes: https://github.com/AsamK/signal-cli/wiki/Binary-distributions
- Bun Runtime docs: https://bun.sh/docs/runtime
