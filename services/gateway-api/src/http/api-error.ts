export type ApiErrorCode =
  | "VALIDATION_ERROR"
  | "RUNTIME_UNAVAILABLE"
  | "LINK_SESSION_NOT_FOUND"
  | "LINK_SESSION_EXPIRED"
  | "LINK_SESSION_NOT_PENDING";

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly statusCode: number;

  constructor(code: ApiErrorCode, statusCode: number, message: string, options?: { cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ApiError";
    this.code = code;
    this.statusCode = statusCode;
  }
}
