type NodeEnv = "development" | "test" | "production";
type RuntimeProtocol = "http" | "https";
type EnvMap = Record<string, string | undefined>;

interface Range {
  min: number;
  max: number;
}

export interface AppConfig {
  serviceName: "gateway-api";
  nodeEnv: NodeEnv;
  port: number;
  signalRuntime: {
    serviceName: string;
    protocol: RuntimeProtocol;
    port: number;
    timeoutMs: number;
    host: string;
    baseUrl: string;
  };
  databaseUrl?: string;
  apiKeyPepper?: string;
  linkSessionTtlSeconds?: number;
  accountHealthCacheTtlSeconds?: number;
  incomingEventRetentionDays?: number;
  launchFreeze?: boolean;
  ingestPause?: boolean;
  readOnlyMode?: boolean;
  sendGlobalRateLimitPerMin?: number;
}

export class ConfigValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid environment configuration:\n${issues.map((issue) => `- ${issue}`).join("\n")}`);
    this.name = "ConfigValidationError";
    this.issues = issues;
  }
}

const DEFAULT_PORT = 3000;
const DEFAULT_NODE_ENV: NodeEnv = "development";
const DEFAULT_SIGNAL_RUNTIME_SERVICE_NAME = "signal-runtime";
const DEFAULT_SIGNAL_RUNTIME_PROTOCOL: RuntimeProtocol = "http";
const DEFAULT_SIGNAL_RUNTIME_PORT = 8080;
const DEFAULT_SIGNAL_RUNTIME_TIMEOUT_MS = 5000;

const SERVICE_NAME_PATTERN = /^[a-z0-9-]+$/;
const POSTGRES_PROTOCOLS = new Set(["postgres:", "postgresql:"]);

export function loadAppConfig(env: EnvMap = process.env): AppConfig {
  const issues: string[] = [];

  const nodeEnv = parseEnumValue("NODE_ENV", env.NODE_ENV, ["development", "test", "production"], issues, {
    defaultValue: DEFAULT_NODE_ENV
  });

  const port = parseInteger("PORT", env.PORT, issues, {
    defaultValue: DEFAULT_PORT,
    min: 1,
    max: 65535
  });

  const signalRuntimeServiceName = parseServiceName(
    "SIGNAL_RUNTIME_SERVICE_NAME",
    env.SIGNAL_RUNTIME_SERVICE_NAME,
    issues,
    DEFAULT_SIGNAL_RUNTIME_SERVICE_NAME
  );

  const signalRuntimeProtocol = parseEnumValue(
    "SIGNAL_RUNTIME_PROTOCOL",
    env.SIGNAL_RUNTIME_PROTOCOL,
    ["http", "https"],
    issues,
    { defaultValue: DEFAULT_SIGNAL_RUNTIME_PROTOCOL }
  );

  const signalRuntimePort = parseInteger("SIGNAL_RUNTIME_PORT", env.SIGNAL_RUNTIME_PORT, issues, {
    defaultValue: DEFAULT_SIGNAL_RUNTIME_PORT,
    min: 1,
    max: 65535
  });

  const signalRuntimeTimeoutMs = parseInteger("SIGNAL_RUNTIME_TIMEOUT_MS", env.SIGNAL_RUNTIME_TIMEOUT_MS, issues, {
    defaultValue: DEFAULT_SIGNAL_RUNTIME_TIMEOUT_MS,
    min: 100,
    max: 30000
  });

  const databaseUrl = parseOptionalDatabaseUrl(env.DATABASE_URL, issues);
  const apiKeyPepper = parseOptionalNonEmptyString("API_KEY_PEPPER", env.API_KEY_PEPPER, issues);
  const linkSessionTtlSeconds = parseOptionalInteger("LINK_SESSION_TTL_SECONDS", env.LINK_SESSION_TTL_SECONDS, issues, {
    min: 60,
    max: 3600
  });
  const accountHealthCacheTtlSeconds = parseOptionalInteger(
    "ACCOUNT_HEALTH_CACHE_TTL_SECONDS",
    env.ACCOUNT_HEALTH_CACHE_TTL_SECONDS,
    issues,
    {
      min: 5,
      max: 300
    }
  );
  const incomingEventRetentionDays = parseOptionalInteger(
    "INCOMING_EVENT_RETENTION_DAYS",
    env.INCOMING_EVENT_RETENTION_DAYS,
    issues,
    {
      min: 1,
      max: 30
    }
  );
  const launchFreeze = parseOptionalBoolean("LAUNCH_FREEZE", env.LAUNCH_FREEZE, issues);
  const ingestPause = parseOptionalBoolean("INGEST_PAUSE", env.INGEST_PAUSE, issues);
  const readOnlyMode = parseOptionalBoolean("READ_ONLY_MODE", env.READ_ONLY_MODE, issues);
  const sendGlobalRateLimitPerMin = parseOptionalInteger(
    "SEND_GLOBAL_RATE_LIMIT_PER_MIN",
    env.SEND_GLOBAL_RATE_LIMIT_PER_MIN,
    issues,
    {
      min: 1
    }
  );

  if (issues.length > 0) {
    throw new ConfigValidationError(issues);
  }

  const signalRuntimeHost = `${signalRuntimeServiceName}.railway.internal`;

  return {
    serviceName: "gateway-api",
    nodeEnv,
    port,
    signalRuntime: {
      serviceName: signalRuntimeServiceName,
      protocol: signalRuntimeProtocol,
      port: signalRuntimePort,
      timeoutMs: signalRuntimeTimeoutMs,
      host: signalRuntimeHost,
      baseUrl: `${signalRuntimeProtocol}://${signalRuntimeHost}:${signalRuntimePort}`
    },
    ...(databaseUrl === undefined ? {} : { databaseUrl }),
    ...(apiKeyPepper === undefined ? {} : { apiKeyPepper }),
    ...(linkSessionTtlSeconds === undefined ? {} : { linkSessionTtlSeconds }),
    ...(accountHealthCacheTtlSeconds === undefined ? {} : { accountHealthCacheTtlSeconds }),
    ...(incomingEventRetentionDays === undefined ? {} : { incomingEventRetentionDays }),
    ...(launchFreeze === undefined ? {} : { launchFreeze }),
    ...(ingestPause === undefined ? {} : { ingestPause }),
    ...(readOnlyMode === undefined ? {} : { readOnlyMode }),
    ...(sendGlobalRateLimitPerMin === undefined ? {} : { sendGlobalRateLimitPerMin })
  };
}

