import { createApp } from "./app.js";
import { ConfigValidationError, loadAppConfig } from "./config/app-config.js";
import { logBootstrapFailure } from "./lib/logger.js";

export async function startServer(): Promise<void> {
  const config = loadAppConfig(process.env);
  const app = createApp({
    serviceName: config.serviceName,
    nodeEnv: config.nodeEnv
  });

  await app.listen({ host: "0.0.0.0", port: config.port });
  app.log.info({ port: config.port }, "gateway-api listening");
}

startServer().catch((error: unknown) => {
  if (error instanceof ConfigValidationError) {
    logBootstrapFailure(error, {
      serviceName: "gateway-api",
      event: "startup.config_invalid"
    });
    process.exit(1);
  }

  logBootstrapFailure(error, {
    serviceName: "gateway-api",
    event: "startup.failed"
  });
  process.exit(1);
});
