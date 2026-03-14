import type { FastifyBaseLogger } from "fastify";

import type { SignalRuntimeClient, SignalRuntimeStreamEvent } from "../clients/signal-runtime-client.js";
import type { AccountRepository, IncomingEventRepository } from "../db/repositories/contracts.js";
import type { InMemoryMetricsRegistry } from "./metrics.js";
import type { ReadinessCheck } from "./readiness.js";
import {
  RuntimeEventNormalizationError,
  normalizeRuntimeEvent
} from "./runtime-event-normalizer.js";

type IngestStreamStatus = "connecting" | "connected" | "degraded";

interface IngestReconnectAttemptSnapshot {
  attempt: number;
  delayMs: number;
  at: Date;
}

export interface InboundIngestionWorkerStatusSnapshot {
  status: IngestStreamStatus;
  lastConnectedAt: Date | null;
  lastErrorMessage?: string;
  lastReconnectAttempt?: IngestReconnectAttemptSnapshot;
}

interface InboundIngestionWorkerOptions {
  signalRuntimeClient: SignalRuntimeClient;
  accountRepository: AccountRepository;
  incomingEventRepository: IncomingEventRepository;
  logger?: FastifyBaseLogger;
  metricsRegistry?: InMemoryMetricsRegistry;
}

export class InboundIngestionWorker {
  private readonly signalRuntimeClient: SignalRuntimeClient;
  private readonly accountRepository: AccountRepository;
  private readonly incomingEventRepository: IncomingEventRepository;
  private logger: FastifyBaseLogger | undefined;
  private readonly metricsRegistry: InMemoryMetricsRegistry | undefined;
  private consumeHandle: ReturnType<SignalRuntimeClient["consumeEvents"]> | null = null;
  private startPromise: Promise<void> | null = null;
  private running = false;
  private stopped = false;
  private status: IngestStreamStatus = "degraded";
  private lastConnectedAt: Date | null = null;
  private lastErrorMessage: string | undefined;
  private lastReconnectAttempt: IngestReconnectAttemptSnapshot | undefined;

  constructor(options: InboundIngestionWorkerOptions) {
    this.signalRuntimeClient = options.signalRuntimeClient;
    this.accountRepository = options.accountRepository;
    this.incomingEventRepository = options.incomingEventRepository;
    this.logger = options.logger;
    this.metricsRegistry = options.metricsRegistry;
  }

  setLogger(logger: FastifyBaseLogger): void {
    this.logger = logger;
  }

  markPaused(): void {
    this.running = false;
    this.setDegradedState("Inbound ingestion startup is paused by configuration.");
  }

  getStatusSnapshot(): InboundIngestionWorkerStatusSnapshot {
    return {
      status: this.status,
      lastConnectedAt: this.lastConnectedAt,
      ...(this.lastErrorMessage === undefined ? {} : { lastErrorMessage: this.lastErrorMessage }),
      ...(this.lastReconnectAttempt === undefined ? {} : { lastReconnectAttempt: this.lastReconnectAttempt })
    };
  }

  createReadinessCheck(): ReadinessCheck {
    return {
      name: "ingest-stream",
      critical: false,
      run: async () => {
        const snapshot = this.getStatusSnapshot();
        if (snapshot.status === "connected") {
          return {
            status: "up",
            ...(snapshot.lastConnectedAt === null
              ? {}
              : { message: `last connected at ${snapshot.lastConnectedAt.toISOString()}` })
          };
        }

        return {
          status: "degraded",
          message: buildReadinessMessage(snapshot)
        };
      }
    };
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
    this.setDegradedState("Inbound ingestion worker stopped.");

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
      this.setDegradedState(`Duplicate runtime account handles detected: ${duplicateHandles.join(", ")}`);
      this.logger?.warn(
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

    this.setConnectingState();
    const handle = this.signalRuntimeClient.consumeEvents({
      onConnected: async () => {
        this.setConnectedState();
      },
      onEvent: async (event) => {
        await this.handleRuntimeEvent(event);
      },
      onReconnectAttempt: async ({ attempt, delayMs, error }) => {
        this.setDegradedState(error.message, {
          attempt,
          delayMs,
          at: new Date()
        });
        this.logger?.warn(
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
    this.logger?.info({ event: "ingest.started" }, "Inbound ingestion worker started.");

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
      this.metricsRegistry?.increment("ingest.events_received");
      this.logger?.info(
        {
          event: "ingest.event_received",
          ingestEventType: normalized.eventType,
          eventId: normalized.eventId,
          runtimeAccountHandle: normalized.runtimeAccountHandle
        },
        "Inbound runtime event received."
      );

      if (normalized.runtimeAccountHandle === undefined) {
        this.logger?.warn(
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
        this.logger?.warn(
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
        this.metricsRegistry?.increment("ingest.events_deduped");
        this.logger?.info(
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

      this.logger?.info(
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
        this.logger?.warn(
          {
            event: "ingest.event_skipped_malformed",
            err: error
          },
          "Inbound runtime event normalization failed."
        );
        return;
      }

      this.logger?.warn(
        {
          event: "ingest.event_skipped_malformed",
          err: error
        },
        "Inbound runtime event handling failed."
      );
    }
  }

  private setConnectingState(): void {
    this.status = "connecting";
    this.lastErrorMessage = "Waiting for ingest stream connection.";
  }

  private setConnectedState(): void {
    this.status = "connected";
    this.lastConnectedAt = new Date();
    this.lastErrorMessage = undefined;
  }

  private setDegradedState(message: string, reconnectAttempt?: IngestReconnectAttemptSnapshot): void {
    this.status = "degraded";
    this.lastErrorMessage = message;
    if (reconnectAttempt !== undefined) {
      this.lastReconnectAttempt = reconnectAttempt;
    }
  }
}

function buildReadinessMessage(snapshot: InboundIngestionWorkerStatusSnapshot): string {
  if (snapshot.status === "connecting") {
    return "Inbound ingestion is connecting.";
  }

  const parts = [snapshot.lastErrorMessage ?? "Inbound ingestion is degraded."];
  if (snapshot.lastReconnectAttempt !== undefined) {
    parts.push(
      `last reconnect attempt ${snapshot.lastReconnectAttempt.attempt} scheduled at ${snapshot.lastReconnectAttempt.at.toISOString()} after ${snapshot.lastReconnectAttempt.delayMs}ms`
    );
  }
  if (snapshot.lastConnectedAt !== null) {
    parts.push(`last connected at ${snapshot.lastConnectedAt.toISOString()}`);
  }

  return parts.join(" ");
}
