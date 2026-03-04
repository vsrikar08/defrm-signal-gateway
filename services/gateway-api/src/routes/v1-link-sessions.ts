import type { FastifyPluginAsync } from "fastify";

import type { SignalRuntimeClient } from "../clients/signal-runtime-client.js";
import type { AccountRepository, LinkSessionRepository } from "../db/repositories/contracts.js";
import { ApiError } from "../http/api-error.js";

const DEFAULT_LINK_SESSION_TTL_SECONDS = 600;
const MAX_DEVICE_NAME_LENGTH = 120;
const E164_PATTERN = /^\+[1-9]\d{1,14}$/;

interface V1LinkSessionsRouteOptions {
  linkSessionRepository: LinkSessionRepository;
  accountRepository: AccountRepository;
  signalRuntimeClient: SignalRuntimeClient;
  linkSessionTtlSeconds?: number;
  now?: () => Date;
}

interface StartLinkSessionBody {
  deviceName: string;
  accountHintE164?: string;
}

interface StartLinkSessionResponse {
  linkSessionId: string;
  deviceLinkUri: string;
  expiresAt: string;
  status: "pending";
}

interface CompleteLinkSessionBody {
  deviceName: string;
}

interface CompleteLinkSessionParams {
  id: string;
}

interface CompleteLinkSessionResponse {
  accountId: string;
  e164: string;
  status: "connected";
}

const v1LinkSessionsRoute: FastifyPluginAsync<V1LinkSessionsRouteOptions> = async (app, options) => {
  const now = options.now ?? (() => new Date());
  const ttlSeconds = options.linkSessionTtlSeconds ?? DEFAULT_LINK_SESSION_TTL_SECONDS;

  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    throw new Error("linkSessionTtlSeconds must be a positive number");
  }

  app.post<{ Body: unknown; Reply: StartLinkSessionResponse }>("/link-sessions", async (request, reply) => {
    if (request.authContext === null) {
      throw new Error("auth context missing for /v1/link-sessions");
    }

    const body = parseStartLinkSessionBody(request.body);

    let startLinkResult: { deviceLinkUri: string };
    try {
      startLinkResult = await options.signalRuntimeClient.startLink({
        deviceName: body.deviceName,
        ...(body.accountHintE164 === undefined ? {} : { accountHintE164: body.accountHintE164 })
      });
    } catch (error) {
      throw new ApiError("RUNTIME_UNAVAILABLE", 502, "Signal runtime unavailable.", { cause: error });
    }

    const createdAt = now();
    const expiresAt = new Date(createdAt.getTime() + ttlSeconds * 1000);

    await options.linkSessionRepository.supersedePendingByTenant(request.authContext.tenantId, createdAt);
    const session = await options.linkSessionRepository.create({
      tenantId: request.authContext.tenantId,
      status: "pending",
      deviceName: body.deviceName,
      deviceLinkUri: startLinkResult.deviceLinkUri,
      expiresAt
    });

    reply.code(201);
    return {
      linkSessionId: session.id,
      deviceLinkUri: session.deviceLinkUri,
      expiresAt: session.expiresAt.toISOString(),
      status: "pending"
    };
  });

  app.post<{ Params: CompleteLinkSessionParams; Body: unknown; Reply: CompleteLinkSessionResponse }>(
    "/link-sessions/:id/complete",
    async (request) => {
      if (request.authContext === null) {
        throw new Error("auth context missing for /v1/link-sessions/:id/complete");
      }

      const body = parseCompleteLinkSessionBody(request.body);
      const session = await options.linkSessionRepository.findById(request.params.id);

      if (session === null || session.tenantId !== request.authContext.tenantId) {
        throw new ApiError("LINK_SESSION_NOT_FOUND", 404, "Link session not found.");
      }

      const currentTime = now();

      if (session.status === "completed") {
        const existingAccount = await options.accountRepository.findByTenantAndLinkSessionId(
          request.authContext.tenantId,
          session.id
        );
        if (existingAccount !== null) {
          return {
            accountId: existingAccount.id,
            e164: existingAccount.e164,
            status: "connected"
          };
        }

        const finishResult = await finishLink({
          signalRuntimeClient: options.signalRuntimeClient,
          deviceLinkUri: session.deviceLinkUri,
          deviceName: body.deviceName
        });
        const account = await options.accountRepository.upsertLinkedAccount({
          tenantId: request.authContext.tenantId,
          e164: finishResult.e164,
          externalAccountRef: finishResult.externalAccountRef ?? null,
          linkSessionId: session.id,
          healthState: "connected",
          touchedAt: currentTime
        });
        await options.linkSessionRepository.markCompleted(session.id, currentTime);

        return {
          accountId: account.id,
          e164: account.e164,
          status: "connected"
        };
      }

      if (session.status !== "pending") {
        throw new ApiError("LINK_SESSION_NOT_PENDING", 409, "Link session is not pending.");
      }

      if (session.expiresAt.getTime() <= currentTime.getTime()) {
        await options.linkSessionRepository.markExpired(session.id, currentTime);
        throw new ApiError("LINK_SESSION_EXPIRED", 409, "Link session has expired.");
      }

      const finishResult = await finishLink({
        signalRuntimeClient: options.signalRuntimeClient,
        deviceLinkUri: session.deviceLinkUri,
        deviceName: body.deviceName
      });

      const account = await options.accountRepository.upsertLinkedAccount({
        tenantId: request.authContext.tenantId,
        e164: finishResult.e164,
        externalAccountRef: finishResult.externalAccountRef ?? null,
        linkSessionId: session.id,
        healthState: "connected",
        touchedAt: currentTime
      });
      await options.linkSessionRepository.markCompleted(session.id, currentTime);

      return {
        accountId: account.id,
        e164: account.e164,
        status: "connected"
      };
    }
  );
};