function parseOptionalNonEmptyString(name: string, raw: string | undefined, issues: string[]): string | undefined {
  if (raw === undefined) {
    return undefined;
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    issues.push(`${name} must be a non-empty string when provided`);
    return undefined;
  }

  return trimmed;
}

function parseOptionalDatabaseUrl(raw: string | undefined, issues: string[]): string | undefined {
  if (raw === undefined) {
    return undefined;
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    issues.push("DATABASE_URL must be a non-empty URL when provided");
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    issues.push("DATABASE_URL must be a valid URL when provided");
    return undefined;
  }

  if (!POSTGRES_PROTOCOLS.has(parsed.protocol)) {
    issues.push('DATABASE_URL must use "postgres" or "postgresql" protocol when provided');
    return undefined;
  }

  return trimmed;
}

function parseServiceName(
  name: string,
  raw: string | undefined,
  issues: string[],
  defaultValue: string
): string {
  if (raw === undefined) {
    return defaultValue;
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    issues.push(`${name} must be non-empty when provided`);
    return defaultValue;
  }

  if (!SERVICE_NAME_PATTERN.test(trimmed)) {
    issues.push(`${name} must match ${SERVICE_NAME_PATTERN.toString()}`);
    return defaultValue;
  }

  return trimmed;
}

function parseEnumValue<T extends string>(
  name: string,
  raw: string | undefined,
  allowedValues: readonly T[],
  issues: string[],
  options: { defaultValue: T }
): T {
  if (raw === undefined) {
    return options.defaultValue;
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    issues.push(`${name} must be one of: ${allowedValues.join(", ")}`);
    return options.defaultValue;
  }

  if (!allowedValues.includes(trimmed as T)) {
    issues.push(`${name} must be one of: ${allowedValues.join(", ")}`);
    return options.defaultValue;
  }

  return trimmed as T;
}

function parseInteger(
  name: string,
  raw: string | undefined,
  issues: string[],
  options: { defaultValue: number } & Partial<Range>
): number {
  if (raw === undefined) {
    return options.defaultValue;
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    issues.push(`${name} must be an integer`);
    return options.defaultValue;
  }

  if (!/^-?\d+$/.test(trimmed)) {
    issues.push(`${name} must be an integer`);
    return options.defaultValue;
  }

  const parsed = Number.parseInt(trimmed, 10);

  if (options.min !== undefined && parsed < options.min) {
    issues.push(`${name} must be >= ${options.min}`);
  }

  if (options.max !== undefined && parsed > options.max) {
    issues.push(`${name} must be <= ${options.max}`);
  }

  return parsed;
}

function parseOptionalInteger(
  name: string,
  raw: string | undefined,
  issues: string[],
  range: Partial<Range>
): number | undefined {
  if (raw === undefined) {
    return undefined;
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    issues.push(`${name} must be an integer when provided`);
    return undefined;
  }

  if (!/^-?\d+$/.test(trimmed)) {
    issues.push(`${name} must be an integer when provided`);
    return undefined;
  }

  const parsed = Number.parseInt(trimmed, 10);

  if (range.min !== undefined && parsed < range.min) {
    issues.push(`${name} must be >= ${range.min}`);
    return undefined;
  }

  if (range.max !== undefined && parsed > range.max) {
    issues.push(`${name} must be <= ${range.max}`);
    return undefined;
  }

  return parsed;
}

function parseOptionalBoolean(name: string, raw: string | undefined, issues: string[]): boolean | undefined {
  if (raw === undefined) {
    return undefined;
  }

  const trimmed = raw.trim();
  if (trimmed === "true") {
    return true;
  }

  if (trimmed === "false") {
    return false;
  }

  issues.push(`${name} must be "true" or "false" when provided`);
  return undefined;
}
