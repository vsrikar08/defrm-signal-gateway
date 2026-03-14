export type AuthErrorCode = "AUTH_INVALID_KEY" | "AUTH_REVOKED_KEY";

export class AuthError extends Error {
  readonly code: AuthErrorCode;

  constructor(code: AuthErrorCode, message: string) {
    super(message);
    this.name = "AuthError";
    this.code = code;
  }
}

export class TenantScopeViolationError extends Error {
  readonly code = "TENANT_SCOPE_VIOLATION";

  constructor() {
    super("Resource does not belong to the authenticated tenant.");
    this.name = "TenantScopeViolationError";
  }
}
