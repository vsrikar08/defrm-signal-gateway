CREATE SEQUENCE "public"."incoming_events_cursor_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "incoming_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event_id" text NOT NULL,
	"cursor_seq" bigint DEFAULT nextval('incoming_events_cursor_seq') NOT NULL,
	"tenant_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"payload_json" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "incoming_events_cursor_seq_unique" UNIQUE("cursor_seq"),
	CONSTRAINT "incoming_events_tenant_id_event_id_unique" UNIQUE("tenant_id","event_id")
);
--> statement-breakpoint
CREATE TABLE "outbound_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"client_message_id" text NOT NULL,
	"recipient_type" text NOT NULL,
	"recipient_e164" text,
	"recipient_group_id" text,
	"text_body" text NOT NULL,
	"status" text DEFAULT 'accepted' NOT NULL,
	"runtime_receipt" text,
	"runtime_timestamp_ms" bigint,
	"error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbound_messages_tenant_id_client_message_id_unique" UNIQUE("tenant_id","client_message_id"),
	CONSTRAINT "outbound_messages_recipient_type_check" CHECK ("outbound_messages"."recipient_type" in ('e164', 'group')),
	CONSTRAINT "outbound_messages_status_check" CHECK ("outbound_messages"."status" in ('accepted', 'runtime_failed')),
	CONSTRAINT "outbound_messages_recipient_consistency_check" CHECK ((
        ("outbound_messages"."recipient_type" = 'e164' and "outbound_messages"."recipient_e164" is not null and "outbound_messages"."recipient_group_id" is null)
        or
        ("outbound_messages"."recipient_type" = 'group' and "outbound_messages"."recipient_group_id" is not null and "outbound_messages"."recipient_e164" is null)
      ))
);
--> statement-breakpoint
ALTER TABLE "incoming_events" ADD CONSTRAINT "incoming_events_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incoming_events" ADD CONSTRAINT "incoming_events_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbound_messages" ADD CONSTRAINT "outbound_messages_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbound_messages" ADD CONSTRAINT "outbound_messages_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "incoming_events_tenant_cursor_seq_idx" ON "incoming_events" USING btree ("tenant_id","cursor_seq");--> statement-breakpoint
CREATE INDEX "incoming_events_tenant_account_cursor_seq_idx" ON "incoming_events" USING btree ("tenant_id","account_id","cursor_seq");--> statement-breakpoint
CREATE INDEX "outbound_messages_tenant_account_created_at_idx" ON "outbound_messages" USING btree ("tenant_id","account_id","created_at");