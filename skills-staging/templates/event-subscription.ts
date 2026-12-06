// Staging example: follow billing events with a persisted cursor. Type-checked against the SDK in CI
// (`pnpm skill:typecheck`). Server-side only: keys and tickets never reach a browser.
//
//  - capability check first (`billingEvents` for listEvents, `billingEventStream` for subscribeEvents);
//  - the cursor is saved only AFTER the handler durably finished (at-least-once: dedupe on `eventId`);
//  - nothing sensitive is logged: no key, no ticket, no document content.
import {
  Facta,
  FACTA_STAGING_BASE_URL,
  EventCursorExpiredError,
  type CursorStore,
  type EventOutcome,
  type EventSubscription,
} from "@facta-dte/api";

const facta = new Facta({
  apiKey: process.env.FACTA_API_KEY!, // facta_test_… created in staging.factadte.com
  baseUrl: FACTA_STAGING_BASE_URL,
  config: { version: 1, expectedEnvironment: "00" },
});

/** Replace with your database. One row per key + filters + environment. */
declare const db: {
  getCursor(): Promise<string | null>;
  saveCursor(cursor: string): Promise<void>;
  /** Insert-if-absent on `eventId`; returns false when the event was already handled. */
  markHandled(eventId: string): Promise<boolean>;
};

const filters = { events: ["dte.sealed", "dte.rejected"], tiposDte: ["01", "03"] } as const;

async function handle(outcome: EventOutcome): Promise<void> {
  if (!(await db.markHandled(outcome.event.eventId))) return; // a replay after a restart
  // Your side effect, idempotent on eventId. outcome.data is the CURRENT document, not the state at event time.
  console.log(outcome.event.event, outcome.event.eventId, outcome.enrichment); // ids and states only
}

/** Polling catch-up with `listEvents`: works wherever `capabilities.billingEvents` is announced. */
export async function catchUp(): Promise<void> {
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
      // Older than the 30 days Facta keeps: re-list your documents, then continue from the head.
      since = error.head;
      if (since !== null) await db.saveCursor(since);
    }
  }
}

/** Live subscription: the socket is only a hint, the cursor store is the source of truth. */
export async function follow(signal: AbortSignal): Promise<EventSubscription | null> {
  const status = await facta.status();
  const caps = status.capabilities ?? {};
  if (typeof caps.billingEventStream !== "number") {
    return null; // not announced here: fall back to catchUp() on a timer, or a webhook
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
