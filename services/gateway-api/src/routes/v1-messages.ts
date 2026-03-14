import type { FastifyPluginAsync } from "fastify";

import { type RuntimeTextRecipient } from "../clients/signal-runtime-client.js";
import { ApiError } from "../http/api-error.js";
import {
  OutboundMessageAccountNotConnectedError,
  OutboundMessageAccountNotFoundError,
  OutboundMessageIdempotencyConflictError,
  OutboundMessageRuntimeUnavailableError,
  type OutboundMessageService
} from "../lib/outbound-message-service.js";

const E164_PATTERN = /^\+[1-9]\d{1,14}$/;

interface V1MessagesRouteOptions {
  outboundMessageService: OutboundMessageService;
}

interface SendMessageResponse {
  messageId: string;
  clientMessageId: string;
  status: "accepted";
  submittedAt: string;
}

interface SendMessageBody {
  accountId: string;
  clientMessageId: string;
  text: string;
  recipient: RuntimeTextRecipient;
}

const v1MessagesRoute: FastifyPluginAsync<V1MessagesRouteOptions> = async (app, options) => {
  app.post<{ Body: unknown; Reply: SendMessageResponse }>("/messages/send", async (request, reply) => {
    if (request.authContext === null) {
      throw new Error("auth context missing for /v1/messages/send");
    }

    const body = parseSendMessageBody(request.body);

    try {
      const result = await options.outboundMessageService.sendText({
        tenantId: request.authContext.tenantId,
        accountId: body.accountId,
        clientMessageId: body.clientMessageId,
        text: body.text,
        recipient: body.recipient
      });

      reply.code(202);
      return {
        messageId: result.messageId,
        clientMessageId: result.clientMessageId,
        status: result.status,
        submittedAt: result.submittedAt.toISOString()
      };
    } catch (error) {
      if (error instanceof OutboundMessageAccountNotFoundError) {
        throw new ApiError("ACCOUNT_NOT_FOUND", 404, "Account not found.");
      }

      if (error instanceof OutboundMessageAccountNotConnectedError) {
        throw new ApiError("ACCOUNT_NOT_CONNECTED", 409, "Account is not connected.");
      }

      if (error instanceof OutboundMessageIdempotencyConflictError) {
        throw new ApiError(
          "MESSAGE_IDEMPOTENCY_CONFLICT",
          409,
          "clientMessageId is already bound to a different request."
        );
      }

      if (error instanceof OutboundMessageRuntimeUnavailableError) {
        throw new ApiError("RUNTIME_UNAVAILABLE", 502, "Signal runtime unavailable.", { cause: error });
      }

      throw error;
    }
  });
};

export default v1MessagesRoute;

function parseSendMessageBody(body: unknown): SendMessageBody {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ApiError("VALIDATION_ERROR", 422, "Request body must be a JSON object.");
  }

  const payload = body as Record<string, unknown>;
  const accountId = normalizeRequiredTrimmedString(payload.accountId, "accountId");
  const clientMessageId = normalizeRequiredTrimmedString(payload.clientMessageId, "clientMessageId");
  const text = normalizeText(payload.text);
  const recipient = normalizeRecipient(payload.recipient);

  return {
    accountId,
    clientMessageId,
    text,
    recipient
  };
}

function normalizeRequiredTrimmedString(value: unknown, fieldName: string): string {
  if (typeof value !== "string") {
    throw new ApiError("VALIDATION_ERROR", 422, `${fieldName} is required.`);
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new ApiError("VALIDATION_ERROR", 422, `${fieldName} must be non-empty.`);
  }

  return trimmed;
}

function normalizeText(value: unknown): string {
  if (typeof value !== "string") {
    throw new ApiError("VALIDATION_ERROR", 422, "text is required.");
  }

  if (value.trim().length === 0) {
    throw new ApiError("VALIDATION_ERROR", 422, "text must be non-empty.");
  }

  return value;
}

function normalizeRecipient(value: unknown): RuntimeTextRecipient {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ApiError("VALIDATION_ERROR", 422, "recipient must be an object.");
  }

  const recipient = value as Record<string, unknown>;
  const type = recipient.type;
  if (type === "e164") {
    const e164 = normalizeRequiredTrimmedString(recipient.e164, "recipient.e164");
    if (!E164_PATTERN.test(e164)) {
      throw new ApiError("VALIDATION_ERROR", 422, "recipient.e164 must be a valid E.164 phone number.");
    }

    return { type, e164 };
  }

  if (type === "group") {
    return {
      type,
      groupId: normalizeRequiredTrimmedString(recipient.groupId, "recipient.groupId")
    };
  }

  throw new ApiError("VALIDATION_ERROR", 422, "recipient.type must be either 'e164' or 'group'.");
}
