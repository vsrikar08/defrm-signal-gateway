import type { SignalRuntimeClient } from "../clients/signal-runtime-client.js";
import type { AccountHealthState, AccountRepository } from "../db/repositories/contracts.js";
import type { Account } from "../db/schema.js";

const DEFAULT_ACCOUNT_HEALTH_CACHE_TTL_SECONDS = 30;

export interface ResolvedAccountListItem {
  accountId: string;
  e164: string;
  health: AccountHealthState;
  lastHealthCheckedAt: string | null;
}

interface AccountHealthResolverOptions {
  accountRepository: AccountRepository;
  signalRuntimeClient: SignalRuntimeClient;
  ttlSeconds?: number;
  now?: () => Date;
  onPersistError?: (input: { accountId: string; error: unknown }) => void;
}

export class AccountHealthResolver {
  private readonly accountRepository: AccountRepository;
  private readonly signalRuntimeClient: SignalRuntimeClient;
  private readonly ttlMs: number;
  private readonly now: () => Date;
  private readonly onPersistError: ((input: { accountId: string; error: unknown }) => void) | undefined;

  constructor(options: AccountHealthResolverOptions) {
    this.accountRepository = options.accountRepository;
    this.signalRuntimeClient = options.signalRuntimeClient;
    this.ttlMs = (options.ttlSeconds ?? DEFAULT_ACCOUNT_HEALTH_CACHE_TTL_SECONDS) * 1000;
    this.now = options.now ?? (() => new Date());
    this.onPersistError = options.onPersistError;
  }

  async resolveAccounts(accounts: Account[]): Promise<ResolvedAccountListItem[]> {
    const currentTime = this.now();
    let runtimeUnavailable = false;

    const resolved: ResolvedAccountListItem[] = [];
    for (const account of accounts) {
      if (isFresh(account, currentTime, this.ttlMs)) {
        resolved.push(toResponseItem(account));
        continue;
      }

      if (runtimeUnavailable) {
        resolved.push(toResponseItem(account, account.healthState as AccountHealthState));
        continue;
      }

      try {
        const probe = await this.signalRuntimeClient.probeAccount({ e164: account.e164 });
        const checkedAt = this.now();
        const updatedAccount = await this.persistSnapshot(account, {
          healthState: probe.health,
          checkedAt,
          errorMessage: probe.errorMessage ?? null
        });

        resolved.push(toResponseItem(updatedAccount));
      } catch (error) {
        runtimeUnavailable = isRuntimeUnavailableError(error);
        resolved.push(toResponseItem(account, account.healthState as AccountHealthState));
      }
    }

    return resolved;
  }

  private async persistSnapshot(
    account: Account,
    input: {
      healthState: AccountHealthState;
      checkedAt: Date;
      errorMessage: string | null;
    }
  ): Promise<Account> {
    try {
      const updated = await this.accountRepository.updateHealthSnapshot({
        accountId: account.id,
        healthState: input.healthState,
        checkedAt: input.checkedAt,
        errorMessage: input.errorMessage
      });

      if (updated !== null) {
        return updated;
      }
    } catch (error) {
      this.onPersistError?.({ accountId: account.id, error });
    }

    return {
      ...account,
      healthState: input.healthState,
      lastHealthCheckedAt: input.checkedAt,
      lastHealthError: input.errorMessage,
      updatedAt: input.checkedAt
    };
  }
}

function isFresh(account: Account, currentTime: Date, ttlMs: number): boolean {
  if (account.lastHealthCheckedAt === null) {
    return false;
  }

  return currentTime.getTime() - account.lastHealthCheckedAt.getTime() < ttlMs;
}

function toResponseItem(
  account: Account,
  fallbackHealth?: AccountHealthState
): ResolvedAccountListItem {
  return {
    accountId: account.id,
    e164: account.e164,
    health: (fallbackHealth ?? account.healthState) as AccountHealthState,
    lastHealthCheckedAt: account.lastHealthCheckedAt?.toISOString() ?? null
  };
}

function isRuntimeUnavailableError(error: unknown): boolean {
  return error instanceof Error && error.name === "SignalRuntimeAccountProbeUnavailableError";
}
