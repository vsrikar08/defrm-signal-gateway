import { eq } from "drizzle-orm";

import type { GatewayDb } from "../client.js";
import { tenants, type Tenant } from "../schema.js";
import type { CreateTenantInput, TenantRepository } from "./contracts.js";

export class DrizzleTenantRepository implements TenantRepository {
  constructor(private readonly db: GatewayDb) {}

  async create(input: CreateTenantInput): Promise<Tenant> {
    const rows = await this.db.insert(tenants).values({ name: input.name }).returning();
    return rows[0]!;
  }

  async findById(id: string): Promise<Tenant | null> {
    const rows = await this.db.select().from(tenants).where(eq(tenants.id, id)).limit(1);
    return rows[0] ?? null;
  }
}
