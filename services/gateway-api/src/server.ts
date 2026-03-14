import { createApp } from "./app.js";
import { ConfigValidationError, loadAppConfig } from "./config/app-config.js";

export async function startServer(): Promise<void> {
  const app = createApp();
  const config = loadAppConfig(process.env);

  await app.listen({ host: "0.0.0.0", port: config.port });
}

startServer().catch((error: unknown) => {
  if (error instanceof ConfigValidationError) {
    console.error(error.message);
    process.exit(1);
  }

  // Keep bootstrap failure logging explicit before Part 0.3 logging baseline.
  console.error(error);
  process.exit(1);
});
