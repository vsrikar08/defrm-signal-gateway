import { randomUUID } from "node:crypto";

const MAX_CHECK_ATTEMPTS = 3;
const BACKOFF_BASE_MS = [100, 300] as const;
const STREAM_RECONNECT_DELAYS_MS = [500, 1000, 2000, 4000, 8000, 16000, 30000] as const;
const MIN_PER_ATTEMPT_TIMEOUT_MS = 250;
const CHECK_PATH = "/api/v1/check";
const RPC_PATH = "/api/v1/rpc";
const EVENTS_PATH = "/api/v1/events";
const JSON_RPC_VERSION = "2.0";
const E164_PATTERN = /^\+[1-9]\d{1,14}$/;

export interface SignalRuntimeHealthClient {
  check(): Promise<{ ok: boolean; latencyMs: number }>;
}

export interface StartLinkInput {
  deviceName: string;
  accountHintE164?: string;
}

export interface FinishLinkInput {
  deviceLinkUri: string;
  deviceName: string;
}

export interface ProbeAccountInput {
  e164: string;
}

export interface ProbeAccountResult {
  health: "connected" | "degraded" | "relink_required";
  errorMessage?: string;
}

export type RuntimeTextRecipient = { type: "e164"; e164: string } | { type: "group"; groupId: string };

export interface SendTextInput {
  accountE164: string;
  text: string;
  recipient: RuntimeTextRecipient;
}

export interface SendTextResult {
  runtimeTimestampMs?: number;
  runtimeReceipt?: string;
}

export interface SignalRuntimeStreamEvent {
  receivedAt: string;
  notification: Record<string, unknown>;
}

export interface ConsumeEventsOptions {
  onEvent(event: SignalRuntimeStreamEvent): void | Promise<void>;
  onConnected?(): void | Promise<void>;
  onReconnectAttempt?(input: { attempt: number; delayMs: number; error: Error }): void | Promise<void>;
  signal?: AbortSignal;
}

export interface RuntimeEventConsumerHandle {
  close(): void;
  done: Promise<void>;
}

export interface SignalRuntimeClient extends SignalRuntimeHealthClient {
  startLink(input: StartLinkInput): Promise<{ deviceLinkUri: string }>;
  finishLink(input: FinishLinkInput): Promise<{ e164: string; externalAccountRef?: string }>;
  probeAccount(input: ProbeAccountInput): Promise<ProbeAccountResult>;
  sendText(input: SendTextInput): Promise<SendTextResult>;
  consumeEvents(options: ConsumeEventsOptions): RuntimeEventConsumerHandle;
}

interface HttpSignalRuntimeClientConfig {
  baseUrl: string;
  timeoutMs: number;
}

interface HttpSignalRuntimeClientDependencies {
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

export class SignalRuntimeCheckError extends Error {
  readonly attempts: number;

  constructor(message: string, options: { attempts: number; cause?: unknown }) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "SignalRuntimeCheckError";
    this.attempts = options.attempts;
  }
}

export class SignalRuntimeRpcError extends Error {
  readonly method: string;

  constructor(method: string, message: string, options?: { cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "SignalRuntimeRpcError";
    this.method = method;
  }
}

export class SignalRuntimeRpcTimeoutError extends SignalRuntimeRpcError {
  readonly timeoutMs: number;

  constructor(method: string, timeoutMs: number, message: string, options?: { cause?: unknown }) {
    super(method, message, options);
    this.name = "SignalRuntimeRpcTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export class SignalRuntimeAccountProbeUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "SignalRuntimeAccountProbeUnavailableError";
  }
}

export class HttpSignalRuntimeClient implements SignalRuntimeClient {
  private readonly checkEndpoint: string;
  private readonly rpcEndpoint: string;
  private readonly eventsEndpoint: string;
  private readonly timeoutMs: number;
  private readonly timeoutPerAttemptMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly now: () => number;

