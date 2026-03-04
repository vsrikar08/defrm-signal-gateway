import { and, desc, eq, gt } from "drizzle-orm";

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

  async findActivePendingByTenant(tenantId: string, now: Date): Promise<LinkSession | null> {
    const rows = await this.db
      .select()
      .from(linkSessions)
      .where(
        and(eq(linkSessions.tenantId, tenantId), eq(linkSessions.status, "pending"), gt(linkSessions.expiresAt, now))
      )
      .orderBy(desc(linkSessions.createdAt))
      .limit(1);

    return rows[0] ?? null;
  }

  async supersedePendingByTenant(tenantId: string, supersededAt: Date): Promise<number> {
    const rows = await this.db
      .update(linkSessions)
      .set({
        status: "superseded",
        updatedAt: supersededAt
      })
      .where(
        and(
          eq(linkSessions.tenantId, tenantId),
          eq(linkSessions.status, "pending"),
          gt(linkSessions.expiresAt, supersededAt)
        )
      )
      .returning({ id: linkSessions.id });

    return rows.length;
  }

  async markExpired(id: string, expiredAt: Date): Promise<LinkSession | null> {
    const rows = await this.db
      .update(linkSessions)
      .set({
        status: "expired",
        updatedAt: expiredAt
      })
      .where(eq(linkSessions.id, id))
      .returning();

    return rows[0] ?? null;
  }

  async markCompleted(id: string, completedAt: Date): Promise<LinkSession | null> {
    const rows = await this.db
      .update(linkSessions)
      .set({
        status: "completed",
        completedAt,
        updatedAt: completedAt
      })
      .where(eq(linkSessions.id, id))
      .returning();

    return rows[0] ?? null;
  }
}
