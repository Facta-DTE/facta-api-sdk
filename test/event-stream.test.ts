import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { Facta } from "../src/client.ts";
import { FactaError } from "../src/errors.ts";
import type { CursorStore, EventOutcome, EventSocket, SubscribeEventsOptions } from "../mod.ts";

const cgOf = (n: number) => `${String(n).padStart(8, "0")}-AAAA-4AAA-8AAA-${String(n).padStart(12, "0")}`;
const uuid = (n: number) => `${String(n).padStart(8, "0")}-bbbb-4bbb-8bbb-${String(n).padStart(12, "0")}`;
const json = (value: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(value), { status, headers });
const err = (code: string, status: number, details?: unknown, headers: Record<string, string> = {}) =>
  json({ error: { code, message: code, ...(details === undefined ? {} : { details }) } }, status, headers);
const envelope = (n: number): Record<string, unknown> => ({
  event: "dte.sealed", eventId: uuid(n), cursor: String(n), at: "2026-12-03T10:00:00.000Z", ambiente: "00", estado: "sellado", tipoDte: "01", codigoGeneracion: cgOf(n),
});

class FakeSocket implements EventSocket {
  readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  readonly sent: string[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  constructor(readonly url: string, readonly protocols: string[]) {}
  addEventListener(type: string, listener: (event: unknown) => void) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]); }
  send(data: string) { this.sent.push(data); }
  close(code?: number, reason?: string) { this.closedWith = { ...(code !== undefined ? { code } : {}), ...(reason !== undefined ? { reason } : {}) }; this.emit("close", { code: code ?? 1000, reason: reason ?? "" }); }
  emit(type: string, event: unknown = {}) { for (const l of this.listeners.get(type) ?? []) l(event); }
  message(value: unknown) { this.emit("message", { data: typeof value === "string" ? value : JSON.stringify(value) }); }
  hello() { this.message({ t: "hello", v: 1, leaseUntil: "2099-01-01T00:00:00.000Z", head: "0", limits: {} }); }
  hint(...cursors: number[]) { this.message({ t: "events", v: 1, head: String(Math.max(...cursors)), events: cursors.map(envelope) }); }
  /** What the server does when it ends the connection: `closing`, then the close frame. */
  serverClose(code: number, reason: string) { this.message({ t: "closing", code, reason }); this.emit("close", { code, reason }); }
}

interface World {
  facta: Facta;
  log: number[]; // cursors in the feed
  sockets: FakeSocket[];
  calls: Array<{ method: string; path: string; search: string; body: unknown }>;
  tickets: () => number;
  feedReads: () => number;
  other: () => number;
  sleeps: number[];
  store: CursorStore & { value: string | null; sets: string[] };
  outcomes: EventOutcome[];
  options: (extra?: Partial<SubscribeEventsOptions>) => SubscribeEventsOptions;
  ticketScript: Array<Response | undefined>;
}