  constructor(config: HttpSignalRuntimeClientConfig, deps: HttpSignalRuntimeClientDependencies = {}) {
    this.checkEndpoint = buildCheckEndpoint(config.baseUrl);
    this.rpcEndpoint = buildRpcEndpoint(config.baseUrl);
    this.eventsEndpoint = buildEventsEndpoint(config.baseUrl);
    this.timeoutMs = config.timeoutMs;
    this.timeoutPerAttemptMs = Math.max(
      MIN_PER_ATTEMPT_TIMEOUT_MS,
      Math.floor(config.timeoutMs / MAX_CHECK_ATTEMPTS)
    );
    this.fetchFn = deps.fetchFn ?? fetch;
    this.sleep = deps.sleep ?? defaultSleep;
    this.random = deps.random ?? Math.random;
    this.now = deps.now ?? Date.now;
  }

  async check(): Promise<{ ok: boolean; latencyMs: number }> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= MAX_CHECK_ATTEMPTS; attempt += 1) {
      const startedAt = this.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutPerAttemptMs);

      try {
        const response = await this.fetchFn(this.checkEndpoint, {
          method: "GET",
          signal: controller.signal
        });

        if (!response.ok) {
          throw new Error(`HTTP ${response.status} from signal-runtime check endpoint`);
        }

        return {
          ok: true,
          latencyMs: this.now() - startedAt
        };
      } catch (error) {
        lastError = wrapAttemptError(error, attempt, this.timeoutPerAttemptMs);
      } finally {
        clearTimeout(timer);
      }

