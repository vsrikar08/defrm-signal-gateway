const MAX_CHECK_ATTEMPTS = 3;
const BACKOFF_BASE_MS = [100, 300] as const;
const MIN_PER_ATTEMPT_TIMEOUT_MS = 250;
const CHECK_PATH = "/api/v1/check";

export interface SignalRuntimeClient {
  check(): Promise<{ ok: boolean; latencyMs: number }>;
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

export class HttpSignalRuntimeClient implements SignalRuntimeClient {
  private readonly endpoint: string;
  private readonly timeoutPerAttemptMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly now: () => number;

  constructor(config: HttpSignalRuntimeClientConfig, deps: HttpSignalRuntimeClientDependencies = {}) {
    this.endpoint = buildCheckEndpoint(config.baseUrl);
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
        const response = await this.fetchFn(this.endpoint, {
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

function ensureTrailingSlash(value: string): string {
  return value.endsWith("/") ? value : `${value}/`;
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
