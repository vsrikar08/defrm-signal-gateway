import type { FastifyPluginAsync } from "fastify";

import type { AccountRepository } from "../db/repositories/contracts.js";
import { AccountHealthResolver, type ResolvedAccountListItem } from "../lib/account-health-resolver.js";

interface V1AccountsRouteOptions {
  accountRepository: AccountRepository;
  accountHealthResolver: AccountHealthResolver;
}

interface AccountsResponse {
  accounts: ResolvedAccountListItem[];
}

const v1AccountsRoute: FastifyPluginAsync<V1AccountsRouteOptions> = async (app, options) => {
  app.get<{ Reply: AccountsResponse }>("/accounts", async (request) => {
    if (request.authContext === null) {
      throw new Error("auth context missing for /v1/accounts");
    }

    const tenantAccounts = await options.accountRepository.listByTenant(request.authContext.tenantId);
    const accounts = await options.accountHealthResolver.resolveAccounts(tenantAccounts);

    return { accounts };
  });
};

export default v1AccountsRoute;
