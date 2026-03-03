/**
 * DefRM Signal Gateway — Railway server
 *
 * Multi-account Signal manager. One Bun process handles all users.
 * Each user links their Signal account via QR code scan (like Signal Desktop).
 * Exposes a REST API that Convex cron polls every minute.
 *
 * Underlying Signal protocol: signal-cli (one managed process per account)
 * Upgrade path: swap signal-cli for libsignal when ready
 *
 * Deploy: Railway → point at this file, set env vars
 */

import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const PORT = Number(Bun.env.PORT) || 9999;
const DATA_DIR = Bun.env.SIGNAL_DATA_DIR || "./signal-data";
const CONVEX_SITE_URL = Bun.env.VITE_CONVEX_SITE_URL || "";
const GATEWAY_API_KEY = Bun.env.GATEWAY_API_KEY || ""; // shared secret with Convex
const SIGNAL_CLI = Bun.env.SIGNAL_CLI_PATH || "signal-cli";

// ── Types ──────────────────────────────────────────────────────────────────

interface Account {
  phoneNumber: string;
  userId: string;      // Convex user ID that owns this account
  dataDir: string;     // isolated signal-cli config dir for this account
  daemon: ReturnType<typeof Bun.spawn> | null;
  rpcIdCounter: number;
  pendingRpc: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
  messageBuffer: SignalEvent[]; // buffer of events since last poll
}

interface SignalEvent {
  phoneNumber: string;   // account this event belongs to
  userId: string;
  direction: "incoming" | "outgoing";
  fromNumber: string;
  toNumber: string;
  timestamp: number;
  groupId?: string;
  groupName?: string;
}

// ── Types ── (link session) ────────────────────────────────────────────────

interface LinkSession {
  userId: string;
  tmpDir: string;
  status: "pending" | "linked" | "failed";
  phoneNumber?: string;
  error?: string;
}

// ── State ──────────────────────────────────────────────────────────────────

// Map of phoneNumber → Account
const accounts = new Map<string, Account>();

// Map of userId → phoneNumber (for lookup by userId)
const userAccounts = new Map<string, string>();

// Active link sessions (userId → session state)
const linkSessions = new Map<string, LinkSession>();

// ── Helpers ────────────────────────────────────────────────────────────────

function ensureDataDir(phoneNumber: string): string {
  const dir = join(DATA_DIR, phoneNumber.replace(/\+/g, ""));
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

function sendRpc(account: Account, method: string, params?: Record<string, unknown>): Promise<unknown> {
  if (!account.daemon) return Promise.reject(new Error("Daemon not running"));
  const id = ++account.rpcIdCounter;
  const line = JSON.stringify({ jsonrpc: "2.0", method, id, ...(params ? { params } : {}) }) + "\n";
  account.daemon.stdin.write(line);

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      account.pendingRpc.delete(id);
      reject(new Error(`RPC timeout: ${method}`));
    }, 10_000);
    account.pendingRpc.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
  });
}

function handleRpcLine(account: Account, line: string) {
  let msg: Record<string, unknown>;
  try { msg = JSON.parse(line); } catch { return; }

  // JSON-RPC response
  if (msg.id !== null && msg.id !== undefined && account.pendingRpc.has(msg.id as number)) {
    const pending = account.pendingRpc.get(msg.id as number)!;
    account.pendingRpc.delete(msg.id as number);
    if (msg.error) {
      const e = msg.error as { message?: string; data?: unknown };
      pending.reject(new Error((e.message ?? "RPC error") + (e.data ? ` — ${JSON.stringify(e.data)}` : "")));
    } else {
      pending.resolve(msg.result);
    }
    return;
  }

  // Incoming message notification
  if (msg.method === "receive") {
    const params = msg.params as Record<string, unknown> | undefined;
    const envelope = params?.envelope as Record<string, unknown> | undefined;
    if (envelope) handleEnvelope(account, envelope);
  }
}

