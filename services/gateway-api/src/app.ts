import Fastify, { type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";

import { buildLoggerOptions } from "./lib/logger.js";
import { createProcessReadinessCheck, type ReadinessCheck } from "./lib/readiness.js";
import rootRoute from "./routes/root.js";
import statusRoute from "./routes/status.js";

type NodeEnv = "development" | "test" | "production";

interface CreateAppOptions {
  serviceName?: "gateway-api";
  nodeEnv?: NodeEnv;
  loggerStream?: { write(message: string): void };
  readinessChecks?: readonly ReadinessCheck[];
}

export function createApp(options: CreateAppOptions = {}): FastifyInstance {
  const serviceName = options.serviceName ?? "gateway-api";
  const nodeEnv = options.nodeEnv ?? "development";
  const readinessChecks = options.readinessChecks ?? [createProcessReadinessCheck()];

  const app = Fastify({
    logger: buildLoggerOptions({
      serviceName,
      nodeEnv,
      ...(options.loggerStream === undefined ? {} : { stream: options.loggerStream })
    }),
    requestIdHeader: "x-request-id",
    genReqId: () => randomUUID()
  });

  app.addHook("onRequest", (request, reply, done) => {
    reply.header("x-request-id", request.id);
    done();
  });

  app.register(rootRoute);
  app.register(statusRoute, { readinessChecks });

  return app;
}
