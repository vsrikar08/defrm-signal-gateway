import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type { StatusResponse } from "../types/health.js";
import { formatScriptError } from "./script-utils.js";

const DEFAULT_DIRECT_RECIPIENT_E164 = "+14155552671";
const DEFAULT_CURSOR_LIMIT = 2;
const E164_PATTERN = /^\+[1-9]\d{1,14}$/;
const POLL_ATTEMPTS = 20;
const POLL_DELAY_MS = 250;

export interface Phase2GatewaySmokeConfig {
  gatewayBaseUrl: string;
  apiKey: string;
  accountId: string;
  runtimeAccountHandle?: string;
  fakeRuntimeStateDir?: string;
  directRecipientE164: string;
  cursorLimit: number;
}

export interface IncomingEventsPage {
  events: IncomingEventListItem[];
  nextCursor: string;
  hasMore: boolean;
}

export interface IncomingEventListItem {
  eventId: string;
  cursorSeq: string;
  accountId: string;
  receivedAt: string;
  type: string;
  payload: unknown;
}

interface SendMessageAcceptedResponse {
  messageId: string;
  clientMessageId: string;
  status: "accepted";
  submittedAt: string;
}

interface RuntimeNotificationInput {
  runtimeAccountHandle: string;
  text: string;
  sourceNumber?: string;
  timestampMs?: number;
}

export function parsePhase2GatewaySmokeConfig(env: Record<string, string | undefined>): Phase2GatewaySmokeConfig {
  const gatewayBaseUrl = normalizeBaseUrl(requireNonEmptyEnv(env.PHASE2_GATEWAY_BASE_URL, "PHASE2_GATEWAY_BASE_URL"));
  const apiKey = requireNonEmptyEnv(env.PHASE2_API_KEY, "PHASE2_API_KEY");
  const accountId = requireNonEmptyEnv(env.PHASE2_ACCOUNT_ID, "PHASE2_ACCOUNT_ID");
  const fakeRuntimeStateDir = normalizeOptionalNonEmptyString(env.PHASE2_FAKE_RUNTIME_STATE_DIR);
  const runtimeAccountHandle = normalizeOptionalNonEmptyString(env.PHASE2_RUNTIME_ACCOUNT_HANDLE);
  if (fakeRuntimeStateDir !== undefined && runtimeAccountHandle === undefined) {
    throw new Error("PHASE2_RUNTIME_ACCOUNT_HANDLE is required when PHASE2_FAKE_RUNTIME_STATE_DIR is set.");
  }

  const directRecipientE164 = parseOptionalE164(env.PHASE2_DIRECT_RECIPIENT_E164, DEFAULT_DIRECT_RECIPIENT_E164);
  const cursorLimit = parseOptionalPositiveInteger(env.PHASE2_CURSOR_LIMIT, DEFAULT_CURSOR_LIMIT, "PHASE2_CURSOR_LIMIT");

  return {
    gatewayBaseUrl,
    apiKey,
    accountId,
    ...(runtimeAccountHandle === undefined ? {} : { runtimeAccountHandle }),
    ...(fakeRuntimeStateDir === undefined ? {} : { fakeRuntimeStateDir }),
    directRecipientE164,
    cursorLimit
  };
}

export function assertStatusSupportsGatewaySmoke(status: StatusResponse): void {
  if (status.readiness.status === "unready") {
    throw new Error("Gateway /status returned readiness.status=unready.");
  }

  const unsupportedChecks = status.readiness.checks.filter((check) => check.status !== "up" && check.name !== "ingest-stream");
  if (unsupportedChecks.length > 0) {
    throw new Error(
      `Gateway /status contains non-ingest degraded checks: ${unsupportedChecks.map((check) => check.name).join(", ")}`
    );
  }
}

export function buildFakeRuntimeNotification(input: RuntimeNotificationInput): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    method: "receive",
    params: {
      account: input.runtimeAccountHandle,
      envelope: {
        sourceNumber: input.sourceNumber ?? "+14155550123",
        dataMessage: {
          message: input.text,
          timestamp: input.timestampMs ?? Date.now()
        }
      }
    }
  };
}

export async function writeFakeRuntimeNotification(input: {
  stateDir: string;
  runtimeAccountHandle: string;
  text: string;
}): Promise<string> {
  const filePath = join(input.stateDir, `emit-${Date.now()}-${randomUUID()}.json`);
  const payload = buildFakeRuntimeNotification({
    runtimeAccountHandle: input.runtimeAccountHandle,
    text: input.text
  });

  await writeFile(filePath, JSON.stringify(payload), "utf-8");
  return filePath;
}

