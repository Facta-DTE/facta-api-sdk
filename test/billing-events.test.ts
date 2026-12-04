import { assert, assertEquals, assertInstanceOf, assertRejects } from "jsr:@std/assert@1";
import { Facta } from "../src/client.ts";
import { FactaError } from "../src/errors.ts";
import { EventCursorExpiredError, isBillingEventName, parseBillingEvent, type BillingEvent } from "../mod.ts";
import { signWebhook } from "../mod.ts";

interface Call { method: string; path: string; search: string; body: unknown; headers: Headers }

const cgOf = (n: number) => `${String(n).padStart(8, "0")}-AAAA-4AAA-8AAA-${String(n).padStart(12, "0")}`;
const uuid = (n: number) => `${String(n).padStart(8, "0")}-bbbb-4bbb-8bbb-${String(n).padStart(12, "0")}`;
const json = (value: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(value), { status, headers });
const err = (code: string, status: number, details?: unknown, headers: Record<string, string> = {}) =>
  json({ error: { code, message: code, ...(details === undefined ? {} : { details }) } }, status, headers);

const FULL = { batchReads: true, billingEvents: 1 };

/** A client over a scripted fetch. `/v1/status` answers `capabilities` unless a route overrides it. */
function harness(routes: (call: Call, n: number) => Response | undefined, capabilities: Record<string, unknown> = FULL) {
  const calls: Call[] = [];
  const fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const call: Call = {
      method: init?.method ?? "GET",
      path: url.pathname.replace(/^.*\/v1/, "/v1"),
      search: url.search,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      headers: new Headers(init?.headers),
    };
    calls.push(call);
    if (call.path === "/v1/status") return Promise.resolve(json({ ok: true, version: "t", ambiente: "00", capabilities }));
    return Promise.resolve(routes(call, calls.length) ?? err("not_found", 404));
  }) as typeof globalThis.fetch;
  const facta = new Facta({ apiKey: "facta_test_a.bbbbbbbbbbbbbbbb", fetch, maxRetries: 0, clock: false, region: false });
  return { facta, calls, nonStatus: () => calls.filter((c) => c.path !== "/v1/status") };
}

const docEvent = (n: number, event = "dte.sealed"): Record<string, unknown> => ({
  event, eventId: uuid(n), cursor: String(n), at: "2026-12-03T10:00:00.000Z", ambiente: "00", estado: "sellado", tipoDte: "01", codigoGeneracion: cgOf(n),
});
const draftEvent = (n: number, at = "2026-12-03T10:00:00.000Z"): Record<string, unknown> => ({
  event: "draft.issued", eventId: uuid(1000 + n), cursor: String(1000 + n), at, ambiente: "00", estado: "emitido", borradorId: uuid(2000 + n), revision: 2,
});
const typed = (raw: Record<string, unknown>): BillingEvent => parseBillingEvent(raw)!;
const row = (code: string) => ({ estado: "sellado", codigoGeneracion: code, numeroControl: "DTE-01-M001P001-000000000000001", tipoDte: "01", fecEmi: "2026-12-03", selloRecibido: "S" });
const noSleep = { sleep: () => Promise.resolve() };

// docs list answer for `?codigos=`
const docsRoute = (call: Call) => {
  if (call.path !== "/v1/dte") return undefined;
  const codes = (new URLSearchParams(call.search).get("codigos") ?? "").split(",").filter(Boolean);
  return json({ documentos: codes.map(row), siguiente: null, noEncontrados: [] });
};

// ── the event grammar ───────────────────────────────────────────────────────

