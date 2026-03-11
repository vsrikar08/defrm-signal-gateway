import type { AccountRepository, IncomingEventRepository } from "../db/repositories/contracts.js";

export interface ListIncomingEventsRequest {
  tenantId: string;
  cursor?: bigint;
  limit: number;
  accountId?: string;
}

export interface IncomingEventsListItem {
  eventId: string;
  cursorSeq: bigint;
  accountId: string;
  receivedAt: Date;
  type: string;
  payload: unknown;
}

export interface ListIncomingEventsResult {
  events: IncomingEventsListItem[];
  nextCursor: bigint;
  hasMore: boolean;
}

interface IncomingEventsServiceOptions {
  accountRepository: AccountRepository;
  incomingEventRepository: IncomingEventRepository;
}

export class IncomingEventsAccountNotFoundError extends Error {
  constructor(message = "Account not found.") {
    super(message);
    this.name = "IncomingEventsAccountNotFoundError";
  }
}

export class IncomingEventsService {
  private readonly accountRepository: AccountRepository;
  private readonly incomingEventRepository: IncomingEventRepository;

  constructor(options: IncomingEventsServiceOptions) {
    this.accountRepository = options.accountRepository;
    this.incomingEventRepository = options.incomingEventRepository;
  }

  async listIncomingEvents(input: ListIncomingEventsRequest): Promise<ListIncomingEventsResult> {
    if (input.accountId !== undefined) {
      const account = await this.accountRepository.findByTenantAndId(input.tenantId, input.accountId);
      if (account === null) {
        throw new IncomingEventsAccountNotFoundError();
      }
    }

    const rows = await this.incomingEventRepository.listByCursor({
      tenantId: input.tenantId,
      afterCursorSeq: input.cursor ?? null,
      limit: input.limit + 1,
      ...(input.accountId === undefined ? {} : { accountId: input.accountId })
    });

    const hasMore = rows.length > input.limit;
    const page = hasMore ? rows.slice(0, input.limit) : rows;
    const nextCursor = page.length > 0 ? page[page.length - 1]!.cursorSeq : (input.cursor ?? 0n);

    return {
      events: page.map((row) => ({
        eventId: row.eventId,
        cursorSeq: row.cursorSeq,
        accountId: row.accountId,
        receivedAt: row.receivedAt,
        type: row.eventType,
        payload: row.payloadJson
      })),
      nextCursor,
      hasMore
    };
  }
}
