import type { FastifyServerOptions } from "fastify";

const DEFAULT_REDACTED_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  "req.headers[\"set-cookie\"]",
  "res.headers[\"set-cookie\"]"
] as const;

type NodeEnv = "development" | "test" | "production";

interface BuildLoggerOptionsInput {
  serviceName: "gateway-api";
  nodeEnv: NodeEnv;
  stream?: { write(message: string): void };
}

export function buildLoggerOptions(
  input: BuildLoggerOptionsInput
): Exclude<FastifyServerOptions["logger"], boolean | undefined> {
  return {
    level: input.nodeEnv === "development" ? "debug" : "info",
    base: {
      service: input.serviceName,
      env: input.nodeEnv
    },
    redact: {
      paths: [...DEFAULT_REDACTED_PATHS],
      censor: "[REDACTED]"
    },
    ...(input.stream === undefined ? {} : { stream: input.stream })
  };
}

export function logBootstrapFailure(
  error: unknown,
  context: {
    serviceName: "gateway-api";
    event: "startup.config_invalid" | "startup.failed";
  }
): void {
  const payload = {
    level: "error",
    service: context.serviceName,
    event: context.event,
    timestamp: new Date().toISOString(),
    error: serializeError(error)
  };

  process.stderr.write(`${JSON.stringify(payload)}\n`);
}

function serializeError(error: unknown): { name: string; message: string; stack?: string } {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      ...(error.stack === undefined ? {} : { stack: error.stack })
    };
  }

  return {
    name: "UnknownError",
    message: typeof error === "string" ? error : "Unknown error"
  };
}

export const REDACTED_LOG_PATHS = DEFAULT_REDACTED_PATHS;
