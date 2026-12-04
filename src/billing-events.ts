// Billing events (document and draft state changes) and their batched enrichment.
//
// A billing event, whether it arrives in a webhook or in `GET /v1/eventos`, carries ids and states only:
// never a receiver, an amount, a line or a file. The SDK can read the document or draft for you, and by
// default it does so IN BATCHES: all the document codes of a group of events go in one
// `GET /v1/dte?codigos=` call (100 per call, 25 with the Archivo DTE) and all the draft events of the group
// in one `GET /v1/drafts?cambiadosDesde=` read, never one request per event. `enrich: false` makes none.
//
// This module is pure: the network goes through `EnrichPorts`, so it is tested without a server.

import { FactaError } from "./errors.ts";
import type { Draft } from "./drafts.ts";
import type { DocumentRow } from "./types.ts";

// ── the event catalogue ─────────────────────────────────────────────────────

/** The billing events the server emits. The catalogue (customer/product) events are `WEBHOOK_EVENTS`. */
export const BILLING_EVENT_NAMES = [
  "dte.signed",
  "dte.rejected",
  "dte.sealed",
  "dte.abandoned",
  "dte.invalidated",
  "contingency.sealed",
  "invalidation.sealed",
  "return.signed",
  "return.rejected",
  "return.sealed",
  "draft.created",
  "draft.updated",
  "draft.claimed",
  "draft.returned",
  "draft.issuing",
  "draft.pending",
  "draft.issued",
  "draft.discarded",
  "draft.cancelled",
  "draft.expired",
] as const;
export type BillingEventName = (typeof BILLING_EVENT_NAMES)[number];

export const BILLING_STATES = [
  "firmado", "sellado", "rechazado", "descartado", "invalidado",
  "pendiente", "en_revision", "emitiendo", "emitido", "cancelado", "vencido", "devuelto",
] as const;
export type BillingState = (typeof BILLING_STATES)[number];

export const BILLING_ORIGINS = ["api", "app", "operator", "unknown"] as const;
export type BillingOrigin = (typeof BILLING_ORIGINS)[number];

type DocumentEventName = "dte.signed" | "dte.rejected" | "dte.sealed" | "dte.abandoned" | "dte.invalidated";
type EventDocumentEventName = "contingency.sealed" | "invalidation.sealed" | "return.signed" | "return.rejected" | "return.sealed";
type DraftEventName = Extract<BillingEventName, `draft.${string}`>;

/** What every billing event carries. The field names are the wire's (they are the ids you will compare with the documentation). */
export interface BillingEventBase {
  /** Identifies the transition on every channel (webhook, feed): dedupe on it. */
  eventId: string;
  /** Position in the company's event feed (a decimal string, never a number). Pass it as `since`. */
  cursor: string;
  /** When it happened (UTC, milliseconds). */
  at: string;
  ambiente: "00" | "01";
  estado?: BillingState;
  tipoDte?: string;
  origin?: BillingOrigin;
  /** Only on a webhook delivery: identifies the delivery attempt, not the transition. */
  deliveryId?: string;
}

/** A document transition. `codigoGeneracion` is in upper case. */
export interface DocumentEvent<N extends DocumentEventName = DocumentEventName> extends BillingEventBase {
  event: N;
  codigoGeneracion: string;
  numeroControl?: string;
  /** The Hacienda code of a rejection (two or three digits), never its text. */
  mhCode?: string;
}

/** An invalidation, contingency or return event: `eventoId` is the event's own code; `codigoGeneracion` the target document. */
export interface DocumentEventRecord<N extends EventDocumentEventName = EventDocumentEventName> extends BillingEventBase {
  event: N;
  eventoId: string;
  codigoGeneracion?: string;
  numeroControl?: string;
  mhCode?: string;
}

/** A draft transition. `codigoGeneracion` is present on `draft.issued` when the server knows it. */
export interface DraftEvent<N extends DraftEventName = DraftEventName> extends BillingEventBase {
  event: N;
  borradorId: string;
  revision?: number;
  codigoGeneracion?: string;
  numeroControl?: string;
}

type EventFor<N extends BillingEventName> = N extends DocumentEventName ? DocumentEvent<N>
  : N extends EventDocumentEventName ? DocumentEventRecord<N>
  : N extends DraftEventName ? DraftEvent<N>
  : never;

