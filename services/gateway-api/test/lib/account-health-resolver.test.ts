import { randomUUID } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import type { SignalRuntimeClient } from "../../src/clients/signal-runtime-client.js";
import { SignalRuntimeAccountProbeUnavailableError } from "../../src/clients/signal-runtime-client.js";
import { AccountHealthResolver } from "../../src/lib/account-health-resolver.js";
import type { AccountRepository } from "../../src/db/repositories/contracts.js";
import type { Account } from "../../src/db/schema.js";

describe("AccountHealthResolver", () => {
  it("returns cached health without probing when TTL is fresh", async () => {
    const probeAccount = vi.fn<SignalRuntimeClient["probeAccount"]>(async () => ({ health: "connected" }));
    const accountRepository = createRepository();
    const now = new Date("2026-03-05T03:00:00.000Z");
    const account = createAccount({
      healthState: "relink_required",
      lastHealthCheckedAt: new Date("2026-03-05T02:59:45.000Z")
    });
    const resolver = new AccountHealthResolver({
      accountRepository,
      signalRuntimeClient: createRuntimeClient(probeAccount),
      ttlSeconds: 30,
      now: () => now
    });

    const result = await resolver.resolveAccounts([account]);

    expect(result).toEqual([
      {
        accountId: account.id,
        e164: account.e164,
        health: "relink_required",
        lastHealthCheckedAt: "2026-03-05T02:59:45.000Z"
      }
    ]);
    expect(probeAccount).not.toHaveBeenCalled();
  });

  it("probes stale accounts and persists refreshed snapshots", async () => {
    const probeAccount = vi.fn<SignalRuntimeClient["probeAccount"]>(async () => ({
      health: "connected"
    }));
    const accountRepository = createRepository();
    const now = new Date("2026-03-05T03:00:00.000Z");
    const account = createAccount();
    const resolver = new AccountHealthResolver({
      accountRepository,
      signalRuntimeClient: createRuntimeClient(probeAccount),
      ttlSeconds: 30,
      now: () => now
    });

    const result = await resolver.resolveAccounts([account]);

    expect(result).toEqual([
      {
        accountId: account.id,
        e164: account.e164,
        health: "connected",
        lastHealthCheckedAt: "2026-03-05T03:00:00.000Z"
      }
    ]);
    expect(accountRepository.updateHealthSnapshot).toHaveBeenCalledWith({
      accountId: account.id,
      healthState: "connected",
      checkedAt: now,
      errorMessage: null
    });
  });

  it("surfaces relink-required probe results", async () => {
    const probeAccount = vi.fn<SignalRuntimeClient["probeAccount"]>(async () => ({
      health: "relink_required",
      errorMessage: "account not registered"
    }));
    const accountRepository = createRepository();
    const now = new Date("2026-03-05T03:00:00.000Z");
    const account = createAccount();
    const resolver = new AccountHealthResolver({
      accountRepository,
      signalRuntimeClient: createRuntimeClient(probeAccount),
      ttlSeconds: 30,
      now: () => now
    });

    const result = await resolver.resolveAccounts([account]);

    expect(result[0]).toEqual({
      accountId: account.id,
      e164: account.e164,
      health: "relink_required",
      lastHealthCheckedAt: "2026-03-05T03:00:00.000Z"
    });
  });

  it("short-circuits later stale probes when runtime is unavailable", async () => {
    const probeAccount = vi
      .fn<SignalRuntimeClient["probeAccount"]>()
      .mockRejectedValueOnce(new SignalRuntimeAccountProbeUnavailableError("runtime unavailable"));
    const accountRepository = createRepository();
    const resolver = new AccountHealthResolver({
      accountRepository,
      signalRuntimeClient: createRuntimeClient(probeAccount),
      ttlSeconds: 30,
      now: () => new Date("2026-03-05T03:00:00.000Z")
    });
    const accounts = [
      createAccount({ e164: "+14155550001", healthState: "connected" }),
      createAccount({ e164: "+14155550002", healthState: "degraded" })
    ];

    const result = await resolver.resolveAccounts(accounts);

    expect(result).toEqual([
      {
        accountId: accounts[0]!.id,
        e164: "+14155550001",
        health: "connected",
        lastHealthCheckedAt: null
      },
      {
        accountId: accounts[1]!.id,
        e164: "+14155550002",
        health: "degraded",
        lastHealthCheckedAt: null
      }
    ]);
    expect(probeAccount).toHaveBeenCalledTimes(1);
    expect(accountRepository.updateHealthSnapshot).not.toHaveBeenCalled();
  });

  it("returns computed data even when snapshot persistence fails", async () => {
    const probeAccount = vi.fn<SignalRuntimeClient["probeAccount"]>(async () => ({
      health: "degraded",
      errorMessage: "temporary error"
    }));
    const updateHealthSnapshot = vi.fn<AccountRepository["updateHealthSnapshot"]>(async () => {
      throw new Error("write failed");
    });
    const onPersistError = vi.fn();
    const account = createAccount();
    const resolver = new AccountHealthResolver({
      accountRepository: {
        ...createRepository(),
        updateHealthSnapshot
      },
      signalRuntimeClient: createRuntimeClient(probeAccount),
      ttlSeconds: 30,
      now: () => new Date("2026-03-05T03:00:00.000Z"),
      onPersistError
    });

    const result = await resolver.resolveAccounts([account]);

    expect(result[0]).toEqual({
      accountId: account.id,
      e164: account.e164,
      health: "degraded",
      lastHealthCheckedAt: "2026-03-05T03:00:00.000Z"
    });
    expect(onPersistError).toHaveBeenCalledWith({
      accountId: account.id,
      error: expect.any(Error)
    });
  });
});

