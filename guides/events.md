# Billing events and batch reads

[Spanish guide](events.es.md) · [Webhooks](webhooks.md) · [Drafts](drafts.md) · [Method reference](reference.md) · [English README](../README.md)

Needs an API that advertises `capabilities.billingEvents` (events) and `capabilities.batchReads`
(batch reads) in `GET /v1/status`. Without them the methods below throw `billing_events_unsupported` /
`batch_reads_unsupported` **before sending anything**; every per-document method keeps working as it always did.

## What an event is

A billing event says that a document or a draft changed state: `dte.signed`, `dte.rejected`, `dte.sealed`,
`dte.abandoned`, `dte.invalidated`, `contingency.sealed`, `invalidation.sealed`, `return.signed`, `return.rejected`,
`return.sealed` and `draft.created`, `.updated`, `.claimed`, `.returned`, `.issuing`, `.pending`, `.issued`,
`.discarded`, `.cancelled`, `.expired`. It carries **ids and states only**, never a receiver, an amount, a line or a
file. The same body arrives in a webhook and in `listEvents`; `eventId` identifies the transition on both, so dedupe on it.

`BillingEvent` is a discriminated union on `event`. Fields keep the server's names (`codigoGeneracion`, `borradorId`,
`estado`, `ambiente`, `cursor`, `at`, …). `cursor` is a decimal string, never a number.

## Follow events without a webhook

```ts
let since = await load("cursor"); // omit it the first time: you start from now
for (;;) {
  try {
    const page = await facta.listEvents({
      since,
      filters: { events: ["dte.sealed", "dte.rejected"], tiposDte: ["01", "03"] },
      limit: 100,
    });
    await facta.processEvents(page.events, { onEvent: (outcome) => save(outcome) }); // batched reads, see below
    since = page.next;
    await store("cursor", since); // only after the handler succeeded
    if (!page.hasMore) break; // an empty page can still say hasMore: keep going
  } catch (error) {
    if (error instanceof EventCursorExpiredError) {
      if (error.head === null) throw error; // fail closed: no safe point to continue from
      await resync(error.head); // awaited: list your documents again and repair your records
      since = error.head;
      await store("cursor", since); // only after the reconciliation finished
      continue;
    }
    throw error;
  }
}
```

Events are kept 30 days. A `since` older than that is `410 event_cursor_expired`, thrown as `EventCursorExpiredError`
(`retentionFloor`, `head`). Delivery is at least once and may repeat across restarts: make your side effects idempotent on
`eventId` and move the cursor only after your handler durably finished. `page.unknownEvents` holds events of a kind a newer
server added; they are not parsed into `events`, `next` already moves past them and they are never replayed, so read them
from the page if you need them. Each page counts against the key's request
ceiling like any other call: respect `Retry-After` on a 429.

## Register a webhook for them

```ts
const hook = await facta.createWebhook({
  url: "https://example.com/facta/hook",
  events: ["dte.sealed", "draft.issued"], // billing events must be named; none are sent by default
  environments: ["00"], // only the key's own environment
  dteTypes: ["01", "03"],
  origins: ["api"],
  includeDrafts: true, // required for draft.* (and the `draft` / `drafts:read` scope)
});
```

Catalogue events and their registration are unchanged. A subscription starts from its creation: it never receives older events.

## Receive a delivery

```ts
app.post("/facta/hook", express.raw({ type: "application/json" }), async (req, res) => {
  const handled = await facta.handleWebhook(req.body, req.header("Facta-Signature"), secret, {
    replayStore,
    onEvent: async (h) => { if (h.kind === "billing") await commit(h.outcome); },
  });
  if (!handled.ok) return res.sendStatus(handled.reason === "replayed" ? 204 : 400);
  res.sendStatus(204); // if onEvent threw, you never get here: answer 5xx and Facta retries
});
```

`handleWebhook` verifies the signature over the raw body first (the same verifier as `verifyWebhook`), then dispatches:
a billing event becomes an `EventOutcome`; anything else (catalogue events, `webhook.test`) is `kind: "other"` with the
verified delivery.

## Enrichment: on by default, in batches

By default the SDK reads the document or draft behind an event and hands you the event together with the data your key may
read. Webhooks and the event feed only carry identifiers and states. If you already have the data, or only need to know that
the state changed, set `enrich: false`: it is the best way to save requests, because it avoids the extra read. **The read is
batched, not per event**: the events of a group are collected and the SDK makes ONE `GET /v1/dte?codigos=` per 100 document
codes (25 with `includeDte`) and ONE drafts read per group, never one request per event. `enrich: false` makes no extra
request at all (not even the capability check); the once-per-client `GET /v1/status` is the only fixed cost of enrichment.
Catching up with `listEvents` does use API requests. Watch the `RateLimit-*` headers and respect `Retry-After` on a 429. The
data read is the current state, not necessarily the state at the time of the event.

```ts
const outcomes = await facta.enrichEvents(page.events); // 250 document events: 3 reads
const raw = await facta.enrichEvents(page.events, { enrich: false }); // 0 reads
```

Each `EventOutcome` is `{ event, data?, enrichment, fetchedAt?, error? }`:

