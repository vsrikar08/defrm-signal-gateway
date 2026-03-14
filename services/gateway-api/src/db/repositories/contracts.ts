import type { Account, ApiKey, IncomingEvent, LinkSession, OutboundMessage, Tenant } from "../schema.js";

export type ApiKeyStatus = "active" | "revoked";
export type LinkSessionStatus = "pending" | "completed" | "expired" | "failed" | "superseded";
export type AccountHealthState = "connected" | "degraded" | "relink_required";
export type OutboundMessageStatus = "accepted" | "runtime_failed";
export type OutboundRecipientType = "e164" | "group";

export interface CreateTenantInput {
  name: string;
}

export interface TenantRepository {
  create(input: CreateTenantInput): Promise<Tenant>;
  findById(id: string): Promise<Tenant | null>;
}

export interface CreateApiKeyInput {
  tenantId: string;
  keyPrefix: string;
  keyHash: string;
  status?: ApiKeyStatus;
}

export interface ApiKeyRepository {
  create(input: CreateApiKeyInput): Promise<ApiKey>;
  findByPrefix(keyPrefix: string): Promise<ApiKey | null>;
  findByTenantAndPrefix(tenantId: string, keyPrefix: string): Promise<ApiKey | null>;
  touchLastUsedAt(apiKeyId: string, usedAt: Date): Promise<void>;
}

export interface CreateLinkSessionInput {
  tenantId: string;
  status: LinkSessionStatus;
  deviceName: string;
  deviceLinkUri: string;
  expiresAt: Date;
  completedAt?: Date | null;
  failureReason?: string | null;
}

export interface LinkSessionRepository {
  create(input: CreateLinkSessionInput): Promise<LinkSession>;
  findById(id: string): Promise<LinkSession | null>;
  findActivePendingByTenant(tenantId: string, now: Date): Promise<LinkSession | null>;
  supersedePendingByTenant(tenantId: string, supersededAt: Date): Promise<number>;
  markExpired(id: string, expiredAt: Date): Promise<LinkSession | null>;
  markCompleted(id: string, completedAt: Date): Promise<LinkSession | null>;
}

export interface CreateAccountInput {
  tenantId: string;
  e164: string;
  externalAccountRef?: string | null;
  linkSessionId?: string | null;
  healthState?: AccountHealthState;
}

export interface UpsertLinkedAccountInput {
  tenantId: string;
  e164: string;
  externalAccountRef?: string | null;
  linkSessionId: string;
  healthState?: AccountHealthState;
  touchedAt: Date;
}

export interface AccountRepository {
  create(input: CreateAccountInput): Promise<Account>;
  upsertLinkedAccount(input: UpsertLinkedAccountInput): Promise<Account>;
  findByTenantAndId(tenantId: string, accountId: string): Promise<Account | null>;
  findByTenantAndE164(tenantId: string, e164: string): Promise<Account | null>;
  findByTenantAndLinkSessionId(tenantId: string, linkSessionId: string): Promise<Account | null>;
  findUniqueByRuntimeAccountHandle(handle: string): Promise<Account | null>;
  listDuplicateRuntimeAccountHandles(): Promise<string[]>;
  listByTenant(tenantId: string): Promise<Account[]>;
  updateHealthSnapshot(input: {
    accountId: string;
    healthState: AccountHealthState;
    checkedAt: Date;
    errorMessage?: string | null;
  }): Promise<Account | null>;
}

export interface CreateOutboundMessageInput {
  tenantId: string;
  accountId: string;
  clientMessageId: string;
  recipientType: OutboundRecipientType;
  recipientE164?: string | null;
  recipientGroupId?: string | null;
  textBody: string;
  status?: OutboundMessageStatus;
  runtimeReceipt?: string | null;
  runtimeTimestampMs?: number | null;
  errorCode?: string | null;
  updatedAt?: Date;
}

export interface OutboundMessageRepository {
  create(input: CreateOutboundMessageInput): Promise<OutboundMessage>;
  findByTenantAndClientMessageId(tenantId: string, clientMessageId: string): Promise<OutboundMessage | null>;
}

export interface CreateIncomingEventInput {
  eventId: string;
  tenantId: string;
  accountId: string;
  eventType: string;
  receivedAt: Date;
  payloadJson: unknown;
  updatedAt?: Date;
}

export interface ListIncomingEventsByCursorInput {
  tenantId: string;
  afterCursorSeq?: bigint | null;
  limit: number;
  accountId?: string;
}

export interface IncomingEventRepository {
  create(input: CreateIncomingEventInput): Promise<IncomingEvent>;
  insertIfAbsent(input: CreateIncomingEventInput): Promise<IncomingEvent | null>;
  findByTenantAndEventId(tenantId: string, eventId: string): Promise<IncomingEvent | null>;
  listByCursor(input: ListIncomingEventsByCursorInput): Promise<IncomingEvent[]>;
}
