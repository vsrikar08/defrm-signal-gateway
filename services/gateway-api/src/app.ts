import Fastify, { type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";

import { ApiError } from "./http/api-error.js";
import type { ApiKeyAuthenticator } from "./http/auth/api-key-authenticator.js";
import { AuthError, TenantScopeViolationError } from "./http/auth/errors.js";
import { buildLoggerOptions } from "./lib/logger.js";
import { createProcessReadinessCheck, type ReadinessCheck } from "./lib/readiness.js";
import rootRoute from "./routes/root.js";
import statusRoute from "./routes/status.js";
import v1Route, { type RegisterV1Routes } from "./routes/v1.js";

type NodeEnv = "development" | "test" | "production";

interface CreateAppOptions {
  serviceName?: "gateway-api";
  nodeEnv?: NodeEnv;
  loggerStream?: { write(message: string): void };
  readinessChecks?: readonly ReadinessCheck[];
  apiKeyAuthenticator?: ApiKeyAuthenticator;
  registerV1Routes?: RegisterV1Routes;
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

  app.decorateRequest("authContext", null);

  app.addHook("onRequest", (request, reply, done) => {
    reply.header("x-request-id", request.id);
    done();
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiError) {
      reply.code(error.statusCode).send({
        error: {
          code: error.code,
          message: error.message,
          requestId: request.id,
          ...(error.details === undefined ? {} : { details: error.details })
        }
      });
      return;
    }

    if (error instanceof AuthError) {
      reply.code(401).send({
        error: {
          code: error.code,
          message: error.message,
          requestId: request.id
        }
      });
      return;
    }

    if (error instanceof TenantScopeViolationError) {
      reply.code(403).send({
        error: {
          code: error.code,
          message: error.message,
          requestId: request.id
        }
      });
      return;
    }

    reply.send(error);
  });

  app.register(rootRoute);
  app.register(statusRoute, { readinessChecks });
  app.register(v1Route, {
    prefix: "/v1",
    ...(options.apiKeyAuthenticator === undefined
      ? {}
      : {
          authenticator: options.apiKeyAuthenticator
        }),
    ...(options.registerV1Routes === undefined
      ? {}
      : {
          registerRoutes: options.registerV1Routes
        })
  });

  return app;
}
