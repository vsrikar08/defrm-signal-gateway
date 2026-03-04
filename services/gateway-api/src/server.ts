import { createApp } from "./app.js";

const DEFAULT_PORT = 3000;

function parsePort(rawPort: string | undefined): number {
  if (rawPort === undefined || rawPort.trim() === "") {
    return DEFAULT_PORT;
  }

  const parsed = Number.parseInt(rawPort, 10);
  if (Number.isNaN(parsed) || parsed <= 0) {
    throw new Error(`Invalid PORT value "${rawPort}"`);
  }

  return parsed;
}

export async function startServer(): Promise<void> {
  const app = createApp();
  const port = parsePort(process.env.PORT);

  await app.listen({ host: "0.0.0.0", port });
}

startServer().catch((error: unknown) => {
  // Keep bootstrap failure logging explicit before Part 0.3 logging baseline.
  console.error(error);
  process.exit(1);
});
