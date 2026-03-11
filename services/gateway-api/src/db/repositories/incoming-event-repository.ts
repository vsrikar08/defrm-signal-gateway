import { and, asc, eq, gt } from "drizzle-orm";

import type { GatewayDb } from "../client.js";
import { incomingEvents, type IncomingEvent } from "../schema.js";
import type { CreateIncomingEventInput, IncomingEventRepository, ListIncomingEventsByCursorInput } from "./contracts.js";

export class DrizzleIncomingEventRepository implements IncomingEventRepository {
  constructor(private readonly db: GatewayDb) {}

  async create(input: CreateIncomingEventInput): Promise<IncomingEvent> {
    const rows = await this.db
      .insert(incomingEvents)
      .values({
        eventId: input.eventId,
        tenantId: input.tenantId,
        accountId: input.accountId,
        eventType: input.eventType,
        receivedAt: input.receivedAt,
        payloadJson: input.payloadJson,
        ...(input.updatedAt === undefined ? {} : { updatedAt: input.updatedAt })
      })
      .returning();

    return rows[0]!;
  }

  async insertIfAbsent(input: CreateIncomingEventInput): Promise<IncomingEvent | null> {
    const rows = await this.db
      .insert(incomingEvents)
      .values({
        eventId: input.eventId,
        tenantId: input.tenantId,
        accountId: input.accountId,
        eventType: input.eventType,
        receivedAt: input.receivedAt,
        payloadJson: input.payloadJson,
        ...(input.updatedAt === undefined ? {} : { updatedAt: input.updatedAt })
      })
      .onConflictDoNothing({
        target: [incomingEvents.tenantId, incomingEvents.eventId]
      })
      .returning();

    return rows[0] ?? null;
  }

  async findByTenantAndEventId(tenantId: string, eventId: string): Promise<IncomingEvent | null> {
    const rows = await this.db
      .select()
      .from(incomingEvents)
      .where(and(eq(incomingEvents.tenantId, tenantId), eq(incomingEvents.eventId, eventId)))
      .limit(1);

    return rows[0] ?? null;
  }

  async listByCursor(input: ListIncomingEventsByCursorInput): Promise<IncomingEvent[]> {
    const filters = [
      eq(incomingEvents.tenantId, input.tenantId),
      ...(input.afterCursorSeq === undefined || input.afterCursorSeq === null
        ? []
        : [gt(incomingEvents.cursorSeq, input.afterCursorSeq)]),
      ...(input.accountId === undefined ? [] : [eq(incomingEvents.accountId, input.accountId)])
    ];

    return this.db
      .select()
      .from(incomingEvents)
      .where(and(...filters))
      .orderBy(asc(incomingEvents.cursorSeq))
      .limit(input.limit);
  }
}