Deno.test("parseBillingEvent types every family and refuses what it does not know", () => {
  const d = parseBillingEvent(docEvent(1));
  assertEquals(d?.event, "dte.sealed");
  assertEquals((d as { codigoGeneracion: string }).codigoGeneracion, cgOf(1));
  const r = parseBillingEvent({ ...docEvent(2, "return.sealed"), eventoId: cgOf(9), mhCode: "096" });
  assertEquals(r?.event, "return.sealed");
  assertEquals((r as { eventoId: string }).eventoId, cgOf(9));
  const dr = parseBillingEvent(draftEvent(3));
  assertEquals((dr as { borradorId: string }).borradorId, uuid(2003));
  assertEquals((dr as { revision: number }).revision, 2);
  // missing ids for the family, unknown name, bad ambiente, not an object
  assertEquals(parseBillingEvent({ ...docEvent(1), codigoGeneracion: undefined }), null);
  assertEquals(parseBillingEvent({ ...draftEvent(1), borradorId: undefined }), null);
  assertEquals(parseBillingEvent({ ...docEvent(1, "dte.teleported") }), null);
  assertEquals(parseBillingEvent({ ...docEvent(1), ambiente: "02" }), null);
  assertEquals(parseBillingEvent("x"), null);
  assert(isBillingEventName("draft.issued") && !isBillingEventName("catalog.customer.updated"));
});

// ── enrichment: batches, never one request per event ────────────────────────

Deno.test("enrichment reads documents in batches of 100: 250 events are 3 document reads", async () => {
  const { facta, nonStatus } = harness(docsRoute);
  const events = Array.from({ length: 250 }, (_, i) => typed(docEvent(i + 1)));
  const outcomes = await facta.enrichEvents(events);
  assertEquals(outcomes.length, 250);
  assert(outcomes.every((o, i) => o.enrichment === "ok" && o.event === events[i] && o.fetchedAt !== undefined));
  assertEquals(nonStatus().length, 3);
  assertEquals(nonStatus().map((c) => new URLSearchParams(c.search).get("codigos")!.split(",").length), [100, 100, 50]);
  assert(nonStatus().every((c) => c.path === "/v1/dte" && !c.search.includes("include")));
});

Deno.test("enrich: false makes zero requests, even for the capability", async () => {
  const { facta, calls } = harness(docsRoute);
  const outcomes = await facta.enrichEvents([typed(docEvent(1)), typed(draftEvent(1))], { enrich: false });
  assertEquals(calls.length, 0);
  assertEquals(outcomes.map((o) => o.enrichment), ["disabled", "disabled"]);
  assertEquals(outcomes[0]?.data, undefined);
});

Deno.test("with the Archivo DTE the groups are 25 codes", async () => {
  const { facta, nonStatus } = harness(docsRoute);
  await facta.enrichEvents(Array.from({ length: 60 }, (_, i) => typed(docEvent(i + 1))), { includeDte: true });
  assertEquals(nonStatus().length, 3);
  assert(nonStatus().every((c) => c.search.includes("include=dte")));
});

Deno.test("a code repeated across events is read once; all its events share the outcome", async () => {
  const { facta, nonStatus } = harness(docsRoute);
  const a = typed(docEvent(1, "dte.signed"));
  const b = typed({ ...docEvent(2, "dte.sealed"), codigoGeneracion: cgOf(1).toLowerCase() });
  const outcomes = await facta.enrichEvents([a, b]);
  assertEquals(nonStatus().length, 1);
  assertEquals(new URLSearchParams(nonStatus()[0]!.search).get("codigos"), cgOf(1));
  assertEquals(outcomes.map((o) => o.enrichment), ["ok", "ok"]);
});

Deno.test("draft events cost one ?ids= read per 100 draft ids, with documents one more; never per event", async () => {
  const { facta, nonStatus } = harness((call) => {
    if (call.path === "/v1/drafts") {
      const ids = (new URLSearchParams(call.search).get("ids") ?? "").split(",");
      return json({ borradores: ids.filter((id) => id !== uuid(2003)).map((id) => ({ borradorId: id, version: 2, estado: "en_revision" })), noEncontrados: ids.includes(uuid(2003)) ? [uuid(2003)] : [] });
    }
    return docsRoute(call);
  });
  const events = [typed(docEvent(1)), typed(docEvent(2)), ...[1, 2, 3].map((n) => typed(draftEvent(n)))];
  const outcomes = await facta.enrichEvents(events);
  assertEquals(nonStatus().length, 2);
  const drafts = nonStatus().find((c) => c.path === "/v1/drafts")!;
  assertEquals(new URLSearchParams(drafts.search).get("ids"), [uuid(2001), uuid(2002), uuid(2003)].join(","));
  assert(!drafts.search.includes("cambiadosDesde"));
  assertEquals(outcomes.map((o) => o.enrichment), ["ok", "ok", "ok", "ok", "unavailable"]);
  assertEquals((outcomes[2]!.data as { id: string; state: string }).state, "en_revision");
  assertEquals(outcomes[4]!.error?.code, "not_found");
});