export function assertReplayCursorSemantics(input: {
  initialPage: IncomingEventsPage;
  replayPage: IncomingEventsPage;
  emptyPage: IncomingEventsPage;
  expectedEventId: string;
}): void {
  if (input.initialPage.events.length === 0) {
    throw new Error("Expected at least one inbound event on the initial cursor page.");
  }

  if (!input.initialPage.events.some((event) => event.eventId === input.expectedEventId)) {
    throw new Error(`Initial cursor page did not contain expected eventId ${input.expectedEventId}.`);
  }

  if (!input.replayPage.events.some((event) => event.eventId === input.expectedEventId)) {
    throw new Error(`Replay cursor page did not contain expected eventId ${input.expectedEventId}.`);
  }

  if (input.emptyPage.events.length !== 0) {
    throw new Error("Expected an empty cursor page after replaying from nextCursor.");
  }

  if (input.emptyPage.nextCursor !== input.initialPage.nextCursor) {
    throw new Error("Expected empty cursor page to preserve the input nextCursor.");
  }
}

async function run(): Promise<void> {
  const config = parsePhase2GatewaySmokeConfig(process.env);
  const authHeaders = buildAuthHeaders(config.apiKey);

  const statusResponse = await fetchJson<StatusResponse>(`${config.gatewayBaseUrl}/status`, {
    headers: authHeaders
  });
  assertStatusSupportsGatewaySmoke(statusResponse);

  const smokeSuffix = randomUUID();
  const outboundText = `Phase 2 smoke outbound ${smokeSuffix}`;
  const clientMessageId = `phase2-smoke-${smokeSuffix}`;
  await fetchJson<SendMessageAcceptedResponse>(`${config.gatewayBaseUrl}/v1/messages/send`, {
    method: "POST",
    headers: {
      ...authHeaders,
      "content-type": "application/json"
    },
    body: JSON.stringify({
      accountId: config.accountId,
      clientMessageId,
      text: outboundText,
      recipient: {
        type: "e164",
        e164: config.directRecipientE164
      }
    }),
    expectedStatus: 202
  });

  const inboundText = `Phase 2 inbound smoke ${smokeSuffix}`;
  if (config.fakeRuntimeStateDir !== undefined && config.runtimeAccountHandle !== undefined) {
    await writeFakeRuntimeNotification({
      stateDir: config.fakeRuntimeStateDir,
      runtimeAccountHandle: config.runtimeAccountHandle,
      text: inboundText
    });
  }

  const initialPage = await pollForIncomingEvent({
    config,
    ...(config.fakeRuntimeStateDir === undefined ? {} : { expectedMessageText: inboundText })
  });

  if (initialPage.hasMore) {
    throw new Error(
      "Expected a clean verification environment with hasMore=false on the initial page. Reset the Phase 2 tables and retry."
    );
  }

  const matchingEvent =
    config.fakeRuntimeStateDir === undefined
      ? initialPage.events[0]
      : initialPage.events.find((event) => eventContainsMessageText(event, inboundText));
  if (matchingEvent === undefined) {
    throw new Error("Initial cursor page did not include the expected inbound message event.");
  }

  const replayPage = await fetchIncomingEventsPage({
    config,
    cursor: "0"
  });
  const emptyPage = await fetchIncomingEventsPage({
    config,
    cursor: initialPage.nextCursor
  });

  assertReplayCursorSemantics({
    initialPage,
    replayPage,
    emptyPage,
    expectedEventId: matchingEvent.eventId
  });

  process.stdout.write("Phase 2 gateway smoke passed.\n");
}

