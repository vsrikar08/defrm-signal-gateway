import { and, eq } from "drizzle-orm";

import type { GatewayDb } from "../client.js";
import { apiKeys, type ApiKey } from "../schema.js";
import type { ApiKeyRepository, CreateApiKeyInput } from "./contracts.js";

export class DrizzleApiKeyRepository implements ApiKeyRepository {
  constructor(private readonly db: GatewayDb) {}

  async create(input: CreateApiKeyInput): Promise<ApiKey> {
    const rows = await this.db
      .insert(apiKeys)
      .values({
        tenantId: input.tenantId,
        keyPrefix: input.keyPrefix,
        keyHash: input.keyHash,
        status: input.status ?? "active"
      })
      .returning();

    return rows[0]!;
  }

  async findByPrefix(keyPrefix: string): Promise<ApiKey | null> {
    const rows = await this.db.select().from(apiKeys).where(eq(apiKeys.keyPrefix, keyPrefix)).limit(1);
    return rows[0] ?? null;
  }

  async findByTenantAndPrefix(tenantId: string, keyPrefix: string): Promise<ApiKey | null> {
    const rows = await this.db
      .select()
      .from(apiKeys)
      .where(and(eq(apiKeys.tenantId, tenantId), eq(apiKeys.keyPrefix, keyPrefix)))
      .limit(1);

    return rows[0] ?? null;
  }

  async touchLastUsedAt(apiKeyId: string, usedAt: Date): Promise<void> {
    await this.db
      .update(apiKeys)
      .set({
        lastUsedAt: usedAt,
        updatedAt: usedAt
      })
      .where(eq(apiKeys.id, apiKeyId));
  }
}
