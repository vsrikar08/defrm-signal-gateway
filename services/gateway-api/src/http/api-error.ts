export type ApiErrorCode =
  | "VALIDATION_ERROR"
  | "EVENT_CURSOR_INVALID"
  | "EVENT_LIMIT_INVALID"
  | "RUNTIME_UNAVAILABLE"
  | "ACCOUNT_NOT_FOUND"
  | "ACCOUNT_NOT_CONNECTED"
  | "MESSAGE_IDEMPOTENCY_CONFLICT"
  | "LINK_SESSION_AWAITING_SCAN"
  | "LINK_SESSION_STATE_LOST"
  | "LINK_SESSION_NOT_FOUND"
  | "LINK_SESSION_EXPIRED"
  | "LINK_SESSION_NOT_PENDING";

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly statusCode: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: ApiErrorCode,
    statusCode: number,
    message: string,
    options?: { cause?: unknown; details?: Record<string, unknown> }
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ApiError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = options?.details;
  }
}
