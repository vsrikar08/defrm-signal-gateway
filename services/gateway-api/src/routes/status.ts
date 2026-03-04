import type { FastifyPluginAsync } from "fastify";

import type { HealthStatus } from "../types/health.js";

const statusRoute: FastifyPluginAsync = async (app) => {
  app.get<{ Reply: HealthStatus }>("/status", async () => {
    return {
      service: "gateway-api",
      status: "ok",
      timestamp: new Date().toISOString()
    };
  });
};

export default statusRoute;