Deno.test("205 draft events are 3 ids reads (100 each; 25 with the DTE)", async () => {
  const route = (call: Call) => call.path === "/v1/drafts"
    ? json({ borradores: (new URLSearchParams(call.search).get("ids") ?? "").split(",").map((id) => ({ borradorId: id, version: 1, estado: "pendiente" })), noEncontrados: [] })
    : undefined;
  const a = harness(route);
  await a.facta.enrichEvents(Array.from({ length: 205 }, (_, i) => typed(draftEvent(i + 1))));
  assertEquals(a.nonStatus().length, 3);
  const b = harness(route);
  await b.facta.enrichEvents(Array.from({ length: 60 }, (_, i) => typed(draftEvent(i + 1))), { includeDte: true });
  assertEquals(b.nonStatus().length, 3);
  assert(b.nonStatus().every((c) => c.search.includes("include=dte")));
});

Deno.test("getDrafts chunks by include, lowercases and dedupes, and reports noEncontrados", async () => {
  const { facta, nonStatus } = harness((call) => call.path === "/v1/drafts"
    ? json({ borradores: [{ borradorId: uuid(1), version: 1, estado: "emitido" }], noEncontrados: [uuid(2)] })
    : undefined);
  const result = await facta.getDrafts([uuid(1).toUpperCase(), uuid(1), uuid(2)]);
  assertEquals([result.drafts.length, result.noEncontrados], [1, [uuid(2)]]);
  assertEquals(new URLSearchParams(nonStatus()[0]!.search).get("ids"), `${uuid(1)},${uuid(2)}`);
  await facta.getDrafts(Array.from({ length: 120 }, (_, i) => uuid(i + 1)), { include: ["contenido"] });
  assertEquals(nonStatus().length, 4); // 1 + 3 (50 per call)
  await assertRejects(() => facta.getDrafts(["nope"]), TypeError);
  assertEquals(await facta.getDrafts([]), { drafts: [], noEncontrados: [] });
});

Deno.test("codes the server did not find are unavailable (not_found); the event is intact", async () => {
  const { facta } = harness((call) => {
    if (call.path !== "/v1/dte") return undefined;
    return json({ documentos: [row(cgOf(1))], siguiente: null, noEncontrados: [cgOf(2)] });
  });
  const [a, b] = await facta.enrichEvents([typed(docEvent(1)), typed(docEvent(2))]);
  assertEquals(a!.enrichment, "ok");
  assertEquals([b!.enrichment, b!.error?.code, b!.event.eventId], ["unavailable", "not_found", uuid(2)]);
});

Deno.test("a 429 honours Retry-After and then succeeds; the wait is at least what the server asked", async () => {
  let reads = 0;
  const waits: number[] = [];
  const { facta } = harness((call) => {
    if (call.path !== "/v1/dte") return undefined;
    return ++reads === 1 ? err("rate_limited", 429, undefined, { "Retry-After": "7" }) : docsRoute(call);
  });
  const [o] = await facta.enrichEvents([typed(docEvent(1))], { sleep: (ms) => { waits.push(ms); return Promise.resolve(); } });
  assertEquals(o!.enrichment, "ok");
  assertEquals(reads, 2);
  assert(waits.length === 1 && waits[0]! >= 7000, `waited ${waits}`);
});

Deno.test("a persistent 429 leaves the event retryable with its Retry-After, never masked", async () => {
  let reads = 0;
  const { facta } = harness((call) => {
    if (call.path !== "/v1/dte") return undefined;
    reads++;
    return err("rate_limited", 429, undefined, { "Retry-After": "3" });
  });
  const [o] = await facta.enrichEvents([typed(docEvent(1))], { ...noSleep, maxAttempts: 3 });
  assertEquals(reads, 3);
  assertEquals([o!.enrichment, o!.error?.code, o!.error?.status, o!.error?.retryAfterSeconds], ["retryable", "rate_limited", 429, 3]);
  assertEquals(o!.event.eventId, uuid(1));
});

