import { createHash } from "node:crypto";

import type { SignalRuntimeStreamEvent } from "../clients/signal-runtime-client.js";

export type IngestedEventType = "message_received" | "receipt" | "runtime_raw";

export interface MessageReceivedPayloadV1 {
  schemaVersion: 1;
  runtimeAccountHandle: string;
  source: { e164?: string; uuid?: string; serviceId?: string; device?: number };
  message: { text: string; timestampMs?: number; groupId?: string };
  rawNotification: Record<string, unknown>;
}

export interface ReceiptPayloadV1 {
  schemaVersion: 1;
  runtimeAccountHandle: string;
  source: { e164?: string; uuid?: string; serviceId?: string; device?: number };
  receipt: { kind: "delivery" | "read" | "viewed" | "unknown"; whenMs?: number; timestampsMs: number[] };
  rawNotification: Record<string, unknown>;
}

export interface RuntimeRawPayloadV1 {
  schemaVersion: 1;
  runtimeAccountHandle?: string;
  rawNotification: Record<string, unknown>;
}

export type NormalizedInboundPayloadV1 = MessageReceivedPayloadV1 | ReceiptPayloadV1 | RuntimeRawPayloadV1;

export interface NormalizedRuntimeEvent {
  eventId: string;
  eventType: IngestedEventType;
  runtimeAccountHandle?: string;
  receivedAt: Date;
  payload: NormalizedInboundPayloadV1;
}

export class RuntimeEventNormalizationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "RuntimeEventNormalizationError";
  }
}

export function normalizeRuntimeEvent(input: SignalRuntimeStreamEvent): NormalizedRuntimeEvent {
  const receivedAt = parseReceivedAt(input.receivedAt);
  const notification = normalizeNotification(input.notification);
  const params = asRecord(notification.params);
  const envelope = asRecord(params?.envelope);
  const runtimeAccountHandle = normalizeOptionalNonEmptyString(params?.account);

  if (notification.method !== "receive") {
    return buildRuntimeRawEvent({ receivedAt, notification, ...withOptional("runtimeAccountHandle", runtimeAccountHandle) });
  }

  const dataMessage = asRecord(envelope?.dataMessage);
  const text = normalizeOptionalNonEmptyString(dataMessage?.message);
  if (text !== undefined) {
    const payload: MessageReceivedPayloadV1 = {
      schemaVersion: 1,
      runtimeAccountHandle: requireRuntimeAccountHandle(runtimeAccountHandle),
      source: extractSource(envelope),
      message: {
        text,
        ...withOptional("timestampMs", extractOptionalIntegerLike(dataMessage?.timestamp) ?? extractOptionalIntegerLike(envelope?.timestamp)),
        ...withOptional("groupId", extractOptionalGroupId(dataMessage))
      },
      rawNotification: notification
    };

    return {
      eventId: buildEventId({
        eventType: "message_received",
        runtimeAccountHandle: payload.runtimeAccountHandle,
        source: payload.source,
        message: payload.message
      }),
      eventType: "message_received",
      runtimeAccountHandle: payload.runtimeAccountHandle,
      receivedAt,
      payload
    };
  }

  const receiptMessage = asRecord(envelope?.receiptMessage);
  if (receiptMessage !== undefined) {
    const payload: ReceiptPayloadV1 = {
      schemaVersion: 1,
      runtimeAccountHandle: requireRuntimeAccountHandle(runtimeAccountHandle),
      source: extractSource(envelope),
      receipt: {
        kind: normalizeReceiptKind(receiptMessage.type),
        ...withOptional("whenMs", extractOptionalIntegerLike(receiptMessage.when)),
        timestampsMs: extractSortedTimestamps(receiptMessage.timestamps)
      },
      rawNotification: notification
    };

    return {
      eventId: buildEventId({
        eventType: "receipt",
        runtimeAccountHandle: payload.runtimeAccountHandle,
        source: payload.source,
        receipt: payload.receipt
      }),
      eventType: "receipt",
      runtimeAccountHandle: payload.runtimeAccountHandle,
      receivedAt,
      payload
    };
  }

  return buildRuntimeRawEvent({ receivedAt, notification, ...withOptional("runtimeAccountHandle", runtimeAccountHandle) });
}

