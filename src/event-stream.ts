// The billing-event WebSocket client: a HINT channel with an authoritative catch-up.
//
// The socket only says «something changed» (ids and states). It can lose a message (a deploy, a restart,
// a dropped connection), so the authoritative data is always `GET /v1/events` from YOUR persisted cursor:
//   · on every connect, and every 15 minutes even when the socket looks healthy;
//   · after every `events` hint (debounced, coalesced), never trusting the hint's content alone;
//   · the cursor is stored only after your handler succeeded, and only to a cursor read through the feed,
//     so a later hint can never be checkpointed over a gap.
// SERVER-SIDE ONLY: the ticket is a bearer secret and the API key never belongs in a browser. This module is
// pure (the network goes through `StreamPorts`) so it is tested with a fake socket.

import { FactaError } from "./errors.ts";
import { EventCursorExpiredError, type BillingEvent, type EventFilters, type EventOutcome, type EventPage, type ListEventsOptions } from "./billing-events.ts";

export const EVENT_STREAM_PROTOCOL = "facta.events.v1";

/** The part of the WebSocket API the client uses; a browser-style `WebSocket`, `ws` or a test double fit. */
export interface EventSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: any) => void): void; // deno-lint-ignore no-explicit-any
}

export type EventSocketFactory = (url: string, protocols: string[]) => EventSocket;

/** Persists the cursor of the last event YOU finished handling. Back it with a database, per key + filters + environment. */
export interface CursorStore {
  get(): string | null | undefined | Promise<string | null | undefined>;
  set(cursor: string): void | Promise<void>;
}

/** What `POST /v1/events/ticket` answers. The ticket is a bearer secret: 60 seconds, one use; never store, log or forward it. */
export interface EventTicket {
  ticket: string;
  url: string;
  head: string | null;
}

export interface SubscribeEventsOptions {
  filters?: EventFilters;
  /** Where the cursor lives. Required: without it a restart could not catch up. */
  cursorStore: CursorStore;
  /** Receives each event (with its data unless `enrich: false`), in order, one batch at a time. Throw to keep the cursor where it is. */
  onEvent: (outcome: EventOutcome) => void | Promise<void>;
  /** Anything that went wrong and is being retried, or that stopped the subscription. Never throws into the client. */
  onError?: (error: unknown) => void;
  /** Default `true`: read the documents/drafts behind events, in batches. `false`: no extra request. */
  enrich?: boolean;
  includeDte?: boolean;
  /** Replaces the global `WebSocket` (Node < 22, tests, a proxy-aware client). */
  webSocket?: EventSocketFactory;
  signal?: AbortSignal;
  /** Page size of the catch-up reads, 1 to 200. Default 100. */
  pageSize?: number;
  /** Reconciliation with `GET /v1/events` while connected. Default 15 minutes. */
  reconcileMs?: number;
  /** Wait before reading after a hint, so a burst becomes one read. Default 200. */
  hintDebounceMs?: number;
  /** Heartbeat `ping` every this many ms (default 30 000); a socket silent for three beats is replaced. */
  pingMs?: number;
  /** Reconnect backoff bounds (default 1 000 to 60 000 ms, jittered, with a fresh ticket each time). */
  backoff?: { minMs?: number; maxMs?: number };
  /** `"subprotocol"` (default) keeps the ticket out of the URL, and so out of proxy logs; `"url"` sends `?ticket=`. */
  ticketIn?: "subprotocol" | "url";
  /** Replaces the wait between attempts (tests). */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
}

export type StopReason = "closed" | "aborted" | "access_revoked" | "unauthorized" | "cursor_expired" | "unsupported" | "fatal";

export interface EventSubscription {
  /** Stop: say goodbye, close the socket and every timer. Resolves when everything is down. Safe to call twice. */
  close(): Promise<void>;
  /** Resolves (never rejects) when the subscription ended, with why. After `access_revoked`, `unauthorized`, `cursor_expired` or `unsupported` it does NOT reconnect: act on `error`. */
  readonly stopped: Promise<{ reason: StopReason; error?: unknown }>;
}

export interface StreamPorts {
  ticket(filters: EventFilters, signal: AbortSignal): Promise<EventTicket>;
  list(options: ListEventsOptions): Promise<EventPage>;
  /** Enrich (per the options) and hand each outcome to `deliver`, in order. */
  process(events: BillingEvent[], deliver: (outcome: EventOutcome) => void | Promise<void>): Promise<void>;
}