Deno.test("a 403 or a 404 is unavailable and is not retried", async () => {
  for (const [code, status] of [["forbidden_scope", 403], ["not_found", 404]] as const) {
    let reads = 0;
    const { facta } = harness((call) => { if (call.path !== "/v1/dte") return undefined; reads++; return err(code, status); });
    const [o] = await facta.enrichEvents([typed(docEvent(1))], noSleep);
    assertEquals([reads, o!.enrichment, o!.error?.code], [1, "unavailable", code]);
  }
});

Deno.test("retries stop at the deadline", async () => {
  let reads = 0;
  const { facta } = harness((call) => { if (call.path !== "/v1/dte") return undefined; reads++; return err("rate_limited", 429, undefined, { "Retry-After": "20" }); });
  const [o] = await facta.enrichEvents([typed(docEvent(1))], { ...noSleep, deadlineMs: 1000, maxAttempts: 5 });
  assertEquals([reads, o!.enrichment], [1, "retryable"]);
});

Deno.test("a server without batchReads: events come back unavailable, no batch route is called", async () => {
  const { facta, nonStatus } = harness(docsRoute, {});
  const [o] = await facta.enrichEvents([typed(docEvent(1))]);
  assertEquals([o!.enrichment, o!.error?.code], ["unavailable", "batch_reads_unsupported"]);
  assertEquals(nonStatus().length, 0);
});

Deno.test("events that name no document are unavailable without a request", async () => {
  const { facta, calls } = harness(docsRoute);
  const e = typed({ ...docEvent(1, "contingency.sealed"), codigoGeneracion: undefined, eventoId: cgOf(5) });
  const [o] = await facta.enrichEvents([e]);
  assertEquals([o!.enrichment, o!.error?.code], ["unavailable", "no_subject"]);
  assertEquals(calls.filter((c) => c.path === "/v1/dte").length, 0);
});

Deno.test("return events enrich with the TARGET document", async () => {
  const { facta, nonStatus } = harness(docsRoute);
  const e = typed({ ...docEvent(1, "return.sealed"), eventoId: cgOf(50), codigoGeneracion: cgOf(1) });
  const [o] = await facta.enrichEvents([e]);
  assertEquals(new URLSearchParams(nonStatus()[0]!.search).get("codigos"), cgOf(1));
  assertEquals((o!.data as { codigoGeneracion: string }).codigoGeneracion, cgOf(1));
});

Deno.test("processEvents hands outcomes to onEvent in order and stops at a throw", async () => {
  const { facta } = harness(docsRoute);
  const seen: string[] = [];
  await assertRejects(
    () => facta.processEvents([1, 2, 3].map((n) => typed(docEvent(n))), {
      onEvent: (o) => { seen.push(o.event.cursor); if (o.event.cursor === "2") throw new Error("db down"); },
    }),
    Error, "db down",
  );
  assertEquals(seen, ["1", "2"]);
});

// ── webhooks ────────────────────────────────────────────────────────────────

const SECRET = "whsec_test";
async function delivery(payload: Record<string, unknown>) {
  const body = JSON.stringify({ deliveryId: uuid(777), ...payload });
  return { body, signature: await signWebhook(SECRET, body) };
}

Deno.test("handleWebhook verifies FIRST: a bad signature makes no request and no dispatch", async () => {
  const { facta, calls } = harness(docsRoute);
  const { body } = await delivery(docEvent(1));
  let dispatched = false;
  const result = await facta.handleWebhook(body, `t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)}`, SECRET, { onEvent: () => { dispatched = true; } });
  assertEquals(result, { ok: false, reason: "bad_signature" });
  assertEquals([calls.length, dispatched], [0, false]);
});

Deno.test("handleWebhook enriches a billing event by default with one batched read", async () => {
  const { facta, nonStatus } = harness(docsRoute);
  const { body, signature } = await delivery(docEvent(1));
  let got: unknown;
  const result = await facta.handleWebhook(body, signature, SECRET, { onEvent: (h) => { got = h; } });
  assert(result.ok && result.kind === "billing");
  assertEquals(result.outcome.enrichment, "ok");
  assertEquals(result.outcome.event.deliveryId, uuid(777));
  assertEquals(got, result);
  assertEquals(nonStatus().length, 1);
});