/** A billing event, discriminated by `event`. */
export type BillingEvent = { [N in BillingEventName]: EventFor<N> }[BillingEventName];

const NAMES: ReadonlySet<string> = new Set(BILLING_EVENT_NAMES);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => typeof value === "string" && value !== "" ? value : undefined;

/** `true` when `name` is one of the billing events. */
export function isBillingEventName(name: unknown): name is BillingEventName {
  return typeof name === "string" && NAMES.has(name);
}

/**
 * The typed event of a wire envelope (webhook body or one row of `GET /v1/eventos`), or `null` when it is not
 * a billing event this SDK knows or lacks the ids its family needs. A server that adds an event later is
 * `null` here, not an error: the feed keeps moving and `listEvents` reports it in `unknownEvents`.
 */
export function parseBillingEvent(raw: unknown): BillingEvent | null {
  if (!isObject(raw) || !isBillingEventName(raw["event"])) return null;
  const eventId = text(raw["eventId"]);
  const cursor = text(raw["cursor"]);
  const at = text(raw["at"]);
  const ambiente = raw["ambiente"];
  if (eventId === undefined || cursor === undefined || at === undefined || (ambiente !== "00" && ambiente !== "01")) return null;
  const base: BillingEventBase = { eventId, cursor, at, ambiente };
  const estado = text(raw["estado"]);
  if (estado !== undefined && (BILLING_STATES as readonly string[]).includes(estado)) base.estado = estado as BillingState;
  const tipoDte = text(raw["tipoDte"]);
  if (tipoDte !== undefined) base.tipoDte = tipoDte;
  const origin = text(raw["origin"]);
  if (origin !== undefined && (BILLING_ORIGINS as readonly string[]).includes(origin)) base.origin = origin as BillingOrigin;
  const deliveryId = text(raw["deliveryId"]);
  if (deliveryId !== undefined) base.deliveryId = deliveryId;
  const event = raw["event"];
  const codigoGeneracion = text(raw["codigoGeneracion"]);
  const numeroControl = text(raw["numeroControl"]);
  const mhCode = text(raw["mhCode"]);
  if (event.startsWith("dte.")) {
    if (codigoGeneracion === undefined) return null;
    return { ...base, event, codigoGeneracion, ...(numeroControl ? { numeroControl } : {}), ...(mhCode ? { mhCode } : {}) } as BillingEvent;
  }
  if (event.startsWith("draft.")) {
    const borradorId = text(raw["borradorId"]);
    if (borradorId === undefined) return null;
    return {
      ...base, event, borradorId,
      ...(typeof raw["revision"] === "number" ? { revision: raw["revision"] } : {}),
      ...(codigoGeneracion ? { codigoGeneracion } : {}), ...(numeroControl ? { numeroControl } : {}),
    } as BillingEvent;
  }
  const eventoId = text(raw["eventoId"]);
  if (eventoId === undefined) return null;
  return {
    ...base, event, eventoId,
    ...(codigoGeneracion ? { codigoGeneracion } : {}), ...(numeroControl ? { numeroControl } : {}), ...(mhCode ? { mhCode } : {}),
  } as BillingEvent;
}

// ── listEvents ──────────────────────────────────────────────────────────────

export interface EventFilters {
  /** Event names; omit for every document event. */
  events?: readonly BillingEventName[];
  /** Document types (`"01"`, `"03"`…). An event with no type (contingency, return) never matches this filter. */
  tiposDte?: readonly string[];
  origins?: readonly BillingOrigin[];
  /** Required to receive `draft.*` events (they also need the `draft` or `drafts:read` scope). */
  includeDrafts?: boolean;
}

export interface ListEventsOptions {
  /** The `next` of the previous page. Omit it to start from now (an empty page whose `next` is the head); `"0"` reads from the oldest retained event. */
  since?: string;
  filters?: EventFilters;
  /** 1 to 200; the server default is 100. */
  limit?: number;
  signal?: AbortSignal;
}

export interface EventPage {
  events: BillingEvent[];
  /** Pass it as `since` for the next page. */
  next: string;
  /** The last cursor of the company. */
  head: string;
  /** `true` when more is waiting; a page can be empty and still say so (the server skipped events your filters exclude). */
  hasMore: boolean;
  /** The highest cursor retention already removed; `null` when nothing was. */
  retentionFloor: string | null;
  /** Envelopes of an event this SDK does not know yet (a newer server). They are skipped, not lost; `next` already moves past them. */
  unknownEvents: Record<string, unknown>[];
}

