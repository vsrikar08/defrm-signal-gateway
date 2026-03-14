export interface RootStatus {
  service: "gateway-api";
  message: string;
}

export interface HealthLiveness {
  status: "alive";
}

export interface HealthReadinessCheck {
  name: string;
  status: "up" | "degraded" | "down" | "unknown";
  critical: boolean;
  latencyMs: number;
  message?: string;
}

export interface HealthReadiness {
  status: "ready" | "degraded" | "unready";
  checks: HealthReadinessCheck[];
}

export interface StatusResponse {
  service: "gateway-api";
  timestamp: string;
  liveness: HealthLiveness;
  readiness: HealthReadiness;
}
