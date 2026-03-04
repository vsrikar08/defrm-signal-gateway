import type { FastifyInstance, FastifyPluginAsync } from "fastify";

import type { ApiKeyAuthenticator } from "../http/auth/api-key-authenticator.js";

export type RegisterV1Routes = (app: FastifyInstance) => Promise<void> | void;

interface V1RoutesOptions {
  authenticator?: ApiKeyAuthenticator;
  registerRoutes?: RegisterV1Routes;
}

const v1Route: FastifyPluginAsync<V1RoutesOptions> = async (app, options) => {
  if (options.registerRoutes !== undefined && options.authenticator === undefined) {
    throw new Error("v1 routes require an API key authenticator");
  }

  if (options.authenticator !== undefined) {
    const authenticator = options.authenticator;

    app.addHook("onRequest", async (request) => {
      const authContext = await authenticator.authenticate(request.headers.authorization, {
        onLastUsedAtUpdateError: (error) => {
          request.log.warn({ err: error }, "failed to update api key usage timestamp");
        }
      });

      request.authContext = authContext;
    });
  }

  if (options.registerRoutes !== undefined) {
    await options.registerRoutes(app);
  }
};

export default v1Route;
