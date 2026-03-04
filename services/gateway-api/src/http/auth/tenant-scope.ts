import type { AuthContext } from "./types.js";
import { TenantScopeViolationError } from "./errors.js";

export function assertTenantScope(authContext: AuthContext, resourceTenantId: string): void {
  if (authContext.tenantId !== resourceTenantId) {
    throw new TenantScopeViolationError();
  }
}
