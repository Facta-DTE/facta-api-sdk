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
      await resync(); // list your documents again, then continue from error.head
      since = error.head!;
      continue;
    }
    throw error;
  }
}
```

Events are kept 30 days. A `since` older than that is `410 event_cursor_expired`, thrown as `EventCursorExpiredError`
(`retentionFloor`, `head`). Delivery is at least once and may repeat across restarts: make your side effects idempotent on
`eventId` and move the cursor only after your handler durably finished. `page.unknownEvents` holds events of a kind a newer
server added; they are skipped, not lost, and `next` already moves past them. Each page counts against the key's request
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
| `unavailable` | Your key cannot read it (403), it is not there (`not_found`: unknown, foreign, or a draft the delta does not show), the event names no document (`no_subject`) or the server lacks `batchReads`. Asking again will not change it. |
| `retryable` | A 429, a 5xx, a network failure or a draft too new to show (`draft_not_visible_yet`). The event is intact; enrich it again later. |

The event is never masked by a failed read. 429 is retried within `deadlineMs` (default 30 s, up to `maxAttempts`, default
3, with jittered backoff and **`Retry-After` honoured**); a 403 or 404 is not retried. At most `concurrency` reads run at
once (default 2).

Remember what `data` is: the **latest** state, not the state at the event's time; for `return.*`, `contingency.sealed` and
`invalidation.sealed` it is the **target document**, not the event. A draft event is enriched with the key's own draft
(`GET /v1/drafts?cambiadosDesde=`), so a draft another key owns is `unavailable`; a draft a person holds open in the app
does not show in that read until released. Each read counts against the key's request ceiling.

## Prefer the list methods

Nothing per-document is deprecated: `getDocumentStatus`, `confirmDocumentStorage`, `listDrafts` and the file routes keep
answering exactly as before, and `getDocumentStatus` stays the natural call for ONE document. To follow several, the list
methods cost a fixed number of calls instead of one per document:

| Instead of a loop of… | Use |
|---|---|
| `getDocumentStatus(code)` | `getDocuments(codes)` (100 per call; also answers for rejected documents) |
| `listDrafts()` + `getDraft(id)` | `listDraftsChangedSince(checkpoint, { include: ["dte"] })` |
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