async function pollForIncomingEvent(input: {
  config: Phase2GatewaySmokeConfig;
  expectedMessageText?: string | undefined;
}): Promise<IncomingEventsPage> {
  let lastPage: IncomingEventsPage | null = null;

  for (let attempt = 1; attempt <= POLL_ATTEMPTS; attempt += 1) {
    const page = await fetchIncomingEventsPage({
      config: input.config,
      cursor: "0"
    });
    lastPage = page;

    if (page.events.length > 0) {
      const expectedMessageText = input.expectedMessageText;
      if (
        expectedMessageText === undefined ||
        page.events.some((event) => eventContainsMessageText(event, expectedMessageText))
      ) {
        return page;
      }
    }

    if (attempt < POLL_ATTEMPTS) {
      await delay(POLL_DELAY_MS);
    }
  }

  if (input.expectedMessageText === undefined) {
    throw new Error("Timed out waiting for any inbound event to appear on /v1/events/incoming.");
  }

  throw new Error(
    `Timed out waiting for inbound message text "${input.expectedMessageText}" on /v1/events/incoming.${lastPage === null ? "" : ` last nextCursor=${lastPage.nextCursor}`}`
  );
}

async function fetchIncomingEventsPage(input: {
  config: Phase2GatewaySmokeConfig;
  cursor: string;
}): Promise<IncomingEventsPage> {
  const url = new URL("/v1/events/incoming", input.config.gatewayBaseUrl);
  url.searchParams.set("cursor", input.cursor);
  url.searchParams.set("limit", String(input.config.cursorLimit));
  url.searchParams.set("accountId", input.config.accountId);

  return fetchJson<IncomingEventsPage>(url.toString(), {
    headers: buildAuthHeaders(input.config.apiKey)
  });
}

function buildAuthHeaders(apiKey: string): Record<string, string> {
  return {
    authorization: `Bearer ${apiKey}`
  };
}

async function fetchJson<T>(url: string, input: {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  expectedStatus?: number;
}): Promise<T> {
  const response = await fetch(url, {
    ...(input.method === undefined ? {} : { method: input.method }),
    ...(input.headers === undefined ? {} : { headers: input.headers }),
    ...(input.body === undefined ? {} : { body: input.body })
  });

  if (input.expectedStatus !== undefined && response.status !== input.expectedStatus) {
    throw new Error(`Expected HTTP ${input.expectedStatus} from ${url}, received ${response.status}.`);
  }

  if (input.expectedStatus === undefined && response.status !== 200) {
    throw new Error(`Expected HTTP 200 from ${url}, received ${response.status}.`);
  }

  return response.json() as Promise<T>;
}

function eventContainsMessageText(event: IncomingEventListItem, expectedText: string): boolean {
  if (event.type !== "message_received") {
    return false;
  }

  if (typeof event.payload !== "object" || event.payload === null || Array.isArray(event.payload)) {
    return false;
  }

  const message = (event.payload as Record<string, unknown>).message;
  if (typeof message !== "object" || message === null || Array.isArray(message)) {
    return false;
  }

  return (message as Record<string, unknown>).text === expectedText;
}

function normalizeBaseUrl(value: string): string {
  const trimmed = value.trim();
  const normalized = trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;

  try {
    const url = new URL(normalized);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("protocol must be http or https");
    }
  } catch (error) {
    throw new Error(`PHASE2_GATEWAY_BASE_URL must be a valid http(s) URL.`, { cause: error });
  }

  return normalized;
}

function requireNonEmptyEnv(value: string | undefined, name: string): string {
  const normalized = normalizeOptionalNonEmptyString(value);
  if (normalized === undefined) {
    throw new Error(`${name} is required.`);
  }

  return normalized;
}

function normalizeOptionalNonEmptyString(value: string | undefined): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function parseOptionalE164(value: string | undefined, fallback: string): string {
  const normalized = normalizeOptionalNonEmptyString(value) ?? fallback;
  if (!E164_PATTERN.test(normalized)) {
    throw new Error("PHASE2_DIRECT_RECIPIENT_E164 must be a valid E.164 phone number.");
  }

  return normalized;
}

function parseOptionalPositiveInteger(value: string | undefined, fallback: number, name: string): number {
  const normalized = normalizeOptionalNonEmptyString(value);
  if (normalized === undefined) {
    return fallback;
  }

  if (!/^[1-9]\d*$/.test(normalized)) {
    throw new Error(`${name} must be a positive integer.`);
  }

  return Number.parseInt(normalized, 10);
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

if (isDirectExecution()) {
  run().catch((error: unknown) => {
    process.stderr.write(`Phase 2 gateway smoke failed: ${formatScriptError(error)}\n`);
    process.exit(1);
  });
}

function isDirectExecution(): boolean {
  const entrypoint = process.argv[1];
  if (entrypoint === undefined) {
    return false;
  }

  return import.meta.url === pathToFileURL(entrypoint).href;
}