Deno.test("handleWebhook with enrich: false makes no request at all", async () => {
  const { facta, calls } = harness(docsRoute);
  const { body, signature } = await delivery(docEvent(1));
  const result = await facta.handleWebhook(body, signature, SECRET, { enrich: false });
  assert(result.ok && result.kind === "billing" && result.outcome.enrichment === "disabled");
  assertEquals(calls.length, 0);
});

Deno.test("handleWebhook passes catalogue and test events through as kind other", async () => {
  const { facta, calls } = harness(docsRoute);
  const { body, signature } = await delivery({ event: "catalog.customer.updated", company: "c", recordId: "r", revision: 3, generation: null, at: "x" });
  const result = await facta.handleWebhook(body, signature, SECRET);
  assert(result.ok && result.kind === "other" && result.delivery.event === "catalog.customer.updated");
  assertEquals(calls.length, 0);
});

Deno.test("handleWebhook: an onEvent failure surfaces so the delivery is retried", async () => {
  const { facta } = harness(docsRoute);
  const { body, signature } = await delivery(docEvent(1));
  await assertRejects(() => facta.handleWebhook(body, signature, SECRET, { onEvent: () => { throw new Error("no commit"); } }), Error, "no commit");
});

Deno.test("webhook registration carries the billing filters and reads them back", async () => {
  const { facta, calls } = harness((call) => call.path === "/v1/webhooks"
    ? json({ webhook: { id: "w1", url: "https://example.com/h", eventos: ["dte.sealed"], ambientes: ["00"], tiposDte: ["01"], origenes: ["api"], incluirBorradores: false, creado: "a", actualizado: "b" }, secreto: "whsec_x" }, 201)
    : undefined);
  const hook = await facta.createWebhook({ url: "https://example.com/h", events: ["dte.sealed"], environments: ["00"], dteTypes: ["01"], origins: ["api"], includeDrafts: false });
  assertEquals(calls[0]!.body, { url: "https://example.com/h", eventos: ["dte.sealed"], ambientes: ["00"], tiposDte: ["01"], origenes: ["api"], incluirBorradores: false });
  assertEquals([hook.environments, hook.dteTypes, hook.origins, hook.includeDrafts], [["00"], ["01"], ["api"], false]);
  // catalogue-only registration is byte-identical to before
  await facta.createWebhook({ url: "https://example.com/h", events: ["catalog.product.updated"] });
  assertEquals(calls[1]!.body, { url: "https://example.com/h", eventos: ["catalog.product.updated"] });
});

// ── the event feed ──────────────────────────────────────────────────────────

Deno.test("listEvents builds the query, types the page and keeps unknown events apart", async () => {
  const { facta, nonStatus } = harness((call) => call.path === "/v1/eventos"
    ? json({ eventos: [docEvent(1), { ...docEvent(2), event: "dte.future" }], siguiente: "5", head: "9", hasMore: true, retentionFloor: "0" })
    : undefined);
  const page = await facta.listEvents({
    since: "4", limit: 50,
    filters: { events: ["dte.sealed", "draft.issued"], tiposDte: ["01", "03"], origins: ["api"], includeDrafts: true },
  });
  const q = new URLSearchParams(nonStatus()[0]!.search);
  assertEquals([q.get("since"), q.get("limit"), q.get("eventos"), q.get("tiposDte"), q.get("origenes"), q.get("incluirBorradores")], ["4", "50", "dte.sealed,draft.issued", "01,03", "api", "true"]);
  assertEquals([page.events.length, page.unknownEvents.length, page.next, page.head, page.hasMore], [1, 1, "5", "9", true]);
  await assertRejects(() => facta.listEvents({ since: "abc" }), TypeError);
  await assertRejects(() => facta.listEvents({ limit: 500 }), TypeError);
});

