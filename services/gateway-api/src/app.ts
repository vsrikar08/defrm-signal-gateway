import Fastify, { type FastifyInstance } from "fastify";

import rootRoute from "./routes/root.js";
import statusRoute from "./routes/status.js";

export function createApp(): FastifyInstance {
  const app = Fastify({
    logger: true
  });

  app.register(rootRoute);
  app.register(statusRoute);

  return app;
}