function world(capabilities: Record<string, unknown> = { batchReads: true, billingEvents: 1, billingEventStream: 1 }, initial: string | null = "0"): World {
  const log: number[] = [];
  const sockets: FakeSocket[] = [];
  const calls: World["calls"] = [];
  const sleeps: number[] = [];
  const ticketScript: Array<Response | undefined> = [];
  let ticketCount = 0;
  const fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^.*\/v1/, "/v1");
    calls.push({ method: init?.method ?? "GET", path, search: url.search, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    if (path === "/v1/status") return Promise.resolve(json({ ok: true, version: "t", ambiente: "00", capabilities }));
    if (path === "/v1/eventos/ticket") {
      ticketCount++;
      const scripted = ticketScript.shift();
      return Promise.resolve(scripted ?? json({ ticket: `fet1.t${ticketCount}.sig`, url: "wss://events.example/v1/stream", protocolo: "facta.events.v1", version: 1, head: String(log.at(-1) ?? 0) }));
    }
    if (path === "/v1/eventos") {
      const q = url.searchParams;
      const since = q.get("since");
      const limit = Number(q.get("limit") ?? 100);
      if (since === null) return Promise.resolve(json({ eventos: [], siguiente: String(log.at(-1) ?? 0), head: String(log.at(-1) ?? 0), hasMore: false }));
      const rows = log.filter((c) => c > Number(since)).slice(0, limit);
      const next = rows.length > 0 ? String(rows.at(-1)) : since;
      return Promise.resolve(json({ eventos: rows.map(envelope), siguiente: next, head: String(log.at(-1) ?? 0), hasMore: rows.length === limit && log.some((c) => c > Number(next)) }));
    }
    if (path === "/v1/dte") {
      const codes = (url.searchParams.get("codigos") ?? "").split(",").filter(Boolean);
      return Promise.resolve(json({ documentos: codes.map((c) => ({ estado: "sellado", codigoGeneracion: c, numeroControl: "n", tipoDte: "01", fecEmi: "2026-12-03" })), siguiente: null, noEncontrados: [] }));
    }
    return Promise.resolve(err("not_found", 404));
  }) as typeof globalThis.fetch;
  const facta = new Facta({ apiKey: "facta_test_a.bbbbbbbbbbbbbbbb", fetch, maxRetries: 0, clock: false, region: false });
  const store = {
    value: initial,
    sets: [] as string[],
    get() { return this.value; },
    set(cursor: string) { this.value = cursor; this.sets.push(cursor); },
  };
  const outcomes: EventOutcome[] = [];
  return {
    facta, log, sockets, calls, sleeps, store, outcomes, ticketScript,
    tickets: () => ticketCount,
    feedReads: () => calls.filter((c) => c.path === "/v1/eventos").length,
    other: () => calls.filter((c) => c.path !== "/v1/status" && c.path !== "/v1/eventos" && c.path !== "/v1/eventos/ticket").length,
    options: (extra = {}) => ({
      cursorStore: store,
      onEvent: (outcome) => { outcomes.push(outcome); },
      webSocket: (url, protocols) => {
        const socket = new FakeSocket(url, protocols);
        sockets.push(socket);
        queueMicrotask(() => { socket.emit("open"); socket.hello(); });
        return socket;
      },
      sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
      hintDebounceMs: 0,
      reconcileMs: 3_600_000,
      pingMs: 3_600_000,
      enrich: false,
      random: () => 0,
      ...extra,
    }),
  };
}