Deno.test("listEvents: 410 event_cursor_expired is a typed error with the floor and the head", async () => {
  const { facta } = harness((call) => call.path === "/v1/eventos" ? err("event_cursor_expired", 410, { retentionFloor: "40", head: "99" }) : undefined);
  const error = await assertRejects(() => facta.listEvents({ since: "3" }), EventCursorExpiredError);
  assertInstanceOf(error, FactaError);
  assertEquals([error.code, error.status, error.retentionFloor, error.head], ["event_cursor_expired", 410, "40", "99"]);
});

Deno.test("listEvents without capabilities.billingEvents throws a typed unsupported error and calls nothing", async () => {
  const { facta, nonStatus } = harness(() => undefined, { batchReads: true });
  const error = await assertRejects(() => facta.listEvents(), FactaError);
  assertEquals([error.code, error.status, nonStatus().length], ["billing_events_unsupported", 501, 0]);
});

// ── batch reads ─────────────────────────────────────────────────────────────

Deno.test("getDocuments chunks 100 (25 with the DTE), dedupes, keeps order and reports noEncontrados", async () => {
  const { facta, nonStatus } = harness((call) => {
    if (call.path !== "/v1/dte") return undefined;
    const codes = (new URLSearchParams(call.search).get("codigos") ?? "").split(",");
    return json({ documentos: codes.filter((c) => c !== cgOf(3)).map(row), siguiente: null, noEncontrados: codes.includes(cgOf(3)) ? [cgOf(3)] : [] });
  });
  const codes = Array.from({ length: 230 }, (_, i) => cgOf(i + 1));
  const batch = await facta.getDocuments([...codes, cgOf(1).toLowerCase()]);
  assertEquals(nonStatus().length, 3);
  assertEquals(batch.documentos.length, 229);
  assertEquals(batch.noEncontrados, [cgOf(3)]);
  assertEquals(batch.documentos[0]!.codigoGeneracion, cgOf(1));
  await assertRejects(() => facta.getDocuments(["not-a-uuid"]), TypeError);
  assertEquals(await facta.getDocuments([]), { documentos: [], noEncontrados: [] });
});

Deno.test("getDocuments with include dte sends 25 per call", async () => {
  const { facta, nonStatus } = harness(docsRoute);
  await facta.getDocuments(Array.from({ length: 51 }, (_, i) => cgOf(i + 1)), { include: ["dte"] });
  assertEquals(nonStatus().length, 3);
  assert(nonStatus().every((c) => c.search.includes("include=dte")));
});

Deno.test("getDocuments / listDraftsChangedSince / confirmStorage without batchReads throw a typed error and send nothing", async () => {
  const { facta, nonStatus } = harness(() => undefined, {});
  for (const run of [
    () => facta.getDocuments([cgOf(1)]),
    () => facta.listDraftsChangedSince("2026-12-03T00:00:00Z"),
    () => facta.getDrafts([uuid(1)]),
    () => facta.confirmStorage([{ generationCode: cgOf(1), where: "s3", sha256: "a".repeat(64) }]),
  ]) {
    const error = await assertRejects(run, FactaError);
    assertEquals([error.code, error.status], ["batch_reads_unsupported", 501]);
  }
  assertEquals(nonStatus().length, 0);
});

Deno.test("listDraftsChangedSince sends cambiadosDesde and returns the checkpoint; draftChanges follows pages", async () => {
  let page = 0;
  const { facta, nonStatus } = harness((call) => {
    if (call.path !== "/v1/drafts") return undefined;
    page++;
    return page === 1
      ? json({ borradores: [{ borradorId: uuid(1), version: 2, estado: "emitido", codigoGeneracion: cgOf(1), archivoDte: "{}" }], siguiente: "p2", cambiadosHasta: "c1" })
      : json({ borradores: [{ borradorId: uuid(2), version: 1, estado: "pendiente" }], siguiente: null, cambiadosHasta: "c2" });
  });
  const first = await facta.listDraftsChangedSince("2026-12-03T00:00:00Z", { limit: 1, include: ["contenido", "dte"] });
  const q = new URLSearchParams(nonStatus()[0]!.search);
  assertEquals([q.get("cambiadosDesde"), q.get("limite"), q.get("include")], ["2026-12-03T00:00:00Z", "1", "contenido,dte"]);
  assertEquals([first.checkpoint, first.next, first.hasMore, first.drafts[0]!.archivoDte], ["c1", "p2", true, "{}"]);
  page = 0;
  const pages = [];
  for await (const p of facta.draftChanges("2026-12-03T00:00:00Z")) pages.push(p);
  assertEquals(pages.map((p) => p.checkpoint), ["c1", "c2"]);
  assertEquals(new URLSearchParams(nonStatus()[2]!.search).get("cambiadosDesde"), "p2");
});