const SEEN_LIMIT = 5000;
const big = (cursor: string): bigint | null => /^[0-9]{1,18}$/.test(cursor) ? BigInt(cursor) : null;
const retryAfterOf = (error: unknown): number | null => {
  if (!(error instanceof FactaError)) return null;
  const d = error.details as Record<string, unknown> | null | undefined;
  for (const key of ["retryAfterSeconds", "retryAfter"]) {
    const v = d?.[key];
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  }
  return null;
};
const isAuth = (error: unknown) => error instanceof FactaError && (error.status === 401 || error.status === 403);

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Runs the subscription until it is closed, aborted or hits a terminal condition. */
export function runEventStream(ports: StreamPorts, makeSocket: EventSocketFactory, options: SubscribeEventsOptions): EventSubscription {
  const ctl = new AbortController();
  const filters = options.filters ?? {};
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? defaultSleep;
  const minMs = options.backoff?.minMs ?? 1000;
  const maxMs = options.backoff?.maxMs ?? 60_000;
  const reconcileMs = options.reconcileMs ?? 15 * 60_000;
  const debounceMs = options.hintDebounceMs ?? 200;
  const pingMs = options.pingMs ?? 30_000;
  const pageSize = options.pageSize ?? 100;
  const report = (error: unknown) => { try { options.onError?.(error); } catch { /* the reporter must not break the client */ } };
  const backoff = (n: number, askedSeconds: number | null) =>
    Math.max(askedSeconds === null ? 0 : Math.min(askedSeconds, 300) * 1000, Math.min(maxMs, minMs * 2 ** n * (1 + random() * 0.5)));

  let stopInfo: { reason: StopReason; error?: unknown } | null = null;
  let resolveStopped!: (info: { reason: StopReason; error?: unknown }) => void;
  const stopped = new Promise<{ reason: StopReason; error?: unknown }>((resolve) => { resolveStopped = resolve; });
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let socket: EventSocket | null = null;
  let lastCursor: bigint | null = null;
  const seen = new Set<string>();

  function stop(reason: StopReason, error?: unknown) {
    if (stopInfo !== null) return;
    stopInfo = error === undefined ? { reason } : { reason, error };
    ctl.abort();
    for (const timer of timers) { clearTimeout(timer); clearInterval(timer); }
    timers.clear();
    try { socket?.send(JSON.stringify({ t: "bye" })); } catch { /* already down */ }
    try { socket?.close(1000, "bye"); } catch { /* already down */ }
    if (error !== undefined) report(error);
    // Let the pump and the connect loop finish before announcing.
    void Promise.allSettled([pumping, looping]).then(() => resolveStopped(stopInfo!));
  }
  options.signal?.addEventListener("abort", () => stop("aborted"), { once: true });
  const live = () => stopInfo === null;

  // ── catch-up: the authoritative read ──────────────────────────────────────
  let wanted = false;
  let pumping: Promise<void> | null = null;
  let pumpFailures = 0;
  function requestCatchUp(delayMs = 0) {
    if (!live()) return;
    const go = () => { wanted = true; if (pumping === null) pumping = pump().finally(() => { pumping = null; }); };
    if (delayMs <= 0) return go();
    const timer = setTimeout(() => { timers.delete(timer); go(); }, delayMs);
    timers.add(timer);
  }

  async function catchUp() {
    const stored = await options.cursorStore.get();
    if (stored === null || stored === undefined || stored === "") {
      // First run: start from now. Nothing before this was asked for.
      const first = await ports.list({ filters, limit: 1, signal: ctl.signal });
      await options.cursorStore.set(first.next);
      lastCursor = big(first.next);
      return;
    }
    let cursor = stored;
    lastCursor = big(cursor);
    for (;;) {
      if (!live()) return;
      const page = await ports.list({ since: cursor, filters, limit: pageSize, signal: ctl.signal });
      const fresh = page.events.filter((event) => !seen.has(event.eventId));
      await ports.process(fresh, (outcome) => options.onEvent(outcome));
      for (const event of fresh) {
        seen.add(event.eventId);
        if (seen.size > SEEN_LIMIT) seen.delete(seen.values().next().value as string);
      }
      await options.cursorStore.set(page.next); // only now: the handler succeeded for this page
      lastCursor = big(page.next);
      const advanced = page.next !== cursor;
      cursor = page.next;
      if (!page.hasMore || !advanced) return;
    }
  }

  async function pump() {
    while (wanted && live()) {
      wanted = false;
      try {
        await catchUp();
        pumpFailures = 0;
      } catch (error) {
        if (!live()) return;
        if (error instanceof EventCursorExpiredError) return stop("cursor_expired", error);
        if (isAuth(error)) return stop("unauthorized", error);
        if (error instanceof DOMException && error.name === "AbortError") return;
        report(error);
        await sleep(backoff(pumpFailures++, retryAfterOf(error)), ctl.signal);
        wanted = true;
      }
    }
  }

  // ── the connection ────────────────────────────────────────────────────────
  let failures = 0;
  let looping: Promise<void> | null = null;

  async function session(ticket: EventTicket): Promise<{ code: number; reason: string; welcomed: boolean }> {
    const url = options.ticketIn === "url" ? `${ticket.url}${ticket.url.includes("?") ? "&" : "?"}ticket=${encodeURIComponent(ticket.ticket)}` : ticket.url;
    const protocols = options.ticketIn === "url" ? [EVENT_STREAM_PROTOCOL] : [EVENT_STREAM_PROTOCOL, `facta-ticket.${ticket.ticket}`];
    const ws = makeSocket(url, protocols);
    socket = ws;
    return await new Promise((resolve) => {
      let welcomed = false;
      let told: { code: number; reason: string } | null = null;
      let lastFrame = Date.now();
      let pingTimer: ReturnType<typeof setInterval> | undefined;
      let finished = false;
      const finish = (code: number, reason: string) => {
        if (finished) return;
        finished = true;
        if (pingTimer !== undefined) { clearInterval(pingTimer); timers.delete(pingTimer); }
        if (socket === ws) socket = null;
        resolve({ code: told?.code ?? code, reason: told?.reason ?? reason, welcomed });
      };
      ws.addEventListener("open", () => {
        requestCatchUp(); // connect: catch up first; hints that arrive meanwhile only mark `wanted`
        pingTimer = setInterval(() => {
          if (Date.now() - lastFrame > pingMs * 3) { try { ws.close(4001, "silent"); } catch { /* down */ } return finish(4001, "silent"); }
          try { ws.send("ping"); } catch { /* the close event follows */ }
        }, pingMs);
        timers.add(pingTimer);
      });
      ws.addEventListener("message", (event) => {
        lastFrame = Date.now();
        const data = (event as { data?: unknown }).data;
        if (typeof data !== "string" || data === "pong") return;
        let message: Record<string, unknown>;
        try { message = JSON.parse(data); } catch { return; }
        if (message["t"] === "hello") { welcomed = true; failures = 0; return; }
        if (message["t"] === "closing") {
          told = { code: Number(message["code"]), reason: String(message["reason"] ?? "") };
          if (told.code === 1008 && told.reason === "access_revoked") { stop("access_revoked", new FactaError("key_revoked", "The key lost its access to the event stream.", 403)); }
          return;
        }
        if (message["t"] !== "events" || !Array.isArray(message["events"])) return;
        // A hint, never data: skip what we already read through the feed, otherwise read the feed.
        const fresh = (message["events"] as Array<Record<string, unknown>>).some((raw) => {
          const cursor = typeof raw["cursor"] === "string" ? big(raw["cursor"]) : null;
          const id = raw["eventId"];
          return !(typeof id === "string" && seen.has(id)) && (cursor === null || lastCursor === null || cursor > lastCursor);
        });
        if (fresh) requestCatchUp(debounceMs);
      });
      ws.addEventListener("close", (event) => finish(Number((event as { code?: number }).code ?? 1006), String((event as { reason?: string }).reason ?? "")));
      ws.addEventListener("error", () => finish(1006, "error"));
    });
  }

  async function connectLoop() {
    while (live()) {
      let ticket: EventTicket;
      try {
        ticket = await ports.ticket(filters, ctl.signal);
      } catch (error) {
        if (!live()) return;
        if (isAuth(error)) return stop("unauthorized", error);
        if (error instanceof FactaError && (error.code === "billing_events_unsupported" || error.code === "event_stream_unsupported")) return stop("unsupported", error);
        if (error instanceof FactaError && error.status === 400) return stop("fatal", error);
        if (error instanceof DOMException && error.name === "AbortError") return;
        report(error);
        await sleep(backoff(failures++, retryAfterOf(error)), ctl.signal);
        continue;
      }
      if (!live()) return; // closed while the ticket was in flight: never open a socket nobody will close
      let ended: { code: number; reason: string; welcomed: boolean };
      try {
        ended = await session(ticket);
      } catch (error) {
        if (!live()) return;
        report(error);
        await sleep(backoff(failures++, null), ctl.signal);
        continue;
      }
      if (!live()) return;
      if (ended.code === 1008 && ended.reason === "access_revoked") return stop("access_revoked", new FactaError("key_revoked", "The key lost its access to the event stream.", 403));
      if (ended.code === 1000 && ended.reason === "bye") return;
      // 4000 lease_expired, 1008 permissions_changed, 1013 slow_consumer, a drop: reconnect with a NEW ticket.
      const immediate = ended.code === 4000 || (ended.code === 1008 && ended.reason === "permissions_changed");
      await sleep(immediate ? Math.round(minMs * (1 + random() * 0.5)) : backoff(ended.welcomed ? 0 : failures++, null), ctl.signal);
    }
  }

  // The reconciliation runs whatever the socket is doing; a subscription without a socket still follows the feed.
  const reconcile = setInterval(() => requestCatchUp(), reconcileMs);
  timers.add(reconcile);
  looping = connectLoop().catch((error) => stop("fatal", error));
  if (options.signal?.aborted) stop("aborted");

  return {
    stopped,
    close: async () => { stop("closed"); await stopped; },
  };
}