async function until(condition: () => boolean, what: string, ms = 2000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

Deno.test("catch-up first, then live hints; the cursor moves only through the feed", async () => {
  const w = world();
  w.log.push(1, 2);
  const sub = await w.facta.subscribeEvents(w.options());
  await until(() => w.outcomes.length === 2, "catch-up");
  assertEquals(w.outcomes.map((o) => o.event.cursor), ["1", "2"]);
  assertEquals(w.store.value, "2");
  // a live event: the hint arrives, the feed is read, the event is delivered once
  w.log.push(3);
  w.sockets[0]!.hint(3);
  await until(() => w.outcomes.length === 3, "live event");
  assertEquals(w.outcomes[2]!.event.cursor, "3");
  assertEquals(w.store.value, "3");
  assertEquals(w.outcomes.every((o) => o.enrichment === "disabled"), true);
  await sub.close();
  assertEquals((await sub.stopped).reason, "closed");
  assert(w.sockets[0]!.sent.includes(JSON.stringify({ t: "bye" })));
});

Deno.test("the ticket travels as a subprotocol by default (never in the URL) and in the URL on request", async () => {
  const a = world();
  const subA = await a.facta.subscribeEvents(a.options());
  await until(() => a.sockets.length === 1, "socket");
  assertEquals(a.sockets[0]!.url, "wss://events.example/v1/stream");
  assertEquals(a.sockets[0]!.protocols, ["facta.events.v1", "facta-ticket.fet1.t1.sig"]);
  await subA.close();
  const b = world();
  const subB = await b.facta.subscribeEvents(b.options({ ticketIn: "url" }));
  await until(() => b.sockets.length === 1, "socket");
  assertEquals(b.sockets[0]!.url, "wss://events.example/v1/stream?ticket=fet1.t1.sig");
  assertEquals(b.sockets[0]!.protocols, ["facta.events.v1"]);
  await subB.close();
});

Deno.test("the ticket request carries the filters as lists", async () => {
  const w = world();
  const sub = await w.facta.subscribeEvents(w.options({ filters: { events: ["dte.sealed"], tiposDte: ["01"], origins: ["api"], includeDrafts: false } }));
  await until(() => w.tickets() === 1, "ticket");
  assertEquals(w.calls.find((c) => c.path === "/v1/eventos/ticket")!.body, { eventos: ["dte.sealed"], tiposDte: ["01"], origenes: ["api"], incluirBorradores: false });
  await sub.close();
});

Deno.test("a hint for what was already read makes no read; a hint dedupes against catch-up", async () => {
  const w = world();
  w.log.push(1, 2);
  const sub = await w.facta.subscribeEvents(w.options());
  await until(() => w.outcomes.length === 2, "catch-up");
  const reads = w.feedReads();
  w.sockets[0]!.hint(1, 2); // already read through the feed
  await settle();
  assertEquals([w.feedReads(), w.outcomes.length], [reads, 2]);
  // a hint that arrives together with the catch-up that already covers it is delivered once
  w.log.push(3);
  w.sockets[0]!.hint(3);
  w.sockets[0]!.hint(3);
  await until(() => w.outcomes.length === 3, "event 3");
  await settle();
  assertEquals(w.outcomes.map((o) => o.event.cursor), ["1", "2", "3"]);
  await sub.close();
});

Deno.test("hints that arrive during the catch-up are buffered into one more read, nothing is lost", async () => {
  const w = world();
  w.log.push(1);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const sub = await w.facta.subscribeEvents(w.options({
    onEvent: async (o) => { if (o.event.cursor === "1") await gate; w.outcomes.push(o); },
  }));
  await until(() => w.sockets.length === 1, "socket");
  await settle();
  w.log.push(2);
  w.sockets[0]!.hint(2); // while the handler of event 1 is still running
  await settle();
  assertEquals(w.store.value, "0"); // nothing checkpointed before the handler succeeded
  release();
  await until(() => w.outcomes.length === 2, "both events");
  assertEquals(w.outcomes.map((o) => o.event.cursor), ["1", "2"]);
  assertEquals(w.store.value, "2");
  await sub.close();
});

Deno.test("a lost hint is recovered by the periodic reconciliation", async () => {
  const w = world();
  const sub = await w.facta.subscribeEvents(w.options({ reconcileMs: 25 }));
  await until(() => w.sockets.length === 1, "socket");
  w.log.push(1); // no hint is ever sent
  await until(() => w.outcomes.length === 1, "reconciliation");
  assertEquals(w.store.value, "1");
  await sub.close();
});

Deno.test("a hint is never checkpointed over a gap: only the feed moves the cursor", async () => {
  const w = world();
  w.log.push(1, 2, 3);
  const sub = await w.facta.subscribeEvents(w.options());
  await until(() => w.outcomes.length === 3, "catch-up");
  // hint for event 9 arrives but the feed does not have it yet and 7, 8 are missing
  w.sockets[0]!.hint(9);
  await settle();
  assert(w.store.sets.every((c) => Number(c) <= 3), `stored ${w.store.sets}`);
  assertEquals(w.outcomes.length, 3);
  await sub.close();
});

Deno.test("lease_expired (4000) reconnects with a NEW ticket and catches up", async () => {
  const w = world();
  const sub = await w.facta.subscribeEvents(w.options());
  await until(() => w.sockets.length === 1, "socket");
  w.log.push(1);
  w.sockets[0]!.serverClose(4000, "lease_expired");
  await until(() => w.sockets.length === 2, "reconnect");
  assertEquals(w.tickets(), 2);
  assertEquals(w.sockets[1]!.protocols[1], "facta-ticket.fet1.t2.sig");
  await until(() => w.outcomes.length === 1, "catch-up after reconnect");
  await sub.close();
});

Deno.test("permissions_changed also reconnects with a fresh ticket; slow_consumer backs off", async () => {
  const w = world();
  const sub = await w.facta.subscribeEvents(w.options());
  await until(() => w.sockets.length === 1, "socket");
  w.sockets[0]!.serverClose(1008, "permissions_changed");
  await until(() => w.sockets.length === 2, "reconnect 1");
  w.sockets[1]!.serverClose(1013, "slow_consumer");
  await until(() => w.sockets.length === 3, "reconnect 2");
  assertEquals(w.tickets(), 3);
  assert(w.sleeps.every((ms) => ms >= 1000 && ms <= 60_000), `sleeps ${w.sleeps}`);
  await sub.close();
});

Deno.test("access_revoked stops for good: no new ticket, stopped says why", async () => {
  const w = world();
  const errors: unknown[] = [];
  const sub = await w.facta.subscribeEvents(w.options({ onError: (e) => errors.push(e) }));
  await until(() => w.sockets.length === 1, "socket");
  w.sockets[0]!.serverClose(1008, "access_revoked");
  const info = await sub.stopped;
  assertEquals(info.reason, "access_revoked");
  assertEquals(w.tickets(), 1);
  assertEquals(w.sockets.length, 1);
  assert(errors[0] instanceof FactaError);
});

Deno.test("a 429 on the ticket waits at least Retry-After, then connects with a fresh ticket", async () => {
  const w = world();
  w.ticketScript.push(err("rate_limited", 429, undefined, { "Retry-After": "7" }));
  const sub = await w.facta.subscribeEvents(w.options());
  await until(() => w.sockets.length === 1, "socket after 429");
  assertEquals(w.tickets(), 2);
  assert(w.sleeps.some((ms) => ms >= 7000), `sleeps ${w.sleeps}`);
  await sub.close();
});

Deno.test("a 429 that names details.retryAfter is honoured too", async () => {
  const w = world();
  w.ticketScript.push(err("rate_limited", 429, { retryAfter: 11 }));
  const sub = await w.facta.subscribeEvents(w.options());
  await until(() => w.sockets.length === 1, "socket after 429");
  assert(w.sleeps.some((ms) => ms >= 11_000), `sleeps ${w.sleeps}`);
  await sub.close();
});

Deno.test("401 and 403 on the ticket stop the subscription; a 503 is retried", async () => {
  for (const [status, code] of [[401, "invalid_api_key"], [403, "forbidden_scope"]] as const) {
    const w = world();
    w.ticketScript.push(err(code, status));
    const sub = await w.facta.subscribeEvents(w.options());
    assertEquals((await sub.stopped).reason, "unauthorized");
    assertEquals([w.tickets(), w.sockets.length], [1, 0]);
  }
  const w = world();
  w.ticketScript.push(err("service_unavailable", 503));
  const sub = await w.facta.subscribeEvents(w.options());
  await until(() => w.sockets.length === 1, "socket after 503");
  await sub.close();
});

Deno.test("a handler failure keeps the cursor and the page is retried", async () => {
  const w = world();
  w.log.push(1);
  let failures = 1;
  const errors: unknown[] = [];
  const sub = await w.facta.subscribeEvents(w.options({
    onEvent: (o) => { if (failures-- > 0) throw new Error("db down"); w.outcomes.push(o); },
    onError: (e) => errors.push(e),
  }));
  await until(() => w.outcomes.length === 1, "retry after the failure");
  assertEquals(errors.length, 1);
  assertEquals(w.store.sets, ["1"]); // stored once, only after success
  await sub.close();
});

Deno.test("an expired cursor stops with cursor_expired", async () => {
  const w = world();
  const original = w.facta.listEvents.bind(w.facta);
  const { EventCursorExpiredError } = await import("../mod.ts");
  w.facta.listEvents = () => Promise.reject(new EventCursorExpiredError("old", 410, { head: "9", retentionFloor: "5" }));
  const sub = await w.facta.subscribeEvents(w.options());
  const info = await sub.stopped;
  assertEquals(info.reason, "cursor_expired");
  w.facta.listEvents = original;
});

Deno.test("an empty store starts from now: nothing old is delivered, the head becomes the cursor", async () => {
  const w = world({ batchReads: true, billingEvents: 1, billingEventStream: 1 }, null);
  w.log.push(1, 2, 3);
  const sub = await w.facta.subscribeEvents(w.options());
  await until(() => w.store.value !== null, "initial cursor");
  assertEquals([w.store.value, w.outcomes.length], ["3", 0]);
  await sub.close();
});

Deno.test("enrichment batches: 250 events are 3 document reads; enrich: false makes none", async () => {
  const on = world();
  for (let i = 1; i <= 250; i++) on.log.push(i);
  const subOn = await on.facta.subscribeEvents(on.options({ enrich: true, pageSize: 200 }));
  await until(() => on.outcomes.length === 250, "250 events");
  assert(on.outcomes.every((o) => o.enrichment === "ok"));
  assertEquals(on.calls.filter((c) => c.path === "/v1/dte").length, 3); // 200-event page = 2 reads, 50-event page = 1
  await subOn.close();
  const off = world();
  for (let i = 1; i <= 250; i++) off.log.push(i);
  const subOff = await off.facta.subscribeEvents(off.options({ enrich: false, pageSize: 200 }));
  await until(() => off.outcomes.length === 250, "250 events");
  assertEquals(off.other(), 0);
  await subOff.close();
});

Deno.test("without capabilities.billingEventStream nothing is opened and the error is typed", async () => {
  const w = world({ batchReads: true, billingEvents: 1 });
  const error = await assertRejects(() => w.facta.subscribeEvents(w.options()), FactaError);
  assertEquals([error.code, error.status, w.tickets(), w.sockets.length], ["event_stream_unsupported", 501, 0, 0]);
  const none = world({});
  const error2 = await assertRejects(() => none.facta.subscribeEvents(none.options()), FactaError);
  assertEquals(error2.code, "billing_events_unsupported");
});

Deno.test("signal aborts the subscription and closes the socket; close() is idempotent", async () => {
  const w = world();
  const ctl = new AbortController();
  const sub = await w.facta.subscribeEvents(w.options({ signal: ctl.signal }));
  await until(() => w.sockets.length === 1, "socket");
  ctl.abort();
  assertEquals((await sub.stopped).reason, "aborted");
  assert(w.sockets[0]!.closedWith !== null);
  await sub.close();
  await sub.close();
});

Deno.test("requires a cursorStore and an onEvent; unknown frames and binary data are ignored", async () => {
  const w = world();
  await assertRejects(() => w.facta.subscribeEvents({ ...w.options(), cursorStore: undefined as unknown as CursorStore }), TypeError);
  await assertRejects(() => w.facta.subscribeEvents({ ...w.options(), onEvent: undefined as unknown as SubscribeEventsOptions["onEvent"] }), TypeError);
  const sub = await w.facta.subscribeEvents(w.options());
  await until(() => w.sockets.length === 1, "socket");
  w.sockets[0]!.message("pong");
  w.sockets[0]!.message("not json");
  w.sockets[0]!.emit("message", { data: new Uint8Array([1]) });
  w.sockets[0]!.message({ t: "future", v: 2 });
  await settle();
  await sub.close();
});
