import { and, eq } from "drizzle-orm";

import type { GatewayDbExecutor } from "../client.js";
import { outboundMessages, type OutboundMessage } from "../schema.js";
import type { CreateOutboundMessageInput, OutboundMessageRepository } from "./contracts.js";

export class DrizzleOutboundMessageRepository implements OutboundMessageRepository {
  constructor(private readonly db: GatewayDbExecutor) {}

  async create(input: CreateOutboundMessageInput): Promise<OutboundMessage> {
    const rows = await this.db
      .insert(outboundMessages)
      .values({
        tenantId: input.tenantId,
        accountId: input.accountId,
        clientMessageId: input.clientMessageId,
        recipientType: input.recipientType,
        recipientE164: input.recipientE164 ?? null,
        recipientGroupId: input.recipientGroupId ?? null,
        textBody: input.textBody,
        status: input.status ?? "accepted",
        runtimeReceipt: input.runtimeReceipt ?? null,
        runtimeTimestampMs: input.runtimeTimestampMs ?? null,
        errorCode: input.errorCode ?? null,
        ...(input.updatedAt === undefined ? {} : { updatedAt: input.updatedAt })
      })
      .returning();

    return rows[0]!;
  }

  async findByTenantAndClientMessageId(tenantId: string, clientMessageId: string): Promise<OutboundMessage | null> {
    const rows = await this.db
      .select()
      .from(outboundMessages)
      .where(and(eq(outboundMessages.tenantId, tenantId), eq(outboundMessages.clientMessageId, clientMessageId)))
      .limit(1);

    return rows[0] ?? null;
  }
}
