import { sql } from "drizzle-orm";
import { bigint, check, index, jsonb, pgSequence, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";

export const tenants = pgTable("tenants", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull()
});

export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    keyPrefix: text("key_prefix").notNull(),
    keyHash: text("key_hash").notNull(),
    status: text("status").notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull()
  },
  (table) => [
    unique("api_keys_key_prefix_unique").on(table.keyPrefix),
    unique("api_keys_tenant_id_key_prefix_unique").on(table.tenantId, table.keyPrefix),
    check("api_keys_status_check", sql`${table.status} in ('active', 'revoked')`)
  ]
);

export const linkSessions = pgTable(
  "link_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    status: text("status").notNull(),
    deviceName: text("device_name").notNull(),
    deviceLinkUri: text("device_link_uri").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    failureReason: text("failure_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull()
  },
  (table) => [
    index("link_sessions_tenant_status_expires_at_idx").on(table.tenantId, table.status, table.expiresAt),
    check(
      "link_sessions_status_check",
      sql`${table.status} in ('pending', 'completed', 'expired', 'failed', 'superseded')`
    )
  ]
);

export const accounts = pgTable(
  "accounts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    e164: text("e164").notNull(),
    externalAccountRef: text("external_account_ref"),
    linkSessionId: uuid("link_session_id").references(() => linkSessions.id),
    healthState: text("health_state").notNull().default("degraded"),
    lastHealthCheckedAt: timestamp("last_health_checked_at", { withTimezone: true }),
    lastHealthError: text("last_health_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull()
  },
  (table) => [
    unique("accounts_tenant_id_e164_unique").on(table.tenantId, table.e164),
    check("accounts_health_state_check", sql`${table.healthState} in ('connected', 'degraded', 'relink_required')`)
  ]
);

export const incomingEventsCursorSeq = pgSequence("incoming_events_cursor_seq");

export const outboundMessages = pgTable(
  "outbound_messages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id),
    clientMessageId: text("client_message_id").notNull(),
    recipientType: text("recipient_type").notNull(),
    recipientE164: text("recipient_e164"),
    recipientGroupId: text("recipient_group_id"),
    textBody: text("text_body").notNull(),
    status: text("status").notNull().default("accepted"),
    runtimeReceipt: text("runtime_receipt"),
    runtimeTimestampMs: bigint("runtime_timestamp_ms", { mode: "number" }),
    errorCode: text("error_code"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull()
  },
  (table) => [
    unique("outbound_messages_tenant_id_client_message_id_unique").on(table.tenantId, table.clientMessageId),
    index("outbound_messages_tenant_account_created_at_idx").on(table.tenantId, table.accountId, table.createdAt),
    check("outbound_messages_recipient_type_check", sql`${table.recipientType} in ('e164', 'group')`),
    check("outbound_messages_status_check", sql`${table.status} in ('accepted', 'runtime_failed')`),
    check(
      "outbound_messages_recipient_consistency_check",
      sql`(
        (${table.recipientType} = 'e164' and ${table.recipientE164} is not null and ${table.recipientGroupId} is null)
        or
        (${table.recipientType} = 'group' and ${table.recipientGroupId} is not null and ${table.recipientE164} is null)
      )`
    )
  ]
);

export const incomingEvents = pgTable(
  "incoming_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    eventId: text("event_id").notNull(),
    cursorSeq: bigint("cursor_seq", { mode: "bigint" })
      .default(sql`nextval('incoming_events_cursor_seq')`)
      .notNull(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id),
    eventType: text("event_type").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
    payloadJson: jsonb("payload_json").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull()
  },
  (table) => [
    unique("incoming_events_cursor_seq_unique").on(table.cursorSeq),
    unique("incoming_events_tenant_id_event_id_unique").on(table.tenantId, table.eventId),
    index("incoming_events_tenant_cursor_seq_idx").on(table.tenantId, table.cursorSeq),
    index("incoming_events_tenant_account_cursor_seq_idx").on(table.tenantId, table.accountId, table.cursorSeq)
  ]
);

export type Tenant = typeof tenants.$inferSelect;
export type NewTenant = typeof tenants.$inferInsert;

export type ApiKey = typeof apiKeys.$inferSelect;
export type NewApiKey = typeof apiKeys.$inferInsert;

export type LinkSession = typeof linkSessions.$inferSelect;
export type NewLinkSession = typeof linkSessions.$inferInsert;

export type Account = typeof accounts.$inferSelect;
export type NewAccount = typeof accounts.$inferInsert;

export type OutboundMessage = typeof outboundMessages.$inferSelect;
export type NewOutboundMessage = typeof outboundMessages.$inferInsert;

export type IncomingEvent = typeof incomingEvents.$inferSelect;
export type NewIncomingEvent = typeof incomingEvents.$inferInsert;
