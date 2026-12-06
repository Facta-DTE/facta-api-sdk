# Event subscription and cursor catch-up (staging)

For code that must react to document or draft changes (`dte.sealed`, `dte.rejected`, `draft.issued`, …) without
polling every document. Reference sources: `guides/events.md` in the SDK repository and `src/billing-events.ts` /
`src/event-stream.ts`. A complete, type-checked example is [../templates/event-subscription.ts](../templates/event-subscription.ts).

## Where it runs

- **Staging API:** `https://eobxzotnqzgtpuqvmpkc.supabase.co/functions/v1/api-v1` (`FACTA_STAGING_BASE_URL`), with a
  `facta_test_` key from https://staging.factadte.com. Reference: https://staging.factadte.com/api/ ·
  contract: https://staging.factadte.com/api/openapi.yaml · SDK docs preview: https://staging.factadte-sdk.pages.dev
- The feed is **per company**. A key sees the events of its own company and environment (`00`) only; an event from
  another company or environment never appears. Test with a key of the same company that issues the documents.
- The SDK calls the canonical English routes `GET /v1/events` and `POST /v1/events/ticket`. Request and response
  wire fields are unchanged (`eventos`, `tiposDte`, `origenes`, `incluirBorradores`, `siguiente`, `head`, …); you
  never write them yourself, the SDK maps `filters` for you. Staging has no client-side fallback to older routes: use the
  staging SDK (`@facta-dte/api@next`) with the staging API.
- This guidance is for staging. Do not assume the same routes are live on production until the production skill says so.

## 1. Check capabilities first

```ts
const { capabilities = {} } = await facta.status();
// capabilities.billingEvents      → listEvents, webhooks with billing events
// capabilities.billingEventStream → subscribeEvents (live WebSocket hint channel)
```

Both are numbers (a version); absent means unsupported. Without `billingEvents`, `listEvents` throws
`billing_events_unsupported` before sending anything. Without `billingEventStream`, `subscribeEvents` throws
`event_stream_unsupported` and opens nothing; there is **no automatic polling fallback**, so choose one yourself:
poll `listEvents` on a timer, or register a webhook.

## 2. `listEvents`: pull from your cursor

`listEvents({ since, filters, limit, signal })` returns `{ events, next, head, hasMore, retentionFloor, unknownEvents }`.

- Omit `since` the first time: you start **from now** (an empty page whose `next` is the head). `"0"` reads from the
  oldest retained event.
- `cursor` / `next` are decimal **strings**, never numbers.
- Loop while `hasMore` is true. An empty page can still say `hasMore: true` (the server skipped events your filters
  exclude): keep going.
- Events are kept **30 days**. An older `since` is `410 event_cursor_expired`, thrown as `EventCursorExpiredError`
  (`retentionFloor`, `head`; `head` is `null` if the server did not send it). Do not just save `error.head`: that skips
  the events in between. `await` your own reconciliation (re-list your documents and repair your records) first, save
  `error.head` only after it finished, and **fail closed** (throw, keep the old cursor) when `head` is `null`.
  `subscribeEvents` does not recover from this by itself: it stops with `reason: "cursor_expired"`, so reconcile and
  subscribe again.
- Each page counts against the key's request ceiling: honour `Retry-After` on a 429 (see
  [call-budget.md](call-budget.md)).

## 3. `subscribeEvents`: live, with catch-up built in

```ts
const subscription = await facta.subscribeEvents({
  cursorStore: { get: () => db.getCursor(), set: (c) => db.saveCursor(c) },
  filters: { events: ["dte.sealed", "dte.rejected"] },
  onEvent: async (outcome) => { await commit(outcome); }, // throw to keep the cursor where it is
  onError: (error) => log.warn(error),
});
await subscription.close(); // later; `subscription.stopped` resolves with { reason, error? }
```

`cursorStore` is **required** and only records your progress. The socket is only a hint («something changed»); the
authoritative data is the feed (`GET /v1/events`), and the SDK reads it from your cursor on every connect, every 15 minutes, and after each hint. Reconnects use a fresh ticket with jittered backoff.
It stops for good on 401/403, `access_revoked`, an expired cursor or an unsupported server: read
`await subscription.stopped`. It uses the global `WebSocket` (Node 22+, Deno, Bun); otherwise pass
`webSocket: (url, protocols) => new WS(url, protocols)`.

## 4. Cursor persistence and dedup

- Persist the cursor **after** your handler durably finished, never before. `subscribeEvents` does this for you with
  `cursorStore.set` (only after `onEvent` succeeded for the page); with `listEvents` you save `page.next` yourself.
- Delivery is **at least once**: a crash or restart replays, never skips. Make the side effect idempotent on
  `eventId` (identifies the transition on webhooks and on the feed). Do not dedupe on `cursor`.
- Commit the effect (or a durable outbox row) **and** the `eventId` in one transaction (the template's
  `db.commitEvent`), and `await` it inside the handler. Never record `eventId` first and run the effect afterwards:
  if the effect then fails, the replay sees the id and skips it for good.
- Keep one cursor per **key + filters + environment**; do not share it between differently filtered consumers.
- Enrichment (`enrich`, default on) reads the **current** document or draft, in batches; `data` is not the state at
  event time. `enrich: false` makes no extra request. `page.unknownEvents` are events of a kind a newer server added: the SDK does
  not parse them, `next` moves past them and they are never replayed. With `listEvents` you can inspect them on the
  page (log only `eventId`); `subscribeEvents` does not expose them at all.

## 5. Safe handling

- **The ticket is a bearer secret** (60 seconds, single use). The SDK requests it, sends it as a WebSocket
  subprotocol (not in the URL) and discards it. Never store, log, forward or show a ticket, and never hand a ticket or
  the subscription to a browser.
- Run this **server-side only**. Never put an API key in a browser, a repository, a log or a prompt.
- Events carry ids and states only. Log `eventId`, `event` and `codigoGeneracion`; do not log receivers, amounts,
  lines, files, keys or tickets.
- Catch the error by `FactaError.code`, never by `message`.

## 6. Drafts are opt-in

`draft.*` events arrive only with `filters.includeDrafts: true` **and** a key with the `draft` or `drafts:read` scope.
Document filters (`events`, `tiposDte`, `origins`) work as in `listEvents`; an event with no document type
(contingency, return) never matches a `tiposDte` filter.

## What not to claim

Do not say events are available in production, that `subscribeEvents` falls back to polling, that the socket is
authoritative, or that a ticket can be reused. If the staging API does not announce a capability, report that and
use `listEvents` or a webhook.
