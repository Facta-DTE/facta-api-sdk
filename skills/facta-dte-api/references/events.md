# Events: react to document and draft changes, with cursor catch-up

For code that must react to document or draft changes (`dte.sealed`, `dte.rejected`, `draft.issued`, …) without
polling every document. Reference sources: `guides/events.md` in the SDK repository and `src/billing-events.ts` /
`src/event-stream.ts`. A complete, type-checked example is [../templates/event-subscription.ts](../templates/event-subscription.ts).

## Where it runs

- Use Facta's **public default endpoint**: omit `baseUrl`. The SDK calls the canonical English routes
  `GET /v1/events` and `POST /v1/events/ticket`; there is no fallback to older routes. Request and response wire
  fields keep their names (`eventos`, `tiposDte`, `origenes`, `incluirBorradores`, `siguiente`, `head`, …); you never
  write them yourself, the SDK maps `filters` for you.
- **Do not assume events are available.** Availability is announced by the server in `status().capabilities`; check it
  at start-up (next section) and degrade to `listEvents` or a webhook when `billingEventStream` is absent.
- **Test with an environment `00` key** (`facta_test_…`, `status().ambiente === "00"`). Set
  `config.expectedEnvironment: "00"` in tests and CI so a live key refuses to start. A `facta_live_` key (`01`) belongs
  to the production deploy only.
- The feed is **per company**. A key sees the events of its own company and environment only; test with a key of the
  same company that issues the documents.
- **Never put a key or a ticket in a browser.** Run all of this server-side; the browser gets, at most, your own
  application's data.

## 1. Check capabilities first

```ts
const { capabilities = {} } = await facta.status();
// capabilities.billingEvents      → listEvents, webhooks with billing events
// capabilities.billingEventStream → subscribeEvents (live WebSocket hint channel)
```

Both are numbers (a version); absent means unsupported. Without `billingEvents`, `listEvents` throws
`billing_events_unsupported` before sending anything. Without `billingEventStream`, `subscribeEvents` throws
`event_stream_unsupported` and opens nothing; there is **no automatic polling fallback**, so choose one yourself:
poll `listEvents` on a timer, or register a webhook. Never infer a capability from the SDK version.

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
authoritative data is the feed (`GET /v1/events`), and the SDK reads it from your cursor on every connect, every 15
minutes, and after each hint. Reconnects use a fresh ticket with jittered backoff. It stops for good on 401/403,
`access_revoked`, an expired cursor or an unsupported server: read `await subscription.stopped`. It uses the global
`WebSocket` (Node 22+, Deno, Bun); otherwise pass `webSocket: (url, protocols) => new WS(url, protocols)`.

## 4. Cursor persistence and replay safety

- Persist the cursor **after** your handler durably finished, never before. `subscribeEvents` does this for you with
  `cursorStore.set` (only after `onEvent` succeeded for the page); with `listEvents` you save `page.next` yourself.
- Delivery is **at least once**: a crash or restart replays, never skips. Make the side effect idempotent on
  `eventId` (identifies the transition on webhooks and on the feed). Do not dedupe on `cursor`.
- Commit the effect (or a durable outbox row) **and** the `eventId` in one transaction (the template's
  `db.commitEvent`), and `await` it inside the handler. Never record `eventId` first and run the effect afterwards:
  if the effect then fails, the replay sees the id and skips it for good.
- Keep one cursor per **key + filters + environment**; do not share it between differently filtered consumers.
- Enrichment (`enrich`, default on) reads the **current** document or draft, in batches; `data` is not the state at
  event time. `enrich: false` makes no extra request. `page.unknownEvents` are events of a kind a newer server added:
  the SDK does not parse them, `next` moves past them and they are never replayed. With `listEvents` you can inspect
  them on the page (log only `eventId`); `subscribeEvents` does not expose them at all.

## 5. Safe handling

- **The ticket is a bearer secret** (60 seconds, single use). The SDK requests it, sends it as a WebSocket
  subprotocol (not in the URL) and discards it. Never store, log, forward or show a ticket, and never hand a ticket or
  the subscription to a browser.
- Keys (`apiKey`) come from the environment or a secret manager, never from a browser bundle, a repository, a log or
  a prompt.
- Events carry ids and states only. Log `eventId`, `event` and `codigoGeneracion`; do not log receivers, amounts,
  lines, files, keys or tickets.
- Catch the error by `FactaError.code`, never by `message`.

## 6. Drafts are opt-in

`draft.*` events arrive only with `filters.includeDrafts: true` **and** a key with the `draft` or `drafts:read` scope.
Document filters (`events`, `tiposDte`, `origins`) work as in `listEvents`; an event with no document type
(contingency, return) never matches a `tiposDte` filter.

## What not to claim

Do not say a capability is available without reading it from `status()`, that `subscribeEvents` falls back to polling,
that the socket is authoritative, or that a ticket can be reused. If the API does not announce a capability, report
that and use `listEvents` or a webhook.
