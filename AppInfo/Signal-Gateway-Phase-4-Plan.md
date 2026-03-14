# Phase 4 Plan: Launch + Operations (Agent-Executable)

## Summary
Phase 4 operationalizes the gateway for production with:
1. Big-bang tenant launch with hard safety gates and immediate rollback controls.
2. Production runbooks for relink, recovery, and incident response.
3. Railway-native operations (alerts, deploy/rollback, env/version management).
4. `signal-cli` upgrade workflow using canary-then-staged procedure.
5. Production-readiness verification and handoff artifacts.

This is split into coding-agent-sized parts so work can be parallelized and merged in sequence.

## Locked Decisions (From This Session)
1. Rollout strategy: Big-bang launch.
2. SLO profile: Conservative.
3. Upgrade policy: Canary then staged.
4. Incident stack: Railway-only alerts (no PagerDuty/Slack integration in scope).

## Scope
1. Launch gating and go-live controls.
2. Incident and recovery runbooks.
3. Railway alerting and deployment procedures.
4. `signal-cli` lifecycle/upgrade SOP.
5. Readiness evidence package and post-launch operating cadence.

## Out of Scope
1. New end-user product features (media, new messaging surfaces).
2. Multi-region failover/active-active.
3. External incident tooling integrations (PagerDuty/Slack automation).
4. Per-tenant custom SLO/retention policies.

## Public APIs / Interfaces / Types Additions
1. No tenant-facing API contract changes required for Phase 4 baseline.
2. Add internal operational config interface:
- `LaunchControlConfig`:
  - `launchFreeze` (boolean kill switch)
  - `sendGlobalRateLimitPerMin` (int)
  - `ingestPause` (boolean)
  - `readOnlyMode` (boolean for control-plane writes)
3. Add runbook state type:
- `IncidentSeverity = "sev1" | "sev2" | "sev3"`
- `ServiceMode = "normal" | "degraded" | "frozen" | "recovery"`

## Multi-Part Breakdown (Coding-Agent Ready)

## Part 4.1: Launch Gates + Preflight Verifier
1. Implement a preflight verification job/command that validates:
- DB connectivity and migration version,
- signal-runtime health for all linked accounts,
- ingest worker connected/recovering,
- retention job success in last 24h,
- alert channels configured in Railway.
2. Produce machine-readable output (`json`) + human summary.
3. Acceptance:
- command exits non-zero on any blocking gate,
- output identifies exact failed gate and remediation pointer,
- repeatable in staging and production.

## Part 4.2: Big-Bang Launch Controls + Fast Rollback
1. Add global runtime control flags (`launchFreeze`, `ingestPause`, `readOnlyMode`) via typed config/env contract.
2. Implement deploy rollback SOP automation script/checklist:
- redeploy previous known-good release,
- reapply safe env snapshot,
- verify `/status` + key smoke endpoints.
3. Acceptance:
- toggling `launchFreeze` blocks new sends without breaking reads,
- rollback procedure can be executed end-to-end in <15 minutes,
- post-rollback smoke checks pass consistently.

## Part 4.3: Incident Response Runbooks (Railway-Centric)
1. Write actionable runbooks for:
- runtime unavailable,
- widespread relink required,
- ingest lag growth,
- elevated send failures,
- DB degradation.
2. Include severity classification, triage order, and stop-the-bleed actions.
3. Embed exact Railway actions (logs, redeploy, rollback, env check, health verification).
4. Acceptance:
- each runbook has: trigger, diagnosis steps, mitigations, exit criteria, escalation threshold,
- tabletop drill can be executed without tribal knowledge,
- all runbook commands validated in staging.

## Part 4.4: Conservative SLOs + Railway Alert Policy
1. Define and codify SLOs:
- API availability: 99.5% (30-day window),
- p95 send latency: <= 2.5s,
- ingest lag: <= 60s steady-state.
2. Configure Railway-native alerts for:
- service down/unhealthy,
- error-rate spike proxy,
- deploy failure,
- runtime restart loops.
3. Add SLO report template (daily + weekly ops review).
4. Acceptance:
- alerts fire during controlled fault injection,
- SLO report can be generated from current telemetry/log sources,
- documented on-call response thresholds map to runbook severities.

## Part 4.5: `signal-cli` Upgrade SOP (Canary Then Staged)
1. Create version manifest and compatibility checklist (Signal version + Java runtime requirement + image tag).
2. Define staged flow:
- validate in staging,
- canary with low-risk production account(s),
- hold/observe window,
- full production rollout.
3. Add rollback criteria and downgrade path.
4. Include explicit check for the `signal-cli` `v0.14.0` Java 25 requirement before upgrade execution.
5. Acceptance:
- upgrade dry-run checklist passes before any production change,
- canary success criteria measurable and documented,
- rollback can restore previous working version/config quickly.

## Part 4.6: Production Readiness Package + Handoff
1. Produce final launch packet:
- preflight pass evidence,
- runbook links,
- alert config snapshot,
- rollback rehearsal evidence,
- upgrade SOP version.
2. Define post-launch cadence:
- daily health review (first 14 days),
- weekly SLO review,
- monthly upgrade review.
3. Acceptance:
- package is sufficient for a new operator to execute launch and first-response actions,
- Phase 4 exit checklist fully green.

## Test Cases and Scenarios

### Operational Drills
1. Simulate runtime outage and execute incident runbook.
2. Simulate ingest lag spike and confirm detection + mitigation.
3. Trigger deploy regression and execute rollback procedure.

### Reliability / Guardrail Validation
1. Verify `launchFreeze` blocks sends and preserves read APIs.
2. Verify `ingestPause` halts ingestion safely and resumes without corruption.
3. Validate recovery from restart loops with bounded downtime.

### Upgrade Validation
1. Staging upgrade with compatibility checks.
2. Canary upgrade with observation window and success thresholds.
3. Forced rollback drill to previous signal-cli/runtime version.

### Readiness Acceptance
1. All preflight gates pass.
2. All critical alerts generate expected notifications.
3. All runbooks executed once in staging without undocumented steps.

## Phase 4 Exit Criteria
1. Big-bang production launch controls are implemented and verified.
2. Railway-native incident detection + response runbooks are operational.
3. Conservative SLOs are defined, measured, and monitored.
4. `signal-cli` can be upgraded through canary/staged SOP with rollback.
5. Readiness packet is complete and approved for production operations.

## Assumptions and Defaults
1. No new external API endpoints are required for Phase 4 baseline.
2. Existing Phase 3 observability is available and functioning.
3. Railway remains the primary deployment and alerting platform.
4. Incident handling remains platform-native (no external paging integration).
5. Target artifact path for implementation: `AppInfo/Signal-Gateway-Phase-4-Plan.md`.

## Internet Research References
1. Railway deployment model and rollbacks: https://docs.railway.com/guides/deployments
2. Railway private networking: https://docs.railway.com/guides/private-networking
3. Railway config-as-code: https://docs.railway.com/reference/config-as-code
4. `signal-cli` upstream repo and daemon docs: https://github.com/AsamK/signal-cli
5. `signal-cli` latest release notes (`v0.14.0`, Java 25 requirement): https://github.com/AsamK/signal-cli/releases
6. OpenTelemetry operations guidance: https://opentelemetry.io/docs/
7. SRE burn-rate alerting reference: https://sre.google/workbook/alerting-on-slos/