function createRuntimeClient(
  probeAccount: ReturnType<typeof vi.fn<SignalRuntimeClient["probeAccount"]>>
): SignalRuntimeClient {
  return {
    check: async () => ({ ok: true, latencyMs: 1 }),
    startLink: async () => ({ deviceLinkUri: "unused" }),
    finishLink: async () => ({ e164: "+14155550000" }),
    probeAccount,
    sendText: async () => ({}),
    consumeEvents: () => ({
      close: () => {},
      done: Promise.resolve()
    })
  };
}

function createRepository(): {
  updateHealthSnapshot: ReturnType<typeof vi.fn<AccountRepository["updateHealthSnapshot"]>>;
} & AccountRepository {
  const updateHealthSnapshot = vi.fn<AccountRepository["updateHealthSnapshot"]>(async (input) => ({
    ...createAccount({ id: input.accountId, e164: "+14155550000" }),
    id: input.accountId,
    healthState: input.healthState,
    lastHealthCheckedAt: input.checkedAt,
    lastHealthError: input.errorMessage ?? null,
    updatedAt: input.checkedAt
  }));

  return {
    create: async () => {
      throw new Error("not implemented");
    },
    upsertLinkedAccount: async () => {
      throw new Error("not implemented");
    },
    findByTenantAndId: async () => null,
    findByTenantAndE164: async () => null,
    findByTenantAndLinkSessionId: async () => null,
    findUniqueByRuntimeAccountHandle: async () => null,
    listDuplicateRuntimeAccountHandles: async () => [],
    listByTenant: async () => [],
    updateHealthSnapshot
  };
}

function createAccount(overrides: Partial<Account> = {}): Account {
  const createdAt = new Date("2026-03-05T02:30:00.000Z");
  return {
    id: overrides.id ?? randomUUID(),
    tenantId: overrides.tenantId ?? "tenant-a",
    e164: overrides.e164 ?? "+14155550000",
    externalAccountRef: overrides.externalAccountRef ?? null,
    linkSessionId: overrides.linkSessionId ?? null,
    healthState: overrides.healthState ?? "degraded",
    lastHealthCheckedAt: overrides.lastHealthCheckedAt ?? null,
    lastHealthError: overrides.lastHealthError ?? null,
    createdAt: overrides.createdAt ?? createdAt,
    updatedAt: overrides.updatedAt ?? createdAt
  };
}
