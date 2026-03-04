export interface RootStatus {
  service: "gateway-api";
  message: string;
}

export interface HealthStatus {
  service: "gateway-api";
  status: "ok";
  timestamp: string;
}