      if (attempt < MAX_CHECK_ATTEMPTS) {
        await this.sleep(computeBackoffDelayMs(attempt, this.random));
      }
    }

    throw new SignalRuntimeCheckError("signal-runtime check failed after retries", {
      attempts: MAX_CHECK_ATTEMPTS,
      cause: lastError
    });
  }

  async startLink(input: StartLinkInput): Promise<{ deviceLinkUri: string }> {
    void input;
    const result = await this.callRpc("startLink");
    if (!isRecord(result)) {
      throw new SignalRuntimeRpcError("startLink", "signal-runtime startLink failed: invalid result payload");
    }

    const deviceLinkUri = result.deviceLinkUri;
    if (typeof deviceLinkUri !== "string" || deviceLinkUri.trim().length === 0) {
      throw new SignalRuntimeRpcError("startLink", "signal-runtime startLink failed: missing deviceLinkUri");
    }

    return { deviceLinkUri };
  }

  async finishLink(input: FinishLinkInput): Promise<{ e164: string; externalAccountRef?: string }> {
    const result = await this.callRpc("finishLink", {
      deviceLinkUri: input.deviceLinkUri,
      deviceName: input.deviceName
    });
    if (!isRecord(result)) {
      throw new SignalRuntimeRpcError("finishLink", "signal-runtime finishLink failed: invalid result payload");
    }

    const e164 = extractE164FromFinishLinkResult(result);
    if (e164 === null) {
      throw new SignalRuntimeRpcError("finishLink", "signal-runtime finishLink failed: missing E.164 number");
    }

    const externalAccountRef = extractOptionalNonEmptyString(result.externalAccountRef);
    if (externalAccountRef === undefined) {
      return { e164 };
    }

    return { e164, externalAccountRef };
  }

  async probeAccount(input: ProbeAccountInput): Promise<ProbeAccountResult> {
    try {
      await this.callRpc("listDevices", { account: input.e164 });
      return { health: "connected" };
    } catch (error) {
      if (!(error instanceof SignalRuntimeRpcError)) {
        throw new SignalRuntimeAccountProbeUnavailableError("signal-runtime account probe failed", { cause: error });
      }

      const normalizedMessage = normalizeRpcFailureMessage(error.message, "listDevices");

      if (isUnsupportedProbeMessage(normalizedMessage)) {
        return this.fallbackProbeViaRuntimeCheck(normalizedMessage, error);
      }

      if (isRelinkRequiredMessage(normalizedMessage)) {
        return {
          health: "relink_required",
          errorMessage: normalizedMessage
        };
      }

      if (isRuntimeTransportMessage(normalizedMessage)) {
        return this.confirmRuntimeAvailability(normalizedMessage, error);
      }

      return {
        health: "degraded",
        errorMessage: normalizedMessage
      };
    }
  }

  async sendText(input: SendTextInput): Promise<SendTextResult> {
    const result = await this.callRpc("send", buildSendTextParams(input));
    if (!isRecord(result)) {
      return {};
    }

    const runtimeTimestampMs = extractOptionalIntegerLike(result.timestampMs) ?? extractOptionalIntegerLike(result.timestamp);
    const runtimeReceipt =
      extractOptionalNonEmptyString(result.receipt) ??
      extractOptionalNonEmptyString(result.messageId) ??
      extractOptionalNonEmptyString(result.id);

    return {
      ...(runtimeTimestampMs === undefined ? {} : { runtimeTimestampMs }),
      ...(runtimeReceipt === undefined ? {} : { runtimeReceipt })
    };
  }

  consumeEvents(options: ConsumeEventsOptions): RuntimeEventConsumerHandle {
    const controller = new AbortController();
    const signal = composeAbortSignals(controller.signal, options.signal);
    const done = this.runConsumeEventsLoop(options, signal);

    return {
      close: () => {
        controller.abort();
      },
      done
    };
  }

  private async fallbackProbeViaRuntimeCheck(message: string, cause: SignalRuntimeRpcError): Promise<ProbeAccountResult> {
    try {
      await this.check();
      return { health: "connected" };
    } catch (error) {
      throw new SignalRuntimeAccountProbeUnavailableError(message, {
        cause: error instanceof Error ? error : cause
      });
    }
  }

  private async confirmRuntimeAvailability(message: string, cause: SignalRuntimeRpcError): Promise<ProbeAccountResult> {
    try {
      await this.check();
      return {
        health: "degraded",
        errorMessage: message
      };
    } catch (error) {
      throw new SignalRuntimeAccountProbeUnavailableError(message, {
        cause: error instanceof Error ? error : cause
      });
    }
  }

  private async callRpc(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const payload = {
      jsonrpc: JSON_RPC_VERSION,
      id: randomUUID(),
      method,
      ...(params === undefined ? {} : { params })
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchFn(this.rpcEndpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json"
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status} from signal-runtime rpc endpoint`);
      }

      const json = await response.json();
      if (!isRecord(json)) {
        throw new Error(`signal-runtime ${method} returned invalid JSON-RPC response`);
      }

      if ("error" in json && json.error !== undefined) {
        const message = extractRpcErrorMessage(json.error);
        throw new Error(`signal-runtime ${method} rpc error: ${message}`);
      }

      if (!("result" in json)) {
        throw new Error(`signal-runtime ${method} missing result payload`);
      }

      return json.result;
    } catch (error) {
      const wrapped = wrapRpcError(method, error, this.timeoutMs);
      if (wrapped instanceof SignalRuntimeRpcTimeoutError) {
        throw wrapped;
      }
      throw new SignalRuntimeRpcError(method, wrapped.message, { cause: wrapped });
    } finally {
      clearTimeout(timer);
    }
  }

  private async runConsumeEventsLoop(options: ConsumeEventsOptions, signal: AbortSignal): Promise<void> {
    let attempt = 0;

    while (!signal.aborted) {
      try {
        await this.consumeEventsOnce(options, signal);
        if (!signal.aborted) {
          throw new Error("signal-runtime events stream ended");
        }
      } catch (error) {
        if (signal.aborted || isAbortError(error)) {
          return;
        }

        attempt += 1;
        const reconnectError = normalizeError(error, "signal-runtime events stream failed");
        const delayMs = computeStreamReconnectDelayMs(attempt, this.random);
        await options.onReconnectAttempt?.({
          attempt,
          delayMs,
          error: reconnectError
        });
        await sleepWithAbort(delayMs, signal);
      }
    }
  }

  private async consumeEventsOnce(options: ConsumeEventsOptions, signal: AbortSignal): Promise<void> {
    const response = await this.fetchFn(this.eventsEndpoint, {
      method: "GET",
      headers: {
        accept: "text/event-stream"
      },
      signal
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} from signal-runtime events endpoint`);
    }

    if (response.body === null) {
      throw new Error("signal-runtime events endpoint returned no body");
    }

    await options.onConnected?.();

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let eventName: string | undefined;
    const dataLines: string[] = [];

    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();

        if (done) {
          break;
        }

        buffer += decoder.decode(value, { stream: true });
        let newlineIndex = buffer.indexOf("\n");

        while (newlineIndex !== -1) {
          const rawLine = buffer.slice(0, newlineIndex);
          buffer = buffer.slice(newlineIndex + 1);
          await this.processSseLine(rawLine.replace(/\r$/, ""), {
            eventName,
            dataLines,
            onDispatch: async (nextEventName) => {
              eventName = nextEventName;
              await dispatchSseEvent(dataLines, options.onEvent);
              dataLines.length = 0;
            },
            onEventName: (nextEventName) => {
              eventName = nextEventName;
            }
          });
          newlineIndex = buffer.indexOf("\n");
        }
      }

      buffer += decoder.decode();
      if (buffer.length > 0) {
        await this.processSseLine(buffer.replace(/\r$/, ""), {
          eventName,
          dataLines,
          onDispatch: async (nextEventName) => {
            eventName = nextEventName;
            await dispatchSseEvent(dataLines, options.onEvent);
            dataLines.length = 0;
          },
          onEventName: (nextEventName) => {
            eventName = nextEventName;
          }
        });
      }

      if (dataLines.length > 0) {
        await dispatchSseEvent(dataLines, options.onEvent);
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Ignore reader cancellation errors during reconnect/shutdown.
      }
    }
  }

  private async processSseLine(
    line: string,
    input: {
      eventName: string | undefined;
      dataLines: string[];
      onDispatch(nextEventName: undefined): Promise<void>;
      onEventName(nextEventName: string | undefined): void;
    }
  ): Promise<void> {
    if (line.length === 0) {
      await input.onDispatch(undefined);
      return;
    }

    if (line.startsWith(":")) {
      return;
    }

    if (line.startsWith("event:")) {
      input.onEventName(line.slice("event:".length).trim());
      return;
    }

    if (line.startsWith("data:")) {
      input.dataLines.push(line.slice("data:".length).trimStart());
    }
  }
}

