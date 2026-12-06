// Example: follow billing events with a persisted cursor. Type-checked against the SDK in CI
// (`pnpm skill:typecheck`). Server-side only: keys and tickets never reach a browser.
// Uses Facta's public default endpoint (no `baseUrl`); test with a `facta_test_` key (environment 00).
//
//  - capability check first (`billingEvents` for listEvents, `billingEventStream` for subscribeEvents);
//  - the cursor is saved only AFTER the handler durably finished (at-least-once: dedupe on `eventId`);
//  - the side effect and the `eventId` are committed together, atomically (see `db.commitEvent`);
//  - nothing sensitive is logged: no key, no ticket, no document content.
import {
  Facta,
  EventCursorExpiredError,
  type CursorStore,
  type EventOutcome,
  type EventSubscription,
} from "@facta-dte/api";

const facta = new Facta({
  apiKey: process.env.FACTA_API_KEY!, // facta_test_… while testing; never ship a key to a browser
  // The SDK default endpoint (no baseUrl override) is Facta's public API. Tests and CI expect environment "00" (a live key refuses to
  // start); only the production deploy sets FACTA_EXPECTED_ENVIRONMENT=01.
  config: { version: 1, expectedEnvironment: process.env.FACTA_EXPECTED_ENVIRONMENT === "01" ? "01" : "00" },
});

/**
 * Replace with your database. One cursor row per key + filters + environment.
 *
 * `commitEvent` is the important part: it must write the business effect (or a durable outbox row that a worker
 * will execute) AND the `eventId` in ONE transaction. If it throws, neither is stored, so the replay applies the
 * effect again. Never record `eventId` first and run the effect afterwards: a crash in between would make the
 * replay skip an effect that never happened.
 */
declare const db: {
  getCursor(): Promise<string | null>;
  saveCursor(cursor: string): Promise<void>;
  /**
   * Atomic and idempotent on `eventId`: in one transaction, insert `eventId` (unique) and apply the effect/outbox row.
   * Returns false, with no effect, when `eventId` was already committed (a replay).
   */
  commitEvent(eventId: string, effect: { event: string; codigoGeneracion?: string }): Promise<boolean>;
};

/**
 * Your reconciliation after `EventCursorExpiredError`: the events between your cursor and `head` are gone from the
 * feed, so re-list your documents (`listDocuments` / `getDocument`) and repair your own records. Resolve only when
 * it fully finished; throw otherwise. It receives the `head` the feed will continue from.
 */
declare function reconcileDocuments(head: string): Promise<void>;

const filters = { events: ["dte.sealed", "dte.rejected"], tiposDte: ["01", "03"] } as const;

async function handle(outcome: EventOutcome): Promise<void> {
  const { event } = outcome;
  // Await the atomic commit: the handler resolves only once effect + eventId are durable. A throw leaves the cursor
  // where it is. `outcome.data` is the CURRENT document, not the state at event time.
  const applied = await db.commitEvent(event.eventId, {
    event: event.event,
    ...("codigoGeneracion" in event && event.codigoGeneracion ? { codigoGeneracion: event.codigoGeneracion } : {}),
  });
  if (applied) console.log(event.event, event.eventId); // ids only; false means a replay, nothing to do
}

/** Polling catch-up with `listEvents`: needs `capabilities.billingEvents`, which you must check; never assume it. */
export async function catchUp(): Promise<void> {
  const { capabilities = {} } = await facta.status();
  if (typeof capabilities.billingEvents !== "number") return; // not announced: use another way to follow changes
  let since: string | null = await db.getCursor(); // null the first time: you start from now
  for (;;) {
    try {
      const page = await facta.listEvents({ ...(since !== null ? { since } : {}), filters, limit: 100 });
      await facta.processEvents(page.events, { onEvent: handle });
      since = page.next;
      await db.saveCursor(since); // only after every handler in the page succeeded
      if (!page.hasMore) return; // an empty page can still say hasMore: keep going
    } catch (error) {
      if (!(error instanceof EventCursorExpiredError)) throw error;
      // Older than the 30 days Facta keeps. Fail closed: without a head there is nothing safe to continue from.
      const head = error.head;
      if (head === null) throw error;
      await reconcileDocuments(head); // awaited; if it throws, the stored cursor stays where it was
      since = head;
      await db.saveCursor(head); // only after the reconciliation finished
    }
  }
}

/**
 * Live subscription: the socket is only a hint and the cursor store only records YOUR progress; the authoritative
 * data is the feed (`GET /v1/events`) read from that cursor. An expired cursor stops the subscription
 * (`stopped.reason === "cursor_expired"`): reconcile as in `catchUp()`, then call `follow()` again.
 */
export async function follow(signal: AbortSignal): Promise<EventSubscription | null> {
  const status = await facta.status();
  const caps = status.capabilities ?? {};
  if (typeof caps.billingEventStream !== "number") {
    return null; // not announced: fall back to catchUp() on a timer, or a webhook
  }
  const cursorStore: CursorStore = {
    get: () => db.getCursor(),
    set: (cursor) => db.saveCursor(cursor),
  };
  const subscription = await facta.subscribeEvents({
    cursorStore,
    filters,
    signal,
    onEvent: handle, // throw to keep the cursor where it is
    onError: (error) => console.warn("event stream:", error instanceof Error ? error.name : "error"),
  });
  void subscription.stopped.then(({ reason }) => console.warn("event stream stopped:", reason));
  return subscription;
}
