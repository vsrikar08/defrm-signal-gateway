import type { FastifyPluginAsync } from "fastify";

import { ApiError } from "../http/api-error.js";
import type { InMemoryMetricsRegistry } from "../lib/metrics.js";
import {
  IncomingEventsAccountNotFoundError,
  type IncomingEventsService
} from "../lib/incoming-events-service.js";

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const UNSIGNED_INTEGER_PATTERN = /^(0|[1-9]\d*)$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface V1EventsRouteOptions {
  incomingEventsService: IncomingEventsService;
  metricsRegistry?: InMemoryMetricsRegistry;
}

interface IncomingEventsResponse {
  events: {
    eventId: string;
    cursorSeq: string;
    accountId: string;
    receivedAt: string;
    type: string;
    payload: unknown;
  }[];
  nextCursor: string;
  hasMore: boolean;
}

interface IncomingEventsQuery {
  cursor?: bigint;
  limit: number;
  accountId?: string;
}

const v1EventsRoute: FastifyPluginAsync<V1EventsRouteOptions> = async (app, options) => {
  app.get<{ Querystring: unknown; Reply: IncomingEventsResponse }>("/events/incoming", async (request) => {
    if (request.authContext === null) {
      throw new Error("auth context missing for /v1/events/incoming");
    }

    const query = parseIncomingEventsQuery(request.query);

    try {
      options.metricsRegistry?.increment("events.fetch.calls");
      const result = await options.incomingEventsService.listIncomingEvents({
        tenantId: request.authContext.tenantId,
        limit: query.limit,
        ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
        ...(query.accountId === undefined ? {} : { accountId: query.accountId })
      });
      options.metricsRegistry?.increment("events.fetch.rows", result.events.length);
      request.log.info(
        {
          event: "events.fetch.completed",
          tenantId: request.authContext.tenantId,
          ...(query.accountId === undefined ? {} : { accountId: query.accountId }),
          cursor: (query.cursor ?? 0n).toString(),
          limit: query.limit,
          rowCount: result.events.length,
          hasMore: result.hasMore,
          nextCursor: result.nextCursor.toString()
        },
        "Incoming events page fetched."
      );

      return {
        events: result.events.map((event) => ({
          eventId: event.eventId,
          cursorSeq: event.cursorSeq.toString(),
          accountId: event.accountId,
          receivedAt: event.receivedAt.toISOString(),
          type: event.type,
          payload: event.payload
        })),
        nextCursor: result.nextCursor.toString(),
        hasMore: result.hasMore
      };
    } catch (error) {
      if (error instanceof IncomingEventsAccountNotFoundError) {
        throw new ApiError("ACCOUNT_NOT_FOUND", 404, "Account not found.");
      }

      throw error;
    }
  });
};

export default v1EventsRoute;

function parseIncomingEventsQuery(query: unknown): IncomingEventsQuery {
  if (typeof query !== "object" || query === null || Array.isArray(query)) {
    throw new ApiError("VALIDATION_ERROR", 422, "Querystring must be an object.");
  }

  const rawQuery = query as Record<string, unknown>;
  const cursor = parseOptionalCursor(rawQuery.cursor);
  const limit = parseLimit(rawQuery.limit);
  const accountId = parseOptionalAccountId(rawQuery.accountId);

  return {
    ...(cursor === undefined ? {} : { cursor }),
    limit,
    ...(accountId === undefined ? {} : { accountId })
  };
}

function parseOptionalCursor(value: unknown): bigint | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== "string" || !UNSIGNED_INTEGER_PATTERN.test(value)) {
    throw new ApiError("EVENT_CURSOR_INVALID", 422, "cursor must be an unsigned integer string.");
  }

  return BigInt(value);
}

function parseLimit(value: unknown): number {
  if (value === undefined) {
    return DEFAULT_LIMIT;
  }

  if (typeof value !== "string" || !UNSIGNED_INTEGER_PATTERN.test(value)) {
    throw new ApiError("EVENT_LIMIT_INVALID", 422, `limit must be an integer between 1 and ${MAX_LIMIT}.`);
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
    throw new ApiError("EVENT_LIMIT_INVALID", 422, `limit must be an integer between 1 and ${MAX_LIMIT}.`);
  }

  return parsed;
}

function parseOptionalAccountId(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new ApiError("VALIDATION_ERROR", 422, "accountId must be a valid UUID.");
  }

  return value;
}