function buildSendTextParams(input: SendTextInput): Record<string, unknown> {
  const base = {
    account: input.accountE164,
    message: input.text
  };

  if (input.recipient.type === "e164") {
    return {
      ...base,
      recipient: [input.recipient.e164]
    };
  }

  return {
    ...base,
    groupId: input.recipient.groupId
  };
}

async function dispatchSseEvent(
  dataLines: readonly string[],
  onEvent: (event: SignalRuntimeStreamEvent) => void | Promise<void>
): Promise<void> {
  if (dataLines.length === 0) {
    return;
  }

  const rawPayload = dataLines.join("\n");

  try {
    const parsed = JSON.parse(rawPayload);
    if (!isSignalRuntimeStreamEvent(parsed)) {
      console.warn("dropping malformed signal-runtime SSE payload");
      return;
    }

    await onEvent(parsed);
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown parse error";
    console.warn(`dropping malformed signal-runtime SSE payload: ${message}`);
  }
}

function isSignalRuntimeStreamEvent(value: unknown): value is SignalRuntimeStreamEvent {
  if (!isRecord(value)) {
    return false;
  }

  return typeof value.receivedAt === "string" && isRecord(value.notification);
}

function computeBackoffDelayMs(attempt: number, random: () => number): number {
  const baseDelay = BACKOFF_BASE_MS[attempt - 1];
  if (baseDelay === undefined) {
    return 0;
  }

  const jitterFactor = 0.8 + random() * 0.4;
  return Math.round(baseDelay * jitterFactor);
}

function computeStreamReconnectDelayMs(attempt: number, random: () => number): number {
  const baseDelay = STREAM_RECONNECT_DELAYS_MS[Math.min(attempt - 1, STREAM_RECONNECT_DELAYS_MS.length - 1)];
  if (baseDelay === undefined) {
    return 0;
  }

  const jitterFactor = 0.8 + random() * 0.4;
  return Math.round(baseDelay * jitterFactor);
}

