import { and, asc, eq, or, sql } from "drizzle-orm";

import type { GatewayDbExecutor } from "../client.js";
import { accounts, type Account } from "../schema.js";
import type { AccountRepository, CreateAccountInput, UpsertLinkedAccountInput } from "./contracts.js";

export class DrizzleAccountRepository implements AccountRepository {
  constructor(private readonly db: GatewayDbExecutor) {}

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

  async upsertLinkedAccount(input: UpsertLinkedAccountInput): Promise<Account> {
    const rows = await this.db
      .insert(accounts)
      .values({
        tenantId: input.tenantId,
        e164: input.e164,
        externalAccountRef: input.externalAccountRef ?? null,
        linkSessionId: input.linkSessionId,
        healthState: input.healthState ?? "connected",
        updatedAt: input.touchedAt
      })
      .onConflictDoUpdate({
        target: [accounts.tenantId, accounts.e164],
        set: {
          externalAccountRef: input.externalAccountRef ?? null,
          linkSessionId: input.linkSessionId,
          healthState: input.healthState ?? "connected",
          lastHealthError: null,
          updatedAt: input.touchedAt
        }
      })
      .returning();

    return rows[0]!;
  }

  async findByTenantAndId(tenantId: string, accountId: string): Promise<Account | null> {
    const rows = await this.db
      .select()
      .from(accounts)
      .where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, accountId)))
      .limit(1);

    return rows[0] ?? null;
  }

  async findByTenantAndE164(tenantId: string, e164: string): Promise<Account | null> {
    const rows = await this.db
      .select()
      .from(accounts)
      .where(and(eq(accounts.tenantId, tenantId), eq(accounts.e164, e164)))
      .limit(1);

    return rows[0] ?? null;
  }

  async findByTenantAndLinkSessionId(tenantId: string, linkSessionId: string): Promise<Account | null> {
    const rows = await this.db
      .select()
      .from(accounts)
      .where(and(eq(accounts.tenantId, tenantId), eq(accounts.linkSessionId, linkSessionId)))
      .limit(1);

    return rows[0] ?? null;
  }

  async findUniqueByRuntimeAccountHandle(handle: string): Promise<Account | null> {
    const normalizedHandle = handle.trim();
    if (normalizedHandle.length === 0) {
      return null;
    }

    const rows = await this.db
      .select()
      .from(accounts)
      .where(or(eq(accounts.externalAccountRef, normalizedHandle), eq(accounts.e164, normalizedHandle)))
      .orderBy(sql`case when ${accounts.externalAccountRef} = ${normalizedHandle} then 0 else 1 end`, asc(accounts.createdAt))
      .limit(2);

    if (rows.length === 0) {
      return null;
    }

    if (rows.length > 1) {
      throw new Error(`Multiple accounts matched runtime account handle ${normalizedHandle}`);
    }

    return rows[0]!;
  }

  async listDuplicateRuntimeAccountHandles(): Promise<string[]> {
    const externalHandleRows = await this.db
      .select({
        handle: accounts.externalAccountRef
      })
      .from(accounts)
      .where(sql`${accounts.externalAccountRef} is not null`)
      .groupBy(accounts.externalAccountRef)
      .having(({ handle }) => sql`count(*) > 1`);

    const e164Rows = await this.db
      .select({
        handle: accounts.e164
      })
      .from(accounts)
      .groupBy(accounts.e164)
      .having(() => sql`count(*) > 1`);

    const duplicates = new Set<string>();
    for (const row of externalHandleRows) {
      if (row.handle !== null) {
        duplicates.add(row.handle);
      }
    }
    for (const row of e164Rows) {
      duplicates.add(row.handle);
    }

    return [...duplicates].sort();
  }

  async listByTenant(tenantId: string): Promise<Account[]> {
    return this.db.select().from(accounts).where(eq(accounts.tenantId, tenantId)).orderBy(asc(accounts.createdAt));
  }

  async updateHealthSnapshot(input: {
    accountId: string;
    healthState: "connected" | "degraded" | "relink_required";
    checkedAt: Date;
    errorMessage?: string | null;
  }): Promise<Account | null> {
    const rows = await this.db
      .update(accounts)
      .set({
        healthState: input.healthState,
        lastHealthCheckedAt: input.checkedAt,
        lastHealthError: input.errorMessage ?? null,
        updatedAt: input.checkedAt
      })
      .where(eq(accounts.id, input.accountId))
      .returning();

    return rows[0] ?? null;
  }
}