/** `GET /v1/eventos` answered 410: your cursor is older than the 30 days Facta keeps. List the documents again and continue from `head`. */
export class EventCursorExpiredError extends FactaError {
  readonly retentionFloor: string | null;
  readonly head: string | null;
  constructor(message: string, status: number, details: unknown) {
    super("event_cursor_expired", message, status, details);
    const d = isObject(details) ? details : {};
    this.retentionFloor = text(d["retentionFloor"]) ?? null;
    this.head = text(d["head"]) ?? null;
  }
}

/** The query string of `GET /v1/eventos`. */
export function eventsQuery(options: ListEventsOptions): URLSearchParams {
  const query = new URLSearchParams();
  if (options.since !== undefined) {
    if (!/^[0-9]{1,18}$/.test(options.since)) throw new TypeError("since is the `next` cursor Facta returned (digits only).");
    query.set("since", options.since);
  }
  if (options.limit !== undefined) {
    if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 200) throw new TypeError("limit must be an integer from 1 through 200.");
    query.set("limit", String(options.limit));
  }
  const filters = options.filters ?? {};
  if (filters.events !== undefined && filters.events.length > 0) {
    for (const name of filters.events) if (!isBillingEventName(name)) throw new TypeError(`Unknown billing event «${String(name)}».`);
    query.set("eventos", filters.events.join(","));
  }
  if (filters.tiposDte !== undefined && filters.tiposDte.length > 0) query.set("tiposDte", filters.tiposDte.join(","));
  if (filters.origins !== undefined && filters.origins.length > 0) query.set("origenes", filters.origins.join(","));
  if (filters.includeDrafts !== undefined) query.set("incluirBorradores", String(filters.includeDrafts));
  return query;
}

export function eventPageOf(payload: unknown): EventPage {
  if (!isObject(payload) || !Array.isArray(payload["eventos"]) || typeof payload["siguiente"] !== "string") {
    throw new FactaError("internal_error", "La respuesta de eventos no tiene la forma esperada.", 502);
  }
  const events: BillingEvent[] = [];
  const unknownEvents: Record<string, unknown>[] = [];
  for (const row of payload["eventos"]) {
    const parsed = parseBillingEvent(row);
    if (parsed !== null) events.push(parsed);
    else if (isObject(row)) unknownEvents.push(row);
  }
  return {
    events,
    next: payload["siguiente"],
    head: typeof payload["head"] === "string" ? payload["head"] : payload["siguiente"],
    hasMore: payload["hasMore"] === true,
    retentionFloor: typeof payload["retentionFloor"] === "string" ? payload["retentionFloor"] : null,
    unknownEvents,
  };
}

// ── enrichment ──────────────────────────────────────────────────────────────

/**
 * - `ok`: `data` is the document row or draft read now.
 * - `disabled`: `enrich: false`; no request was made.
 * - `unavailable`: this key cannot read it (403), it is not there (404, `noEncontrados`, a draft the delta does not show), the event names no document (`no_subject`) or the server lacks the batch routes. Asking again will not change it.
 * - `retryable`: a 429, a 5xx, a network failure or a draft too new to show: the event is intact, call `enrichEvents` again later.
 */
export type EnrichmentState = "ok" | "disabled" | "unavailable" | "retryable";

export interface EnrichmentError {
  /** A server error code, or `batch_reads_unsupported`, `no_subject`, `not_found`, `draft_not_visible_yet`, `draft_not_in_delta`. */
  code: string;
  status?: number;
  retryAfterSeconds?: number;
}

/**
 * An event with what its key may read about the subject. `data` is the LATEST snapshot, not the state at
 * the event's time. For `return.*`, `contingency.sealed` and `invalidation.sealed` it is the TARGET document
 * (`codigoGeneracion`), not the event itself. `data` is never fetched for an event that has no subject id.
 */
export interface EventOutcome {
  event: BillingEvent;
  data?: DocumentRow | Draft;
  enrichment: EnrichmentState;
  /** When the read that produced `data` (or the failure) answered. */
  fetchedAt?: string;
  error?: EnrichmentError;
}