Deno.test("confirmStorage sends 100 per call and returns per-item results; a bad item does not stop the rest", async () => {
  const { facta, nonStatus } = harness((call) => {
    if (call.path !== "/v1/dte/storage-confirmations") return undefined;
    const items = (call.body as { confirmaciones: Array<{ codigoGeneracion: string }> }).confirmaciones;
    return json({
      resultados: items.map((item, i) => i === 1 && item.codigoGeneracion === cgOf(2)
        ? { ok: false, codigoGeneracion: item.codigoGeneracion, error: { code: "storage_hash_mismatch", message: "m" } }
        : { ok: true, codigoGeneracion: item.codigoGeneracion, confirmado: true, por: "sdk_report", yaConfirmado: false, verificado: true, informado: false, borradoEl: null }),
      confirmadas: 0, fallidas: 0,
    });
  });
  const items = Array.from({ length: 150 }, (_, i) => ({ generationCode: cgOf(i + 1), where: "s3://bucket", sha256: "A".repeat(64) }));
  const result = await facta.confirmStorage(items);
  assertEquals(nonStatus().length, 2);
  assertEquals((nonStatus()[0]!.body as { confirmaciones: unknown[] }).confirmaciones.length, 100);
  assertEquals((nonStatus()[0]!.body as { confirmaciones: Array<Record<string, string>> }).confirmaciones[0], { codigoGeneracion: cgOf(1), donde: "s3://bucket", sha256: "a".repeat(64) });
  assertEquals([result.results.length, result.confirmed, result.failed], [150, 149, 1]);
  assertEquals(result.results[1], { ok: false, codigoGeneracion: cgOf(2), error: { code: "storage_hash_mismatch", message: "m" } });
  await assertRejects(() => facta.confirmStorage([]), TypeError);
  await assertRejects(() => facta.confirmStorage([{ generationCode: "x", where: "s3", sha256: "a".repeat(64) }]), TypeError);
});

Deno.test("per-document methods are unchanged: same routes, no capability read, no deprecation", async () => {
  const { facta, calls } = harness((call) => {
    if (call.path === `/v1/dte/${cgOf(1)}`) return json({ estado: "sellado", codigoGeneracion: cgOf(1) });
    if (call.path === `/v1/dte/${cgOf(1)}/storage-confirmation`) {
      return json({ codigoGeneracion: cgOf(1), confirmado: true, por: "sdk_report", yaConfirmado: false, verificado: false, informado: true, borradoEl: null });
    }
    if (call.path === "/v1/drafts") return json({ borradores: [], siguiente: null });
    if (call.path === "/v1/storage/status") return json({ capabilities: { storageConfirmation: 1 } });
    return undefined;
  });
  await facta.getDocumentStatus(cgOf(1));
  await facta.confirmDocumentStorage(cgOf(1), { where: "s3", sha256: "a".repeat(64) });
  await facta.listDrafts({ limit: 5, include: "contenido" });
  assert(!calls.some((c) => c.path === "/v1/status"), "per-document calls must not read /v1/status");
  assertEquals(calls.filter((c) => c.path === "/v1/dte" || c.path === "/v1/dte/storage-confirmations").length, 0);
  assertEquals(calls.find((c) => c.path === "/v1/drafts")!.search, "?limite=5&include=contenido");
  const source = await Deno.readTextFile("src/client.ts");
  for (const name of ["getDocumentStatus", "confirmDocumentStorage", "listDrafts", "listDocuments"]) {
    const at = source.search(new RegExp(`^  (?:async )?${name}\\(`, "m"));
    assert(at > 0 && !/@deprecated/.test(source.slice(Math.max(0, at - 1500), at)), `${name} must not be deprecated`);
  }
});
