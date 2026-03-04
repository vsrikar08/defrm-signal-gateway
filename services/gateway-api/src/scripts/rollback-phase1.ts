import { loadAppConfig } from "../config/app-config.js";
import { createDbClient } from "../db/client.js";

const DROP_STATEMENTS = [
  'DROP SCHEMA IF EXISTS "drizzle" CASCADE',
  'DROP TABLE IF EXISTS "accounts" CASCADE',
  'DROP TABLE IF EXISTS "api_keys" CASCADE',
  'DROP TABLE IF EXISTS "link_sessions" CASCADE',
  'DROP TABLE IF EXISTS "tenants" CASCADE',
  'DROP TABLE IF EXISTS "__drizzle_migrations" CASCADE'
];

async function run(): Promise<void> {
  const config = loadAppConfig(process.env);
  const dbClient = createDbClient(config.databaseUrl);

  try {
    for (const statement of DROP_STATEMENTS) {
      await dbClient.pool.query(statement);
    }

    process.stdout.write("Phase 1 rollback complete.\n");
  } finally {
    await dbClient.close();
  }
}

run().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Phase 1 rollback failed: ${message}\n`);
  process.exit(1);
});
