import "fastify";

import type { AuthContext } from "../http/auth/types.js";

declare module "fastify" {
  interface FastifyRequest {
    authContext: AuthContext | null;
  }
}
