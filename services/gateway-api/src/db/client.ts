import type { ExtractTablesWithRelations } from "drizzle-orm";
import { drizzle, type NodePgDatabase, type NodePgTransaction } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "./schema.js";

export type GatewayDb = NodePgDatabase<typeof schema>;
export type GatewayDbTransaction = NodePgTransaction<typeof schema, ExtractTablesWithRelations<typeof schema>>;
export type GatewayDbExecutor = GatewayDb | GatewayDbTransaction;

export interface DbClient {
  readonly db: GatewayDb;
  readonly pool: Pool;
  close(): Promise<void>;
}

export function createDbClient(databaseUrl: string): DbClient {
  const pool = new Pool({
    connectionString: databaseUrl
  });

  const db = drizzle(pool, { schema });

  return {
    db,
    pool,
    close: async () => {
      await pool.end();
    }
  };
}
