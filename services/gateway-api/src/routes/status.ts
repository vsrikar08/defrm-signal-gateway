import type { FastifyPluginAsync } from "fastify";

import { evaluateReadiness, type ReadinessCheck } from "../lib/readiness.js";
import type { StatusResponse } from "../types/health.js";

interface StatusRouteOptions {
  readinessChecks: readonly ReadinessCheck[];
}

const statusRoute: FastifyPluginAsync<StatusRouteOptions> = async (app, options) => {
  app.get<{ Reply: StatusResponse }>("/status", async (_request, reply) => {
    const readiness = await evaluateReadiness(options.readinessChecks);
    const payload: StatusResponse = {
      service: "gateway-api",
      timestamp: new Date().toISOString(),
      liveness: {
        status: "alive"
      },
      readiness
    };

    if (readiness.status === "unready") {
      reply.code(503);
    }

    return payload;
  });
};

export default statusRoute;
