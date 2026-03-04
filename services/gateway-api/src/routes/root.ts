import type { FastifyPluginAsync } from "fastify";

import type { RootStatus } from "../types/health.js";

const rootRoute: FastifyPluginAsync = async (app) => {
  app.get<{ Reply: RootStatus }>("/", async () => {
    return {
      service: "gateway-api",
      message: "Signal Gateway API bootstrap running"
    };
  });
};

export default rootRoute;
