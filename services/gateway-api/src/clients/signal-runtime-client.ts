import { randomUUID } from "node:crypto";

const MAX_CHECK_ATTEMPTS = 3;
const BACKOFF_BASE_MS = [100, 300] as const;
const MIN_PER_ATTEMPT_TIMEOUT_MS = 250;
const CHECK_PATH = "/api/v1/check";
const RPC_PATH = "/api/v1/rpc";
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

export interface SignalRuntimeClient extends SignalRuntimeHealthClient {
  startLink(input: StartLinkInput): Promise<{ deviceLinkUri: string }>;
  finishLink(input: FinishLinkInput): Promise<{ e164: string; externalAccountRef?: string }>;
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

export class HttpSignalRuntimeClient implements SignalRuntimeClient {
  private readonly checkEndpoint: string;
  private readonly rpcEndpoint: string;
  private readonly timeoutMs: number;
  private readonly timeoutPerAttemptMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly now: () => number;

  constructor(config: HttpSignalRuntimeClientConfig, deps: HttpSignalRuntimeClientDependencies = {}) {
    this.checkEndpoint = buildCheckEndpoint(config.baseUrl);
    this.rpcEndpoint = buildRpcEndpoint(config.baseUrl);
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
    const payload = {
      jsonrpc: JSON_RPC_VERSION,
      id: randomUUID(),
      method: "startLink"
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
        throw new Error("signal-runtime startLink returned invalid JSON-RPC response");
      }

      if ("error" in json && json.error !== undefined) {
        const message = extractRpcErrorMessage(json.error);
        throw new Error(`signal-runtime startLink rpc error: ${message}`);
      }

      const result = json.result;
      if (!isRecord(result)) {
        throw new Error("signal-runtime startLink missing result payload");
      }

      const deviceLinkUri = result.deviceLinkUri;
      if (typeof deviceLinkUri !== "string" || deviceLinkUri.trim().length === 0) {
        throw new Error("signal-runtime startLink missing deviceLinkUri");
      }

      return { deviceLinkUri };
    } catch (error) {
      const wrapped = wrapRpcError("startLink", error, this.timeoutMs);
      throw new SignalRuntimeRpcError("startLink", wrapped.message, { cause: wrapped });
    } finally {
      clearTimeout(timer);
    }
  }

  async finishLink(input: FinishLinkInput): Promise<{ e164: string; externalAccountRef?: string }> {
    const payload = {
      jsonrpc: JSON_RPC_VERSION,
      id: randomUUID(),
      method: "finishLink",
      params: {
        deviceLinkUri: input.deviceLinkUri,
        deviceName: input.deviceName
      }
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
        throw new Error("signal-runtime finishLink returned invalid JSON-RPC response");
      }

      if ("error" in json && json.error !== undefined) {
        const message = extractRpcErrorMessage(json.error);
        throw new Error(`signal-runtime finishLink rpc error: ${message}`);
      }

      const result = json.result;
      if (!isRecord(result)) {
        throw new Error("signal-runtime finishLink missing result payload");
      }

      const e164 = extractE164FromFinishLinkResult(result);
      if (e164 === null) {
        throw new Error("signal-runtime finishLink missing E.164 number");
      }

      const externalAccountRef = extractOptionalNonEmptyString(result.externalAccountRef);
      if (externalAccountRef === undefined) {
        return { e164 };
      }

      return { e164, externalAccountRef };
    } catch (error) {
      const wrapped = wrapRpcError("finishLink", error, this.timeoutMs);
      throw new SignalRuntimeRpcError("finishLink", wrapped.message, { cause: wrapped });
    } finally {
      clearTimeout(timer);
    }
  }
}

function computeBackoffDelayMs(attempt: number, random: () => number): number {
  const baseDelay = BACKOFF_BASE_MS[attempt - 1];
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

function wrapRpcError(method: string, error: unknown, timeoutMs: number): Error {
  if (isAbortError(error)) {
    return new Error(`signal-runtime ${method} timeout after ${timeoutMs}ms`);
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

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
