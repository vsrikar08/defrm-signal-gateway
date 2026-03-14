import { sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";

import {
  SignalRuntimeRpcError,
  type RuntimeTextRecipient,
  type SignalRuntimeClient
} from "../clients/signal-runtime-client.js";
import type { GatewayDb } from "../db/client.js";
import { DrizzleOutboundMessageRepository } from "../db/repositories/outbound-message-repository.js";
import type { AccountRepository, OutboundMessageRepository } from "../db/repositories/contracts.js";
import type { OutboundMessage } from "../db/schema.js";
import type { InMemoryMetricsRegistry } from "./metrics.js";

export interface SendTextRequest {
  tenantId: string;
  accountId: string;
  clientMessageId: string;
  text: string;
  recipient: RuntimeTextRecipient;
}

export interface AcceptedSendResult {
  messageId: string;
  clientMessageId: string;
  status: "accepted";
  submittedAt: Date;
}

export interface OutboundMessageLockRunner {
  runWithSendLocks<T>(
    input: { tenantId: string; clientMessageId: string; accountId: string },
    operation: (outboundMessageRepository: OutboundMessageRepository) => Promise<T>
  ): Promise<T>;
}

interface OutboundMessageServiceOptions {
  accountRepository: AccountRepository;
  outboundMessageRepository: OutboundMessageRepository;
  signalRuntimeClient: SignalRuntimeClient;
  lockRunner: OutboundMessageLockRunner;
  logger?: FastifyBaseLogger;
  metricsRegistry?: InMemoryMetricsRegistry;
}

export class OutboundMessageAccountNotFoundError extends Error {
  constructor(message = "Account not found.") {
    super(message);
    this.name = "OutboundMessageAccountNotFoundError";
  }
}

export class OutboundMessageAccountNotConnectedError extends Error {
  constructor(message = "Account is not connected.") {
    super(message);
    this.name = "OutboundMessageAccountNotConnectedError";
  }
}

export class OutboundMessageIdempotencyConflictError extends Error {
  constructor(message = "clientMessageId is already bound to a different request.") {
    super(message);
    this.name = "OutboundMessageIdempotencyConflictError";
  }
}

export class OutboundMessageRuntimeUnavailableError extends Error {
  constructor(message = "Signal runtime unavailable.", options?: { cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "OutboundMessageRuntimeUnavailableError";
  }
}

export class OutboundMessageService {
  private readonly accountRepository: AccountRepository;
  private readonly outboundMessageRepository: OutboundMessageRepository;
  private readonly signalRuntimeClient: SignalRuntimeClient;
  private readonly lockRunner: OutboundMessageLockRunner;
  private logger: FastifyBaseLogger | undefined;
  private readonly metricsRegistry: InMemoryMetricsRegistry | undefined;

  constructor(options: OutboundMessageServiceOptions) {
    this.accountRepository = options.accountRepository;
    this.outboundMessageRepository = options.outboundMessageRepository;
    this.signalRuntimeClient = options.signalRuntimeClient;
    this.lockRunner = options.lockRunner;
    this.logger = options.logger;
    this.metricsRegistry = options.metricsRegistry;
  }

  setLogger(logger: FastifyBaseLogger): void {
    this.logger = logger;
  }

  async sendText(input: SendTextRequest): Promise<AcceptedSendResult> {
    const existing = await this.outboundMessageRepository.findByTenantAndClientMessageId(
      input.tenantId,
      input.clientMessageId
    );
    if (existing !== null) {
      return this.resolveExistingMessage(existing, input);
    }

    const account = await this.accountRepository.findByTenantAndId(input.tenantId, input.accountId);
    if (account === null) {
      throw new OutboundMessageAccountNotFoundError();
    }

    if (account.healthState !== "connected") {
      throw new OutboundMessageAccountNotConnectedError();
    }

    return this.lockRunner.runWithSendLocks(
      {
        tenantId: input.tenantId,
        clientMessageId: input.clientMessageId,
        accountId: input.accountId
      },
      async (lockedOutboundMessageRepository) => {
        const lockedExisting = await lockedOutboundMessageRepository.findByTenantAndClientMessageId(
          input.tenantId,
          input.clientMessageId
        );
        if (lockedExisting !== null) {
          return this.resolveExistingMessage(lockedExisting, input);
        }

        let runtimeResult: { runtimeTimestampMs?: number; runtimeReceipt?: string };
        try {
          runtimeResult = await this.signalRuntimeClient.sendText({
            accountE164: account.e164,
            text: input.text,
            recipient: input.recipient
          });
        } catch (error) {
          this.metricsRegistry?.increment("send.runtime_failed");
          this.logger?.error(
            {
              event: "send.runtime_failed",
              tenantId: input.tenantId,
              accountId: input.accountId,
              clientMessageId: input.clientMessageId,
              recipientType: input.recipient.type,
              err: error
            },
            "Outbound send failed because the signal runtime was unavailable."
          );
          if (error instanceof SignalRuntimeRpcError) {
            throw new OutboundMessageRuntimeUnavailableError("Signal runtime unavailable.", { cause: error });
          }

          throw new OutboundMessageRuntimeUnavailableError("Signal runtime unavailable.", { cause: error });
        }

        const created = await lockedOutboundMessageRepository.create({
          tenantId: input.tenantId,
          accountId: input.accountId,
          clientMessageId: input.clientMessageId,
          recipientType: input.recipient.type,
          recipientE164: input.recipient.type === "e164" ? input.recipient.e164 : null,
          recipientGroupId: input.recipient.type === "group" ? input.recipient.groupId : null,
          textBody: input.text,
          runtimeReceipt: runtimeResult.runtimeReceipt ?? null,
          runtimeTimestampMs: runtimeResult.runtimeTimestampMs ?? null
        });

        this.metricsRegistry?.increment("send.accepted");
        this.logger?.info(
          {
            event: "send.accepted",
            tenantId: input.tenantId,
            accountId: input.accountId,
            clientMessageId: input.clientMessageId,
            recipientType: input.recipient.type,
            messageId: created.id,
            runtimeReceipt: created.runtimeReceipt
          },
          "Outbound send accepted."
        );
        return toAcceptedSendResult(created);
      }
    );
  }

  private resolveExistingMessage(existing: OutboundMessage, input: SendTextRequest): AcceptedSendResult {
    if (!matchesSendRequest(existing, input)) {
      throw new OutboundMessageIdempotencyConflictError();
    }

    this.logIdempotentReplay(existing, input);
    return toAcceptedSendResult(existing);
  }

  private logIdempotentReplay(existing: OutboundMessage, input: SendTextRequest): void {
    this.logger?.info(
      {
        event: "send.idempotent_replay",
        tenantId: input.tenantId,
        accountId: existing.accountId,
        clientMessageId: input.clientMessageId,
        recipientType: existing.recipientType,
        messageId: existing.id
      },
      "Outbound send returned an existing accepted message."
    );
  }
}

export function createPostgresOutboundMessageLockRunner(db: GatewayDb): OutboundMessageLockRunner {
  return {
    runWithSendLocks: async (input, operation) =>
      db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${buildClientMessageLockKey(input.tenantId, input.clientMessageId)}))`
        );
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${buildAccountLockKey(input.accountId)}))`);

        return operation(new DrizzleOutboundMessageRepository(tx));
      })
  };
}

function buildClientMessageLockKey(tenantId: string, clientMessageId: string): string {
  return `tenant:${tenantId}:client-message:${clientMessageId}`;
}

function buildAccountLockKey(accountId: string): string {
  return `account:${accountId}`;
}

export function matchesSendRequest(existing: OutboundMessage, input: SendTextRequest): boolean {
  if (existing.accountId !== input.accountId || existing.clientMessageId !== input.clientMessageId) {
    return false;
  }

  if (existing.textBody !== input.text || existing.recipientType !== input.recipient.type) {
    return false;
  }

  if (input.recipient.type === "e164") {
    return existing.recipientE164 === input.recipient.e164 && existing.recipientGroupId === null;
  }

  return existing.recipientGroupId === input.recipient.groupId && existing.recipientE164 === null;
}

function toAcceptedSendResult(message: OutboundMessage): AcceptedSendResult {
  return {
    messageId: message.id,
    clientMessageId: message.clientMessageId,
    status: "accepted",
    submittedAt: message.createdAt
  };
}
