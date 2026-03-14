export type DependencyCheckStatus = "up" | "degraded" | "down" | "unknown";
export type ReadinessStatus = "ready" | "degraded" | "unready";

interface RawReadinessCheckResult {
  status: DependencyCheckStatus;
  message?: string;
}

export interface ReadinessCheckResult {
  name: string;
  status: DependencyCheckStatus;
  critical: boolean;
  latencyMs: number;
  message?: string;
}

export interface ReadinessCheck {
  name: string;
  critical: boolean;
  run: () => RawReadinessCheckResult | Promise<RawReadinessCheckResult>;
}

export interface ReadinessEvaluation {
  status: ReadinessStatus;
  checks: ReadinessCheckResult[];
}

export function createProcessReadinessCheck(): ReadinessCheck {
  return {
    name: "process",
    critical: true,
    run: () => ({
      status: "up"
    })
  };
}

export async function evaluateReadiness(checks: readonly ReadinessCheck[]): Promise<ReadinessEvaluation> {
  const evaluatedChecks = await Promise.all(checks.map((check) => runCheck(check)));

  const hasCriticalDown = evaluatedChecks.some((check) => check.critical && check.status === "down");
  if (hasCriticalDown) {
    return {
      status: "unready",
      checks: evaluatedChecks
    };
  }

  const hasAnyDegradation = evaluatedChecks.some((check) => check.status !== "up");
  if (hasAnyDegradation) {
    return {
      status: "degraded",
      checks: evaluatedChecks
    };
  }

  return {
    status: "ready",
    checks: evaluatedChecks
  };
}

async function runCheck(check: ReadinessCheck): Promise<ReadinessCheckResult> {
  const startedAt = Date.now();

  try {
    const result = await check.run();
    return {
      name: check.name,
      status: result.status,
      critical: check.critical,
      latencyMs: Date.now() - startedAt,
      ...(result.message === undefined ? {} : { message: result.message })
    };
  } catch (error) {
    return {
      name: check.name,
      status: "down",
      critical: check.critical,
      latencyMs: Date.now() - startedAt,
      message: error instanceof Error ? error.message : "Readiness check failed"
    };
  }
}
