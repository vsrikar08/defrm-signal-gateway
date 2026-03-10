import type { SignalRuntimeClient } from "../clients/signal-runtime-client.js";

export interface FinishLinkResult {
  e164: string;
  externalAccountRef?: string;
}

export type LinkSessionFinishSnapshot =
  | { status: "missing" }
  | { status: "pending" }
  | { status: "resolved"; result: FinishLinkResult }
  | { status: "rejected"; error: unknown };

interface BeginLinkSessionFinishInput {
  linkSessionId: string;
  deviceLinkUri: string;
  deviceName: string;
}

interface LinkSessionFinishWaiterRecord {
  state: "pending" | "resolved" | "rejected";
  promise: Promise<FinishLinkResult>;
  result?: FinishLinkResult;
  error?: unknown;
}

export class LinkSessionFinishWaiter {
  private readonly runtimeClient: SignalRuntimeClient;
  private readonly waiters = new Map<string, LinkSessionFinishWaiterRecord>();

  constructor(input: { runtimeClient: SignalRuntimeClient }) {
    this.runtimeClient = input.runtimeClient;
  }

  begin(input: BeginLinkSessionFinishInput): void {
    if (this.waiters.has(input.linkSessionId)) {
      return;
    }

    const record: LinkSessionFinishWaiterRecord = {
      state: "pending",
      promise: Promise.resolve({ e164: "" })
    };

    record.promise = this.runtimeClient
      .finishLink({
        deviceLinkUri: input.deviceLinkUri,
        deviceName: input.deviceName
      })
      .then((result) => {
        record.state = "resolved";
        record.result = result;
        return result;
      })
      .catch((error: unknown) => {
        record.state = "rejected";
        record.error = error;
        throw error;
      });

    record.promise.catch(() => {
      // Prevent unhandled rejections; consumers inspect snapshot state.
    });

    this.waiters.set(input.linkSessionId, record);
  }

  getSnapshot(linkSessionId: string): LinkSessionFinishSnapshot {
    const record = this.waiters.get(linkSessionId);
    if (record === undefined) {
      return { status: "missing" };
    }

    if (record.state === "pending") {
      return { status: "pending" };
    }

    if (record.state === "resolved") {
      return {
        status: "resolved",
        result: record.result as FinishLinkResult
      };
    }

    return {
      status: "rejected",
      error: record.error
    };
  }

  async awaitSnapshot(linkSessionId: string, waitMs: number): Promise<LinkSessionFinishSnapshot> {
    const record = this.waiters.get(linkSessionId);
    if (record === undefined) {
      return { status: "missing" };
    }

    if (record.state !== "pending" || waitMs <= 0) {
      return this.getSnapshot(linkSessionId);
    }

    await Promise.race([record.promise.then(() => undefined).catch(() => undefined), sleep(waitMs)]);
    return this.getSnapshot(linkSessionId);
  }

  clear(linkSessionId: string): void {
    this.waiters.delete(linkSessionId);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