export default v1LinkSessionsRoute;

function parseStartLinkSessionBody(body: unknown): StartLinkSessionBody {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ApiError("VALIDATION_ERROR", 422, "Request body must be a JSON object.");
  }

  const payload = body as Record<string, unknown>;
  const deviceName = normalizeDeviceName(payload.deviceName);
  const accountHintE164 = normalizeAccountHint(payload.accountHintE164);

  return {
    deviceName,
    ...(accountHintE164 === undefined ? {} : { accountHintE164 })
  };
}

function parseCompleteLinkSessionBody(body: unknown): CompleteLinkSessionBody {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ApiError("VALIDATION_ERROR", 422, "Request body must be a JSON object.");
  }

  const payload = body as Record<string, unknown>;
  const deviceName = normalizeDeviceName(payload.deviceName);

  return { deviceName };
}

function normalizeDeviceName(value: unknown): string {
  if (typeof value !== "string") {
    throw new ApiError("VALIDATION_ERROR", 422, "deviceName is required.");
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new ApiError("VALIDATION_ERROR", 422, "deviceName must be non-empty.");
  }

  if (trimmed.length > MAX_DEVICE_NAME_LENGTH) {
    throw new ApiError(
      "VALIDATION_ERROR",
      422,
      `deviceName must be ${MAX_DEVICE_NAME_LENGTH} characters or fewer.`
    );
  }

  return trimmed;
}

function normalizeAccountHint(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== "string") {
    throw new ApiError("VALIDATION_ERROR", 422, "accountHintE164 must be a string when provided.");
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new ApiError("VALIDATION_ERROR", 422, "accountHintE164 must be non-empty when provided.");
  }

  if (!E164_PATTERN.test(trimmed)) {
    throw new ApiError("VALIDATION_ERROR", 422, "accountHintE164 must be a valid E.164 phone number.");
  }

  return trimmed;
}

async function finishLink(input: {
  signalRuntimeClient: SignalRuntimeClient;
  deviceLinkUri: string;
  deviceName: string;
}): Promise<{ e164: string; externalAccountRef?: string }> {
  try {
    return await input.signalRuntimeClient.finishLink({
      deviceLinkUri: input.deviceLinkUri,
      deviceName: input.deviceName
    });
  } catch (error) {
    throw new ApiError("RUNTIME_UNAVAILABLE", 502, "Signal runtime unavailable.", { cause: error });
  }
}
