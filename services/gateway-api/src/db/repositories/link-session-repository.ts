import { eq } from "drizzle-orm";

import type { GatewayDb } from "../client.js";
import { linkSessions, type LinkSession } from "../schema.js";
import type { CreateLinkSessionInput, LinkSessionRepository } from "./contracts.js";

export class DrizzleLinkSessionRepository implements LinkSessionRepository {
  constructor(private readonly db: GatewayDb) {}

  async create(input: CreateLinkSessionInput): Promise<LinkSession> {
    const rows = await this.db
      .insert(linkSessions)
      .values({
        tenantId: input.tenantId,
        status: input.status,
        deviceName: input.deviceName,
        deviceLinkUri: input.deviceLinkUri,
        expiresAt: input.expiresAt,
        completedAt: input.completedAt ?? null,
        failureReason: input.failureReason ?? null
      })
      .returning();

    return rows[0]!;
  }

  async findById(id: string): Promise<LinkSession | null> {
    const rows = await this.db.select().from(linkSessions).where(eq(linkSessions.id, id)).limit(1);
    return rows[0] ?? null;
  }
}
