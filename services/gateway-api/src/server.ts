import { createApp } from "./app.js";
import { HttpSignalRuntimeClient } from "./clients/signal-runtime-client.js";
import { ConfigValidationError, loadAppConfig } from "./config/app-config.js";
import { createDbClient } from "./db/client.js";
import {
  DrizzleAccountRepository,
  DrizzleApiKeyRepository,
  DrizzleIncomingEventRepository,
  DrizzleLinkSessionRepository,
  DrizzleOutboundMessageRepository
} from "./db/repositories/index.js";
import { ApiKeyAuthenticator } from "./http/auth/api-key-authenticator.js";
import { AccountHealthResolver } from "./lib/account-health-resolver.js";
import { InboundIngestionWorker } from "./lib/inbound-ingestion-worker.js";
import { IncomingEventsService } from "./lib/incoming-events-service.js";
import { LinkSessionFinishWaiter } from "./lib/link-session-finish-waiter.js";
import { logBootstrapFailure } from "./lib/logger.js";
import { InMemoryMetricsRegistry } from "./lib/metrics.js";
import {
  createPostgresOutboundMessageLockRunner,
  OutboundMessageService
} from "./lib/outbound-message-service.js";
import { createProcessReadinessCheck } from "./lib/readiness.js";
import { createSignalRuntimeReadinessCheck } from "./lib/signal-runtime-readiness.js";
import v1AccountsRoute from "./routes/v1-accounts.js";
import v1EventsRoute from "./routes/v1-events.js";
import v1LinkSessionsRoute from "./routes/v1-link-sessions.js";
import v1MessagesRoute from "./routes/v1-messages.js";

export async function startServer(): Promise<void> {
  const config = loadAppConfig(process.env);
  const dbClient = createDbClient(config.databaseUrl);
  const apiKeyRepository = new DrizzleApiKeyRepository(dbClient.db);
  const linkSessionRepository = new DrizzleLinkSessionRepository(dbClient.db);
  const accountRepository = new DrizzleAccountRepository(dbClient.db);
  const outboundMessageRepository = new DrizzleOutboundMessageRepository(dbClient.db);
  const incomingEventRepository = new DrizzleIncomingEventRepository(dbClient.db);
  const apiKeyAuthenticator = new ApiKeyAuthenticator({
    apiKeyRepository,
    ...(config.apiKeyPepper === undefined ? {} : { apiKeyPepper: config.apiKeyPepper })
  });
  const signalRuntimeClient = new HttpSignalRuntimeClient({
    baseUrl: config.signalRuntime.baseUrl,
    timeoutMs: config.signalRuntime.timeoutMs
  });
  const linkSessionTtlSeconds = config.linkSessionTtlSeconds ?? 600;
  const signalRuntimeLinkWaitClient = new HttpSignalRuntimeClient({
    baseUrl: config.signalRuntime.baseUrl,
    timeoutMs: Math.max(config.signalRuntime.timeoutMs, linkSessionTtlSeconds * 1000 + 5000)
  });
  const metricsRegistry = new InMemoryMetricsRegistry();
  const linkSessionFinishWaiter = new LinkSessionFinishWaiter({
    runtimeClient: signalRuntimeLinkWaitClient
  });
  const startedIngestionWorker = new InboundIngestionWorker({
    signalRuntimeClient,
    accountRepository,
    incomingEventRepository,
    metricsRegistry
  });
  const outboundMessageService = new OutboundMessageService({
    accountRepository,
    outboundMessageRepository,
    signalRuntimeClient,
    lockRunner: createPostgresOutboundMessageLockRunner(dbClient.db),
    metricsRegistry
  });
  const incomingEventsService = new IncomingEventsService({
    accountRepository,
    incomingEventRepository
  });

  const readinessChecks = [
    createProcessReadinessCheck(),
    createSignalRuntimeReadinessCheck(signalRuntimeClient),
    startedIngestionWorker.createReadinessCheck()
  ];

  const app = createApp({
    serviceName: config.serviceName,
    nodeEnv: config.nodeEnv,
    readinessChecks,
    apiKeyAuthenticator,
    registerV1Routes: async (v1) => {
      const accountHealthResolver = new AccountHealthResolver({
        accountRepository,
        signalRuntimeClient,
        ttlSeconds: config.accountHealthCacheTtlSeconds ?? 30,
        onPersistError: ({ accountId, error }) => {
          v1.log.warn({ accountId, err: error }, "failed to persist account health snapshot");
        }
      });

      await v1.register(v1AccountsRoute, {
        accountRepository,
        accountHealthResolver
      });
      await v1.register(v1EventsRoute, {
        incomingEventsService,
        metricsRegistry
      });
      await v1.register(v1MessagesRoute, {
        outboundMessageService
      });
      await v1.register(v1LinkSessionsRoute, {
        linkSessionRepository,
        accountRepository,
        signalRuntimeClient,
        linkSessionFinishWaiter,
        linkSessionTtlSeconds
      });
    }
  });
  startedIngestionWorker.setLogger(app.log);
  outboundMessageService.setLogger(app.log);

  app.addHook("onClose", async () => {
    await startedIngestionWorker.stop();
    await dbClient.close();
  });

  try {
    if (config.ingestPause === true) {
      startedIngestionWorker.markPaused();
      app.log.info({ event: "ingest.start_paused" }, "Inbound ingestion startup is paused by configuration.");
    } else {
      await startedIngestionWorker.start();
    }

    await app.listen({ host: "0.0.0.0", port: config.port });
    app.log.info({ port: config.port }, "gateway-api listening");
  } catch (error) {
    await startedIngestionWorker.stop();
    await dbClient.close();
    throw error;
  }
}

startServer().catch((error: unknown) => {
  if (error instanceof ConfigValidationError) {
    logBootstrapFailure(error, {
      serviceName: "gateway-api",
      event: "startup.config_invalid"
    });
    process.exit(1);
  }

  logBootstrapFailure(error, {
    serviceName: "gateway-api",
    event: "startup.failed"
  });
  process.exit(1);
});