export interface EnrichOptions {
  /** Default `true`. `false` makes ZERO extra requests: every outcome is `disabled`. */
  enrich?: boolean;
  /** Ask for the Archivo DTE too (`include=dte`: needs the `download` scope, 25 per call instead of 100). Default `false`. */
  includeDte?: boolean;
  /** Parallel reads (document chunks, the draft read). Default 2. */
  concurrency?: number;
  /** Attempts per read when it fails with a 429 or a transient error. Default 3. */
  maxAttempts?: number;
  /** Total time budget for retries, ms. Default 30 000. */
  deadlineMs?: number;
  /** Most draft pages one group may read. Default 5 (200 drafts each). */
  maxDraftPages?: number;
  signal?: AbortSignal;
  /** Replaces the wait between attempts (for tests). */
  sleep?: (ms: number) => Promise<void>;
}

/** The reads enrichment needs; the client implements them with its own key and the batch routes. */
export interface EnrichPorts {
  /** `capabilities.batchReads` of this server. May throw on a transient failure. */
  supported(): Promise<boolean>;
  documents(codes: string[], includeDte: boolean): Promise<{ documentos: DocumentRow[]; noEncontrados: string[] }>;
  /** Drafts changed since an ISO instant, following pages up to `maxPages`. `complete` is false when the cap stopped it. */
  drafts(sinceIso: string, includeDte: boolean, maxPages: number): Promise<{ drafts: Draft[]; complete: boolean }>;
  now(): Date;
  random(): number;
}

export const ENRICH_DOCUMENTS_PER_CALL = 100;
export const ENRICH_DOCUMENTS_WITH_DTE_PER_CALL = 25;
/** A draft written within this many ms may not show in the delta yet (the server delivers the last two seconds on the next call). */
const DRAFT_VISIBILITY_LAG_MS = 5_000;

const TRANSIENT = new Set(["rate_limited", "service_unavailable", "mh_unreachable", "correlative_unavailable", "storage_unavailable", "data_grant_unavailable", "data_epoch_stale", "network_error", "idempotency_in_flight"]);
const isTransient = (error: FactaError) => error.status === 429 || error.status >= 500 || error.status === 0 || TRANSIENT.has(error.code);

function failure(error: unknown): { state: "unavailable" | "retryable"; error: EnrichmentError } {
  if (error instanceof FactaError) {
    const retry = error.retryAfterSeconds;
    return {
      state: isTransient(error) ? "retryable" : "unavailable",
      error: { code: error.code, ...(error.status > 0 ? { status: error.status } : {}), ...(retry !== null ? { retryAfterSeconds: retry } : {}) },
    };
  }
  if (error instanceof DOMException && error.name === "AbortError") throw error;
  return { state: "retryable", error: { code: "network_error" } };
}

async function pool<T>(tasks: Array<() => Promise<T>>, concurrency: number): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), tasks.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= tasks.length) return;
      await tasks[index]!();
    }
  });
  await Promise.all(workers);
}

/**
 * Enrich a group of events in batches. One read per ≤100 document codes and one draft read per group, never
 * one per event. Returns one outcome per event, in the order given; an event is never dropped or masked by a
 * failed read.
 */