function handleEnvelope(account: Account, env: Record<string, unknown>) {
  const dataMsg = env.dataMessage as Record<string, unknown> | undefined;
  const syncMsg = env.syncMessage as Record<string, unknown> | undefined;
  const sentMsg = syncMsg?.sentMessage as Record<string, unknown> | undefined;

  if (dataMsg?.message) {
    // Incoming — prefer sourceNumber (E.164) over source (may be UUID)
    const fromNumber = (env.sourceNumber ?? env.source ?? "") as string;
    const groupInfo = (dataMsg.groupInfo ?? dataMsg.groupV2) as Record<string, unknown> | undefined;
    const groupId = (groupInfo?.groupId ?? groupInfo?.id) as string | undefined;
    const groupName = (groupInfo?.groupName ?? groupInfo?.title) as string | undefined;

    account.messageBuffer.push({
      phoneNumber: account.phoneNumber,
      userId: account.userId,
      direction: "incoming",
      fromNumber,
      toNumber: account.phoneNumber,
      timestamp: (dataMsg.timestamp ?? env.timestamp ?? Date.now()) as number,
      groupId,
      groupName,
    });

  } else if (sentMsg?.message) {
    // Outgoing sync (sent from phone or other linked device)
    const groupInfo = (sentMsg.groupInfo ?? sentMsg.groupV2) as Record<string, unknown> | undefined;
    const groupId = (groupInfo?.groupId ?? groupInfo?.id) as string | undefined;
    const groupName = (groupInfo?.groupName ?? groupInfo?.title) as string | undefined;
    // Prefer destinationNumber (E.164) over destination (may be UUID)
    const toNumber = (sentMsg.destinationNumber ?? sentMsg.destination ?? groupId ?? "") as string;

    account.messageBuffer.push({
      phoneNumber: account.phoneNumber,
      userId: account.userId,
      direction: "outgoing",
      fromNumber: account.phoneNumber,
      toNumber,
      timestamp: (sentMsg.timestamp ?? env.timestamp ?? Date.now()) as number,
      groupId,
      groupName,
    });
  }
}

async function startDaemon(account: Account) {
  if (account.daemon) { account.daemon.kill(); account.daemon = null; }
  account.pendingRpc.clear();

  console.log(`[gateway] starting daemon for ${account.phoneNumber}...`);

  const proc = Bun.spawn(
    [SIGNAL_CLI, "--config", account.dataDir, "-a", account.phoneNumber, "--output=json", "jsonRpc"],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe" }
  );
  account.daemon = proc;

  // stderr → console
  (async () => {
    const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const text = dec.decode(value).trim();
      if (text) console.log(`[signal-cli:${account.phoneNumber}] ${text}`);
    }
  })();

  // stdout → RPC handler
  (async () => {
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) handleRpcLine(account, line.trim());
      }
    }
    console.log(`[gateway] daemon exited for ${account.phoneNumber}`);
    account.daemon = null;
  })();

  await new Promise((r) => setTimeout(r, 1500));
  console.log(`[gateway] ✓ daemon ready for ${account.phoneNumber}`);
}

async function readLinkUri(proc: ReturnType<typeof Bun.spawn>): Promise<string> {
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const dec = new TextDecoder();
  let buf = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) throw new Error("signal-cli ended without a link URI");
    buf += dec.decode(value, { stream: true });
    for (const line of buf.split("\n")) {
      if (line.trim().startsWith("sgnl://")) return line.trim();
    }
    buf = buf.includes("\n") ? buf.slice(buf.lastIndexOf("\n") + 1) : buf;
  }
}

// ── Auth middleware ─────────────────────────────────────────────────────────

function authorized(req: Request): boolean {
  if (!GATEWAY_API_KEY) return true; // dev mode
  return req.headers.get("X-Gateway-Key") === GATEWAY_API_KEY;
}

// ── CORS ───────────────────────────────────────────────────────────────────

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Gateway-Key",
};