function buildRuntimeRawEvent(input: {
  receivedAt: Date;
  runtimeAccountHandle?: string;
  notification: Record<string, unknown>;
}): NormalizedRuntimeEvent {
  const payload: RuntimeRawPayloadV1 = {
    schemaVersion: 1,
    ...withOptional("runtimeAccountHandle", input.runtimeAccountHandle),
    rawNotification: input.notification
  };

  return {
    eventId: buildEventId(input.notification),
    eventType: "runtime_raw",
    ...withOptional("runtimeAccountHandle", input.runtimeAccountHandle),
    receivedAt: input.receivedAt,
    payload
  };
}

function parseReceivedAt(receivedAt: string): Date {
  const parsed = new Date(receivedAt);
  if (Number.isNaN(parsed.getTime())) {
    throw new RuntimeEventNormalizationError("Runtime event receivedAt must be a valid ISO timestamp.");
  }

  return parsed;
}

function normalizeNotification(notification: Record<string, unknown>): Record<string, unknown> {
  if (typeof notification !== "object" || notification === null || Array.isArray(notification)) {
    throw new RuntimeEventNormalizationError("Runtime event notification must be an object.");
  }

  return notification;
}

function requireRuntimeAccountHandle(handle: string | undefined): string {
  if (handle === undefined) {
    throw new RuntimeEventNormalizationError("Runtime receive notification is missing params.account.");
  }

  return handle;
}

function extractSource(envelope: Record<string, unknown> | undefined): MessageReceivedPayloadV1["source"] {
  if (envelope === undefined) {
    return {};
  }

  return {
    ...withOptional("e164", normalizeOptionalNonEmptyString(envelope.sourceNumber) ?? normalizeOptionalNonEmptyString(envelope.source)),
    ...withOptional("uuid", normalizeOptionalNonEmptyString(envelope.sourceUuid)),
    ...withOptional("serviceId", normalizeOptionalNonEmptyString(envelope.sourceServiceId)),
    ...withOptional("device", extractOptionalIntegerLike(envelope.sourceDevice))
  };
}

function extractOptionalGroupId(dataMessage: Record<string, unknown> | undefined): string | undefined {
  const groupInfo = asRecord(dataMessage?.groupInfo);
  return normalizeOptionalNonEmptyString(groupInfo?.groupId);
}

function normalizeReceiptKind(value: unknown): ReceiptPayloadV1["receipt"]["kind"] {
  const normalized = normalizeOptionalNonEmptyString(value)?.toLowerCase();
  if (normalized === "delivery") {
    return "delivery";
  }
  if (normalized === "read") {
    return "read";
  }
  if (normalized === "viewed") {
    return "viewed";
  }

  return "unknown";
}

function extractSortedTimestamps(value: unknown): number[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((entry) => extractOptionalIntegerLike(entry))
    .filter((entry): entry is number => entry !== undefined)
    .sort((left, right) => left - right);
}

function normalizeOptionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function extractOptionalIntegerLike(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }

  if (typeof value === "bigint") {
    return Number(value);
  }

  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    return Number.parseInt(value, 10);
  }

  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }

  return value as Record<string, unknown>;
}

function withOptional<Key extends string, Value>(key: Key, value: Value | undefined): Partial<Record<Key, Value>> {
  return value === undefined ? {} : { [key]: value } as Partial<Record<Key, Value>>;
}

function buildEventId(input: unknown): string {
  const digest = createHash("sha256").update(stableStringify(input)).digest("hex");
  return `evt_${digest}`;
}

function stableStringify(input: unknown): string {
  return JSON.stringify(sortValue(input));
}

function sortValue(input: unknown): unknown {
  if (Array.isArray(input)) {
    return input.map((entry) => sortValue(entry));
  }

  if (typeof input !== "object" || input === null) {
    return input;
  }

  const record = input as Record<string, unknown>;
  const sortedEntries = Object.keys(record)
    .sort()
    .map((key) => [key, sortValue(record[key])] as const);

  return Object.fromEntries(sortedEntries);
}
