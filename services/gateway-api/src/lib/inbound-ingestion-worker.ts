import type { FastifyBaseLogger } from "fastify";

import type { SignalRuntimeClient, SignalRuntimeStreamEvent } from "../clients/signal-runtime-client.js";
import type { AccountRepository, IncomingEventRepository } from "../db/repositories/contracts.js";
import {
  RuntimeEventNormalizationError,
  normalizeRuntimeEvent
} from "./runtime-event-normalizer.js";

interface InboundIngestionWorkerOptions {
  signalRuntimeClient: SignalRuntimeClient;
  accountRepository: AccountRepository;
  incomingEventRepository: IncomingEventRepository;
  logger: FastifyBaseLogger;
}

export class InboundIngestionWorker {
  private readonly signalRuntimeClient: SignalRuntimeClient;
  private readonly accountRepository: AccountRepository;
  private readonly incomingEventRepository: IncomingEventRepository;
  private readonly logger: FastifyBaseLogger;
  private consumeHandle: ReturnType<SignalRuntimeClient["consumeEvents"]> | null = null;
  private startPromise: Promise<void> | null = null;
  private running = false;
  private stopped = false;

  constructor(options: InboundIngestionWorkerOptions) {
    this.signalRuntimeClient = options.signalRuntimeClient;
    this.accountRepository = options.accountRepository;
    this.incomingEventRepository = options.incomingEventRepository;
    this.logger = options.logger;
  }

  async start(): Promise<void> {
    if (this.running) {
      return;
    }

    if (this.startPromise !== null) {
      return this.startPromise;
    }

    this.startPromise = this.startInternal();
    try {
      await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.running = false;

    const handle = this.consumeHandle;
    this.consumeHandle = null;
    if (handle === null) {
      return;
    }

    handle.close();
    await handle.done;
  }

  private async startInternal(): Promise<void> {
    const duplicateHandles = await this.accountRepository.listDuplicateRuntimeAccountHandles();
    if (duplicateHandles.length > 0) {
      this.logger.warn(
        {
          event: "ingest.start_blocked_duplicate_accounts",
          duplicateHandles
        },
        "Inbound ingestion blocked by duplicate runtime account handles."
      );
      return;
    }

    if (this.stopped) {
      return;
    }

    const handle = this.signalRuntimeClient.consumeEvents({
      onEvent: async (event) => {
        await this.handleRuntimeEvent(event);
      },
      onReconnectAttempt: async ({ attempt, delayMs, error }) => {
        this.logger.warn(
          {
            event: "ingest.reconnect_attempt",
            attempt,
            delayMs,
            err: error
          },
          "Inbound ingestion reconnect scheduled."
        );
      }
    });

    this.consumeHandle = handle;
    this.running = true;
    this.logger.info({ event: "ingest.started" }, "Inbound ingestion worker started.");

    void handle.done.finally(() => {
      if (this.consumeHandle === handle) {
        this.consumeHandle = null;
      }
      this.running = false;
    });
  }

  private async handleRuntimeEvent(event: SignalRuntimeStreamEvent): Promise<void> {
    try {
      const normalized = normalizeRuntimeEvent(event);
      this.logger.info(
        {
          event: "ingest.event_received",
          ingestEventType: normalized.eventType,
          eventId: normalized.eventId,
          runtimeAccountHandle: normalized.runtimeAccountHandle
        },
        "Inbound runtime event received."
      );

      if (normalized.runtimeAccountHandle === undefined) {
        this.logger.warn(
          {
            event: "ingest.event_skipped_malformed",
            ingestEventType: normalized.eventType,
            eventId: normalized.eventId
          },
          "Inbound runtime event missing runtime account handle."
        );
        return;
      }

      const account = await this.accountRepository.findUniqueByRuntimeAccountHandle(normalized.runtimeAccountHandle);
      if (account === null) {
        this.logger.warn(
          {
            event: "ingest.event_skipped_unknown_account",
            ingestEventType: normalized.eventType,
            eventId: normalized.eventId,
            runtimeAccountHandle: normalized.runtimeAccountHandle
          },
          "Inbound runtime event could not be mapped to a linked account."
        );
        return;
      }

      const created = await this.incomingEventRepository.insertIfAbsent({
        eventId: normalized.eventId,
        tenantId: account.tenantId,
        accountId: account.id,
        eventType: normalized.eventType,
        receivedAt: normalized.receivedAt,
        payloadJson: normalized.payload
      });

      if (created === null) {
        this.logger.info(
          {
            event: "ingest.event_deduped",
            ingestEventType: normalized.eventType,
            eventId: normalized.eventId,
            tenantId: account.tenantId,
            accountId: account.id
          },
          "Inbound runtime event was already persisted."
        );
        return;
      }

      this.logger.info(
        {
          event: "ingest.event_persisted",
          ingestEventType: created.eventType,
          eventId: created.eventId,
          tenantId: created.tenantId,
          accountId: created.accountId,
          cursorSeq: created.cursorSeq.toString()
        },
        "Inbound runtime event persisted."
      );
    } catch (error) {
      if (error instanceof RuntimeEventNormalizationError) {
        this.logger.warn(
          {
            event: "ingest.event_skipped_malformed",
            err: error
          },
          "Inbound runtime event normalization failed."
        );
        return;
      }

      this.logger.warn(
        {
          event: "ingest.event_skipped_malformed",
          err: error
        },
        "Inbound runtime event handling failed."
      );
    }
  }
}