| `enrichment` | Meaning |
|---|---|
| `ok` | `data` is the document row (`ListedDte`) or the `Draft`, read now. |
| `disabled` | `enrich: false`; no request was made. |
| `unavailable` | Your key cannot read it (403), it is not there (`not_found`: unknown, or another key's draft), the event names no document (`no_subject`) or the server lacks `batchReads`. Asking again will not change it. |
| `retryable` | A 429, a 5xx or a network failure. The event is intact; enrich it again later. |

The event is never masked by a failed read. 429 is retried within `deadlineMs` (default 30 s, up to `maxAttempts`, default
3, with jittered backoff and **`Retry-After` honoured**); a 403 or 404 is not retried. At most `concurrency` reads run at
once (default 2).

Remember what `data` is: the **latest** state, not the state at the event's time; for `return.*`, `contingency.sealed` and
`invalidation.sealed` it is the **target document**, not the event. A draft event is enriched with the key's own draft
(`GET /v1/drafts?ids=`, one call per 100 ids), so a draft another key owns is `unavailable` (`not_found`); a draft a person holds open in the app comes back with its
real state. Each read counts against the key's request ceiling.

## Live events over the WebSocket

```ts
const subscription = await facta.subscribeEvents({
  cursorStore: { get: () => db.getCursor(), set: (cursor) => db.saveCursor(cursor) }, // per key + filters + environment
  filters: { events: ["dte.sealed", "dte.rejected"] },
  onEvent: async (outcome) => { await commit(outcome); }, // throw to keep the cursor where it is
  onError: (error) => log.warn(error),
});
// later: await subscription.close();   subscription.stopped resolves with { reason, error? }
```

The socket is a **hint channel**: it only says «something changed» (ids and states). A hint can be lost, so the source of
truth is `GET /v1/events` from your own cursor, and the SDK reads it **on every connect, every 15 minutes even when the
socket looks healthy, and after each hint** (debounced, one read per burst). The cursor is saved with `cursorStore.set`
only after `onEvent` succeeded for a page, and only to a cursor read through the feed, so a later hint is never
checkpointed over a gap. Delivery is at least once: a crash replays, never skips; dedupe on `eventId`. The first run, with an
empty store, starts from now.

- **Reconnecting.** A dropped socket, `4000 lease_expired` (the connection lives 24 hours), `1008 permissions_changed` and
  `1013 slow_consumer` reconnect with a **fresh ticket** and jittered backoff (1 to 60 s); a 429 on the ticket waits at
  least `Retry-After`. After each reconnect the SDK catches up before trusting any hint.
- **Stopping.** `401` / `403`, `1008 access_revoked`, an expired cursor (`event_cursor_expired`, resync like `listEvents`)
  and an unsupported server stop it for good: read `await subscription.stopped` (`reason`, `error`) and `onError`.
- **Enrichment** works as above: default on, in batches, `enrich: false` makes no extra read.
- **Runtime.** Uses the global `WebSocket` (Node 22+, Deno, Bun). Otherwise pass `webSocket: (url, protocols) => new WS(url, protocols)`
  (for example the `ws` package). The ticket travels as a second subprotocol by default so it never appears in a URL
  (`ticketIn: "url"` sends `?ticket=`).
- **Server-side only.** The ticket is a bearer secret (60 seconds, one use) and your API key never belongs in a browser:
  never forward a ticket, or this subscription, to a client. PHP and shared hosting should poll `listEvents` or use webhooks.
- Needs `capabilities.billingEventStream`, announced only where the live channel is deployed. Without it `subscribeEvents`
  throws `event_stream_unsupported` and opens nothing: use `listEvents` or a webhook.

## Prefer the list methods

Nothing per-document is deprecated: `getDocumentStatus`, `confirmDocumentStorage`, `listDrafts` and the file routes keep
answering exactly as before, and `getDocumentStatus` stays the natural call for ONE document. To follow several, the list
methods cost a fixed number of calls instead of one per document:

| Instead of a loop of… | Use |
|---|---|
| `getDocumentStatus(code)` | `getDocuments(codes)` (100 per call; also answers for rejected documents) |
| `getDraft(id)` | `getDrafts(ids)` (100 per call) |
| `listDrafts()` polling | `listDraftsChangedSince(checkpoint, { include: ["dte"] })` |
| `downloadDocument(code, "json")` after a listing | `listDocuments({ include: ["dte"] })` / `getDocuments(codes, { include: ["dte"] })` |
| `confirmDocumentStorage(code, …)` | `confirmStorage(items)` (100 per call) |

```ts
const { documentos, noEncontrados } = await facta.getDocuments(codes);

let checkpoint = await load("drafts"); // ISO instant the first time
for await (const page of facta.draftChanges(checkpoint, { include: ["dte"] })) {
  for (const draft of page.drafts) await apply(draft); // issued drafts carry archivoDte
  await store("drafts", page.checkpoint); // after the page was handled
}
const { results, confirmed, failed } = await facta.confirmStorage(items); // one item failing does not stop the rest
```

With an integration of 1 000 documents a day this is roughly 2 calls per cycle instead of 5 per document.