export async function enrichEvents(events: readonly BillingEvent[], ports: EnrichPorts, options: EnrichOptions = {}): Promise<EventOutcome[]> {
  const outcomes: EventOutcome[] = events.map((event) => ({ event, enrichment: "disabled" }));
  if (options.enrich === false || events.length === 0) return outcomes;
  const includeDte = options.includeDte === true;
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const deadline = ports.now().getTime() + (options.deadlineMs ?? 30_000);
  const wait = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const docIndex = new Map<string, number[]>();
  const draftIndex = new Map<string, number[]>();
  events.forEach((event, index) => {
    if (event.event.startsWith("draft.")) {
      const id = (event as DraftEvent).borradorId.toLowerCase();
      draftIndex.set(id, [...(draftIndex.get(id) ?? []), index]);
      return;
    }
    const code = (event as { codigoGeneracion?: string }).codigoGeneracion?.toUpperCase();
    if (code !== undefined) docIndex.set(code, [...(docIndex.get(code) ?? []), index]);
    else outcomes[index] = { event, enrichment: "unavailable", error: { code: "no_subject" } };
  });
  // A draft.issued that also names its document is read as a draft (one read per group); its document stays one list call away.

  const settle = (indices: number[], patch: Omit<EventOutcome, "event">) => {
    for (const index of indices) outcomes[index] = { event: events[index]!, ...patch };
  };

  let supported: boolean;
  try {
    supported = await ports.supported();
  } catch (cause) {
    const { state, error } = failure(cause);
    for (const index of [...docIndex.values(), ...draftIndex.values()].flat()) outcomes[index] = { event: events[index]!, enrichment: state, error, fetchedAt: ports.now().toISOString() };
    return outcomes;
  }
  if (!supported) {
    for (const index of [...docIndex.values(), ...draftIndex.values()].flat()) {
      outcomes[index] = { event: events[index]!, enrichment: "unavailable", error: { code: "batch_reads_unsupported" }, fetchedAt: ports.now().toISOString() };
    }
    return outcomes;
  }

  // Retries a read on a 429 / transient failure, honouring Retry-After, within the deadline.
  async function attempt<R>(read: () => Promise<R>): Promise<{ ok: true; value: R } | { ok: false; state: "unavailable" | "retryable"; error: EnrichmentError }> {
    for (let n = 1;; n++) {
      try {
        return { ok: true, value: await read() };
      } catch (cause) {
        const failed = failure(cause);
        if (failed.state === "unavailable" || n >= maxAttempts) return { ok: false, ...failed };
        const asked = failed.error.retryAfterSeconds;
        const backoff = Math.min(250 * 2 ** (n - 1), 4_000) * (0.5 + ports.random() / 2);
        const delay = Math.max(backoff, asked === undefined ? 0 : Math.min(asked, 30) * 1000);
        if (ports.now().getTime() + delay > deadline) return { ok: false, ...failed };
        await wait(delay);
      }
    }
  }

  const tasks: Array<() => Promise<void>> = [];
  const codes = [...docIndex.keys()];
  const perCall = includeDte ? ENRICH_DOCUMENTS_WITH_DTE_PER_CALL : ENRICH_DOCUMENTS_PER_CALL;
  for (let start = 0; start < codes.length; start += perCall) {
    const chunk = codes.slice(start, start + perCall);
    tasks.push(async () => {
      const result = await attempt(() => ports.documents(chunk, includeDte));
      const fetchedAt = ports.now().toISOString();
      if (!result.ok) {
        for (const code of chunk) settle(docIndex.get(code)!, { enrichment: result.state, error: result.error, fetchedAt });
        return;
      }
      const found = new Map(result.value.documentos.map((row) => [row.codigoGeneracion.toUpperCase(), row]));
      for (const code of chunk) {
        const row = found.get(code);
        settle(docIndex.get(code)!, row !== undefined
          ? { enrichment: "ok", data: row, fetchedAt }
          : { enrichment: "unavailable", error: { code: "not_found" }, fetchedAt });
      }
    });
  }
  if (draftIndex.size > 0) {
    tasks.push(async () => {
      const draftEvents = [...draftIndex.values()].flat().map((index) => events[index]!);
      const earliest = Math.min(...draftEvents.map((event) => Date.parse(event.at)).filter(Number.isFinite));
      const since = new Date((Number.isFinite(earliest) ? earliest : ports.now().getTime()) - 1).toISOString();
      const result = await attempt(() => ports.drafts(since, includeDte, options.maxDraftPages ?? 5));
      const fetchedAt = ports.now().toISOString();
      if (!result.ok) {
        for (const indices of draftIndex.values()) settle(indices, { enrichment: result.state, error: result.error, fetchedAt });
        return;
      }
      const found = new Map(result.value.drafts.map((draft) => [draft.id.toLowerCase(), draft]));
      for (const [id, indices] of draftIndex) {
        const draft = found.get(id);
        if (draft !== undefined) { settle(indices, { enrichment: "ok", data: draft, fetchedAt }); continue; }
        // Not in the delta: too new to show yet, cut by the page cap, or a draft a person has open / that the delta leaves out.
        const young = indices.some((index) => ports.now().getTime() - Date.parse(events[index]!.at) < DRAFT_VISIBILITY_LAG_MS);
        if (young) settle(indices, { enrichment: "retryable", error: { code: "draft_not_visible_yet" }, fetchedAt });
        else if (!result.value.complete) settle(indices, { enrichment: "retryable", error: { code: "draft_not_in_delta" }, fetchedAt });
        else settle(indices, { enrichment: "unavailable", error: { code: "draft_not_in_delta" }, fetchedAt });
      }
    });
  }
  await pool(tasks, options.concurrency ?? 2);
  return outcomes;
}