function wrapAttemptError(error: unknown, attempt: number, timeoutMs: number): Error {
  if (isAbortError(error)) {
    return new Error(`signal-runtime check timeout on attempt ${attempt} after ${timeoutMs}ms`);
  }

  if (error instanceof Error) {
    return new Error(`signal-runtime check failed on attempt ${attempt}: ${error.message}`);
  }

  return new Error(`signal-runtime check failed on attempt ${attempt}`);
}

function buildCheckEndpoint(baseUrl: string): string {
  return new URL(CHECK_PATH, ensureTrailingSlash(baseUrl)).toString();
}

function buildRpcEndpoint(baseUrl: string): string {
  return new URL(RPC_PATH, ensureTrailingSlash(baseUrl)).toString();
}

function buildEventsEndpoint(baseUrl: string): string {
  return new URL(EVENTS_PATH, ensureTrailingSlash(baseUrl)).toString();
}

function ensureTrailingSlash(value: string): string {
  return value.endsWith("/") ? value : `${value}/`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function extractRpcErrorMessage(error: unknown): string {
  if (isRecord(error) && typeof error.message === "string" && error.message.trim().length > 0) {
    return error.message;
  }

  return "unknown rpc error";
}

function extractE164FromFinishLinkResult(result: Record<string, unknown>): string | null {
  const raw = extractOptionalNonEmptyString(result.number) ?? extractOptionalNonEmptyString(result.e164);
  if (raw === undefined) {
    return null;
  }

  return E164_PATTERN.test(raw) ? raw : null;
}

function extractOptionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  return trimmed;
}

function extractOptionalIntegerLike(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value)) {
    return value;
  }

  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isInteger(parsed)) {
      return parsed;
    }
  }

  return undefined;
}

function normalizeRpcFailureMessage(message: string, method: string): string {
  const methodPrefix = `signal-runtime ${method} failed: `;
  if (message.startsWith(methodPrefix)) {
    return message.slice(methodPrefix.length);
  }

  return message;
}

function isUnsupportedProbeMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes("method not found") ||
    normalized.includes("invalid params") ||
    normalized.includes("unknown method") ||
    normalized.includes("unrecognized field")
  );
}

function isRelinkRequiredMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes("not registered") ||
    normalized.includes("unregistered") ||
    normalized.includes("relink") ||
    normalized.includes("registration")
  );
}

function isRuntimeTransportMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes("timeout") ||
    normalized.includes("http ") ||
    normalized.includes("fetch failed") ||
    normalized.includes("econn") ||
    normalized.includes("enotfound") ||
    normalized.includes("socket") ||
    normalized.includes("connect ")
  );
}

function wrapRpcError(method: string, error: unknown, timeoutMs: number): Error {
  if (isAbortError(error)) {
    return new SignalRuntimeRpcTimeoutError(method, timeoutMs, `signal-runtime ${method} timeout after ${timeoutMs}ms`, {
      cause: error
    });
  }

  if (error instanceof Error) {
    return new Error(`signal-runtime ${method} failed: ${error.message}`);
  }

  return new Error(`signal-runtime ${method} failed`);
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof DOMException
      ? error.name === "AbortError"
      : error instanceof Error && error.name === "AbortError"
  );
}

function composeAbortSignals(...signals: Array<AbortSignal | undefined>): AbortSignal {
  const controller = new AbortController();
  const abort = () => {
    controller.abort();
  };

  for (const signal of signals) {
    if (signal === undefined) {
      continue;
    }

    if (signal.aborted) {
      controller.abort();
      break;
    }

    signal.addEventListener("abort", abort, { once: true });
  }

  return controller.signal;
}

function normalizeError(error: unknown, fallbackMessage: string): Error {
  return error instanceof Error ? error : new Error(fallbackMessage);
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("The operation was aborted.", "AbortError"));
    };

    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
