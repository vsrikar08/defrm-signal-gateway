import { asc, and, eq } from "drizzle-orm";

import type { GatewayDb } from "../client.js";
import { accounts, type Account } from "../schema.js";
import type { AccountRepository, CreateAccountInput } from "./contracts.js";

export class DrizzleAccountRepository implements AccountRepository {
  constructor(private readonly db: GatewayDb) {}

  async create(input: CreateAccountInput): Promise<Account> {
    const rows = await this.db
      .insert(accounts)
      .values({
        tenantId: input.tenantId,
        e164: input.e164,
        externalAccountRef: input.externalAccountRef ?? null,
        linkSessionId: input.linkSessionId ?? null,
        healthState: input.healthState ?? "degraded"
      })
      .returning();

    return rows[0]!;
  }

  async findByTenantAndE164(tenantId: string, e164: string): Promise<Account | null> {
    const rows = await this.db
      .select()
      .from(accounts)
      .where(and(eq(accounts.tenantId, tenantId), eq(accounts.e164, e164)))
      .limit(1);

    return rows[0] ?? null;
  }

  async listByTenant(tenantId: string): Promise<Account[]> {
    return this.db.select().from(accounts).where(eq(accounts.tenantId, tenantId)).orderBy(asc(accounts.createdAt));
  }
}
