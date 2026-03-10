import { pathToFileURL } from "node:url";

import { loadAppConfig } from "../config/app-config.js";
import { createDbClient } from "../db/client.js";
import { formatScriptError } from "./script-utils.js";

export function buildPhase2RollbackStatements(): string[] {
  return [
    'DROP TABLE IF EXISTS "outbound_messages" CASCADE',
    'DROP TABLE IF EXISTS "incoming_events" CASCADE',
    'DROP SEQUENCE IF EXISTS "incoming_events_cursor_seq" CASCADE',
    `DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'drizzle'
      AND table_name = '__drizzle_migrations'
  ) THEN
    DELETE FROM "drizzle"."__drizzle_migrations"
    WHERE id IN (
      SELECT id
      FROM "drizzle"."__drizzle_migrations"
      ORDER BY created_at DESC
      LIMIT 1
    );
  END IF;
END $$;`
  ];
}

async function run(): Promise<void> {
  const config = loadAppConfig(process.env);
  const dbClient = createDbClient(config.databaseUrl);

  try {
    await dbClient.pool.query("select 1");

    for (const statement of buildPhase2RollbackStatements()) {
      await dbClient.pool.query(statement);
    }

    process.stdout.write("Phase 2 rollback complete.\n");
  } finally {
    await dbClient.close();
  }
}

if (isDirectExecution()) {
  run().catch((error: unknown) => {
    process.stderr.write(`Phase 2 rollback failed: ${formatScriptError(error)}\n`);
    process.exit(1);
  });
}

function isDirectExecution(): boolean {
  const entrypoint = process.argv[1];
  if (entrypoint === undefined) {
    return false;
  }

  return import.meta.url === pathToFileURL(entrypoint).href;
}