// ── HTTP server ─────────────────────────────────────────────────────────────

Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    if (!authorized(req)) {
      return Response.json({ error: "Unauthorized" }, { status: 401, headers: CORS });
    }

    // ── GET /status ──────────────────────────────────────────────────────
    if (url.pathname === "/status" && req.method === "GET") {
      const connected = [...accounts.values()].map((a) => ({
        phoneNumber: a.phoneNumber,
        userId: a.userId,
        running: a.daemon !== null,
        buffered: a.messageBuffer.length,
      }));
      return Response.json({ ok: true, accounts: connected }, { headers: CORS });
    }

    // ── GET /qrcode?userId=xxx&deviceName=DefRM ──────────────────────────
    // Starts the linking process, returns sgnl:// URI for QR display.
    // After user scans, poll GET /link-status?userId=xxx to get phone number.
    if (url.pathname === "/qrcode" && req.method === "GET") {
      const userId = url.searchParams.get("userId");
      if (!userId) return Response.json({ error: "userId required" }, { status: 400, headers: CORS });

      // Kill any existing pending session for this user
      const existingSession = linkSessions.get(userId);
      if (existingSession?.status === "pending") {
        // Already in progress — don't restart
      }

      const deviceName = url.searchParams.get("deviceName") || "DefRM";
      const tmpDir = join(DATA_DIR, `linking-${userId}`);
      if (!existsSync(tmpDir)) mkdirSync(tmpDir, { recursive: true });

      const session: LinkSession = { userId, tmpDir, status: "pending" };
      linkSessions.set(userId, session);

      const proc = Bun.spawn(
        [SIGNAL_CLI, "--config", tmpDir, "link", "-n", deviceName],
        { stdout: "pipe", stderr: "pipe" }
      );

      // When the process exits, linking is complete — get the phone number
      proc.exited.then(async (code) => {
        if (code === 0) {
          try {
            // Ask signal-cli which account is now in this config dir
            const listProc = Bun.spawnSync(
              [SIGNAL_CLI, "--config", tmpDir, "--output=json", "listAccounts"],
            );
            const output = new TextDecoder().decode(listProc.stdout);
            // Output is one JSON object per line; first line has the account
            const parsed = JSON.parse(output.split("\n").find((l) => l.trim()) ?? "{}") as { number?: string };
            const phoneNumber = parsed.number;
            if (phoneNumber) {
              session.status = "linked";
              session.phoneNumber = phoneNumber;
              console.log(`[gateway] ✓ linked: ${userId} → ${phoneNumber}`);
            } else {
              session.status = "failed";
              session.error = "Could not determine phone number after linking";
            }
          } catch (e) {
            session.status = "failed";
            session.error = String(e);
          }
        } else {
          session.status = "failed";
          session.error = `signal-cli link exited with code ${code}`;
        }
      });

      try {
        const uri = await Promise.race([
          readLinkUri(proc),
          new Promise<string>((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for QR")), 20_000)),
        ]);
        return new Response(uri, { headers: { ...CORS, "Content-Type": "text/plain" } });
      } catch (err) {
        session.status = "failed";
        session.error = String(err);
        return Response.json({ error: String(err) }, { status: 500, headers: CORS });
      }
    }

    // ── GET /link-status?userId=xxx ──────────────────────────────────────
    // Frontend polls this after showing QR until status = "linked"
    if (url.pathname === "/link-status" && req.method === "GET") {
      const userId = url.searchParams.get("userId");
      if (!userId) return Response.json({ error: "userId required" }, { status: 400, headers: CORS });

      const session = linkSessions.get(userId);
      if (!session) return Response.json({ status: "not_started" }, { headers: CORS });

      return Response.json({
        status: session.status,
        phoneNumber: session.phoneNumber,
        error: session.error,
      }, { headers: CORS });
    }

    // ── POST /accounts ───────────────────────────────────────────────────
    // Called by Convex after user successfully scans QR and links
    // Body: { userId, phoneNumber }
    if (url.pathname === "/accounts" && req.method === "POST") {
      const body = await req.json().catch(() => ({})) as { userId?: string; phoneNumber?: string };
      const { userId, phoneNumber } = body;
      if (!userId || !phoneNumber) {
        return Response.json({ error: "userId and phoneNumber required" }, { status: 400, headers: CORS });
      }

      const dataDir = ensureDataDir(phoneNumber);
      const account: Account = {
        phoneNumber,
        userId,
        dataDir,
        daemon: null,
        rpcIdCounter: 0,
        pendingRpc: new Map(),
        messageBuffer: [],
      };

      accounts.set(phoneNumber, account);
      userAccounts.set(userId, phoneNumber);

      // Start daemon in background
      startDaemon(account).catch(console.error);

      return Response.json({ ok: true, phoneNumber }, { headers: CORS });
    }

    // ── DELETE /accounts/:phone ──────────────────────────────────────────
    if (url.pathname.startsWith("/accounts/") && req.method === "DELETE") {
      const phoneNumber = decodeURIComponent(url.pathname.slice("/accounts/".length));
      const account = accounts.get(phoneNumber);
      if (account) {
        account.daemon?.kill();
        accounts.delete(phoneNumber);
        userAccounts.delete(account.userId);
      }
      return Response.json({ ok: true }, { headers: CORS });
    }

    // ── GET /events?since=<timestamp> ────────────────────────────────────
    // Convex cron calls this every minute to get new events
    // Returns metadata only — no message content
    if (url.pathname === "/events" && req.method === "GET") {
      const since = Number(url.searchParams.get("since") || "0");

      const events: SignalEvent[] = [];
      for (const account of accounts.values()) {
        // Drain events newer than since
        const fresh = account.messageBuffer.filter((e) => e.timestamp > since);
        events.push(...fresh);
        // Remove drained events from buffer
        account.messageBuffer = account.messageBuffer.filter((e) => e.timestamp <= since);
      }

      return Response.json({ ok: true, events, serverTime: Date.now() }, { headers: CORS });
    }

    // ── POST /send ───────────────────────────────────────────────────────
    if (url.pathname === "/send" && req.method === "POST") {
      const body = await req.json().catch(() => ({})) as {
        userId?: string;
        message?: string;
        recipient?: string;
        groupId?: string;
      };

      const { userId, message, recipient, groupId } = body;
      if (!userId) return Response.json({ error: "userId required" }, { status: 400, headers: CORS });
      if (!message) return Response.json({ error: "message required" }, { status: 400, headers: CORS });
      if (!recipient && !groupId) return Response.json({ error: "recipient or groupId required" }, { status: 400, headers: CORS });

      const phoneNumber = userAccounts.get(userId);
      if (!phoneNumber) return Response.json({ error: "No Signal account connected for this user" }, { status: 404, headers: CORS });

      const account = accounts.get(phoneNumber);
      if (!account?.daemon) return Response.json({ error: "Daemon not running" }, { status: 503, headers: CORS });

      const params: Record<string, unknown> = { message, account: phoneNumber };
      if (groupId) {
        params.groupId = groupId;
      } else {
        const digits = recipient!.replace(/\D/g, "");
        params.recipient = ["+" + digits];
      }

      try {
        await sendRpc(account, "send", params);
        return Response.json({ ok: true, timestamp: Date.now() }, { headers: CORS });
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        const status = raw.includes("UNREGISTERED_FAILURE") ? 400 : 500;
        return Response.json({ error: raw }, { status, headers: CORS });
      }
    }

    return Response.json({ error: "Not found" }, { status: 404, headers: CORS });
  },
});

console.log(`\nDefRM Signal Gateway running on port ${PORT}`);
console.log(`Data dir: ${DATA_DIR}`);
if (!GATEWAY_API_KEY) console.warn("Warning: GATEWAY_API_KEY not set — API is unprotected");
if (!CONVEX_SITE_URL) console.warn("Warning: VITE_CONVEX_SITE_URL not set");
