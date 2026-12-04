# TypeScript SDK method reference

**Package and source:** [npm `@facta-dte/api`](https://www.npmjs.com/package/@facta-dte/api) · [public GitHub repository](https://github.com/Facta-DTE/facta-api-sdk).

**Version selection:** This documentation describes `0.3.0`. The [npm registry](https://www.npmjs.com/package/@facta-dte/api?activeTab=versions) is authoritative for published versions and distribution tags. `latest` selects the approved stable release. Confirm that your installed published version includes a method before using it; validate source-only capabilities with a packed checkout.

The official package supports TypeScript and JavaScript. SDKs for other languages are pending; direct HTTP examples do not represent published SDKs.

```sh
# Verify published versions and tags, then install the approved stable release:
npm view @facta-dte/api version dist-tags
pnpm add @facta-dte/api
# Optionally pin 0.3.0 after verifying that version is published:
pnpm add @facta-dte/api@0.3.0
```


This reference describes the public methods exported by `@facta-dte/api`. The
installed package declarations are authoritative for exact TypeScript types;
the [published OpenAPI contract](https://hcnvknpsbadplnfcflxx.supabase.co/functions/v1/api-v1/v1/openapi.json) is authoritative
for request and response schemas.

## Credentials and request behavior

Facta API calls from a `Facta` instance carry `apiKey`; the key determines the
Facta/MH environment. `baseUrl` selects the Facta API host and defaults to the
public API URL. The OpenAPI contract endpoint is public and needs no key even
though the SDK calls it through the configured client. `signKey` is sent only
on `issue`, `sign`, `invalidate`, `registerReturn`, and `invalidateAndArchive`. `unlockKey` is used in process memory
to decrypt destination and catalog envelopes and is never sent over HTTP.

`timeoutMs` defaults to 60,000 ms for the complete request, including reading
the response body. `maxRetries` defaults to 3. Both can be set through legacy
flat options or `config: { version: 1, ... }`; explicit flat options take
precedence. The versioned scalar config also supports expected environment/scopes,
non-fiscal stale-catalog defaults, and ticket width. A separate
`runtime: FactaRuntimeConfigV1` accepts an invoice archive, an invalidation
archive, remote destinations, and a print transport; per-call adapters override
these defaults. Credentials stay
outside both configuration objects. Only the SDK's explicitly
retryable network/service errors are retried; each POST uses one
`Idempotency-Key` for all attempts. Supply a stable `idempotencyKey` from the
business order when recovery must survive a process restart. Aborting a
request stops retries, but it does not prove that a request already accepted
by the server was cancelled.

### Regional pinning

Supabase Edge Functions run near the caller, while the Facta database is in
`us-west-2`; a function far from it pays a cross-country round trip per query
(`POST /v1/dte` measured 7.2 s on average, 4.3 s once pinned). The client sends
`x-region` on every request. The value is, in order: the `region` option,
`config.region`, `FACTA_API_REGION`, the `region` that `GET /v1/status`
advertises (read once per client, lazily, shared by concurrent first calls),
then a built-in default (`us-west-2` for test and live keys). `region: false`
(or `FACTA_API_REGION=false`) turns it off. A failed discovery never fails an
operation: no header is sent and discovery is retried after 60 s.
`await facta.region()` returns the value in use (`null` when off), and
`facta.servedRegion` / `diagnose().servedRegion` report the region that actually
answered (`x-sb-edge-region`). The browser client needs nothing: it talks to your
server, whose `Facta` instance does the pinning.

### Debug timings (a debugging aid)

`new Facta({ debug: { timings: true } })`, or `{ debug: { timings: true } }` in
the options of one call, sends `X-Facta-Debug: timings`. The API then answers
with `debug: { timings: [{ step, ms, startedAtMs }], totalMs }` (and a
`Server-Timing` header), and the SDK exposes it as `result.debug`; when the body
has no `debug` member the SDK reads the `Server-Timing` header instead
(`debug.source` says which). It is off by default, the API adds nothing without
the flag, and a per-call `debug: { timings: false }` turns a client-wide flag
off. Use it to find where a slow call spends its time; do not leave it on in
production code.

```ts
const result = await facta.issue(request, { idempotencyKey: order.id, debug: { timings: true } });
for (const { step, ms } of result.debug?.timings ?? []) console.log(step, ms);
```

The common authenticated failure type is `FactaError`, with `code`, `status`,
`details`, `isRejection`, and `spent`. Classify by `code`, not localized
message text. Local validation and adapter/archive failures can also throw
`TypeError`, `RangeError`, or an adapter-specific error before/after an HTTP
request. HTTP error messages and metadata have configured API/signing/unlock
secrets redacted; credential-named fields are omitted. Network errors use a
generic message and never include runtime exception text.

## Client lifecycle and status

| Method | Inputs and defaults | Scope / secrets | Behavior and important outcomes |
|---|---|---|---|
| `new Facta(options)` | `apiKey` required; `signKey`, `unlockKey`, `baseUrl`, `timeoutMs=60000`, `maxRetries=3`, `fetch`, `config: FactaConfigV1`, and `runtime: FactaRuntimeConfigV1` optional | No request | Creates a client. Requires `apiKey`; checks credential prefixes and rejects a `factauk_` value passed as `signKey`. `fetch` is intended for an owning runtime or tests. |
| `status(options?)` | Optional `{ signal? }` → `Status` | No additional scope | `GET /v1/status`; returns environment, issuer, remaining limits, synchronization revisions, and public signing-certificate facts where registered. Does not decrypt vault contents. Abort/network/API failures follow the common error rules below; safe to repeat. |
| `diagnose(options?)` | Optional `DiagnoseOptions` → `DiagnosticsReport` | `download` for managed capability; archive is local | Calls status and evaluates issue/query/download readiness, configured environment/scopes, revisions, certificate facts, and optionally archive readiness and pending operation count. Also checks managed-storage readiness; an older API or missing permission is reported as unknown and never mistaken for a durable copy. Does not decrypt vaults or reserve a number. API failure returns a blocked report rather than throwing the status failure. |
| `getContract()` | None | No additional scope | `GET /v1/openapi.json`; returns the published JSON contract as `unknown`. |

## Vault synchronization and local catalog

Both synchronization methods require the local `unlockKey`. They fetch the
encrypted destination bundle from `GET /v1/vault/destinations`, verify its
envelope, and decrypt only in the current process. Missing/pending revisions,
unsupported versions, and digest mismatches fail closed with `FactaError`.
Web Crypto may throw `OperationError` for a wrong unlock key, and invalid JSON
may throw `SyntaxError`; the unlock key is not transmitted in either case.

| Method | Inputs / return | Scope | Behavior and important outcomes |
|---|---|---|---|
| `syncDestinations()` | None → `Promise<DestinationSnapshot>` | No additional API scope; local `unlockKey` required | Opens the per-key storage destination snapshot in memory. Accepts `ready` and legacy synchronization state; pending/missing state fails with `no_storage_destination`. Does not write artifacts to those destinations. |
| `listCustomers(options?)` | `{ includeInactive?: boolean }` → customer array | The API | Returns a copy of authorized customers. |
| `getCustomer(id, options?)` | Stable Facta customer ID and optional `{ includeInactive?: boolean }` → customer or `null` | The API | Returns the matching authorized customer, or `null` when absent. In a company that shares its data key the record carries `revision` (pass it as `ifMatch`). |
| `searchCustomers(query, options?)` | Query and optional `{ limit=50, includeInactive?: boolean }` → customer array | The API | Case/diacritic-insensitive search over name, document number, NRC, and email. `limit` must be an integer from 1 through 500. |
| `listProducts(options?)` | `{ includeInactive?: false }` → product array | The API | Returns active products by default; `includeInactive: true` includes inactive records. |
| `getProduct(id, options?)` | Stable Facta product ID and optional `{ includeInactive?: boolean }` → product or `null` | The API | Returns `null` for missing or inactive products. |
| `searchProducts(query, options?)` | Query and optional `{ limit=50, includeInactive?: boolean }` → product array | The API |
| `createCustomer(input, options?)` | `CustomerInput` and optional `{ idempotencyKey?, signal? }` → `CatalogCustomer` | `catalog:write`; plain catalog | Creates a customer. `name` is required. DUI is 9 digits, NIT 14, NRC 1–8; dashes are accepted and removed. A retried create with the same `idempotencyKey` does not duplicate it. See the [catalog write guide](catalog-write.md). |
| `updateCustomer(id, changes, options?)` | Customer ID, a partial `CustomerInput` and optional `{ ifMatch?, signal? }` → `CatalogCustomer` | `catalog:write` | `PATCH`: only the fields passed change; `null` clears an optional field. `ifMatch` (the `revision` you read) makes a company that shares its data key refuse a stale edit with `catalog_revision_conflict`; a plain catalogue ignores it. |
| `deactivateCustomer(id, options?)` | Customer ID → `CatalogCustomer` (`active: false`) | `catalog:write`; plain catalog | `DELETE` deactivates; there is no hard delete. Listed again with `includeInactive: true`; `updateCustomer(id, { activo: true })` reactivates. |
| `createProduct(input, options?)` | `ProductInput` and optional `{ idempotencyKey?, signal? }` → `CatalogProduct` | `catalog:write`; plain catalog | `description`, `item_type` (1 good, 2 service, 3 both; never defaulted) and `unit_price` are required. |
| `updateProduct(id, changes, options?)` | Product ID, a partial `ProductInput` and optional `{ ifMatch?, signal? }` → `CatalogProduct` | `catalog:write` | `PATCH`: only the fields passed change; `ifMatch` as in `updateCustomer`. |
| `listCatalogChanges(options?)` | `{ since=0, generation?, limit?, signal? }` → `CatalogChangesPage` (`generation`, `head`, `changes[]`, `next`, `hasMore`) | `catalog:read` | `GET /v1/catalog/changes`: ids, revisions, operation and actor of what changed, never the content. Follow `next` while `hasMore`. `catalog_cursor_expired` (410) keeps `reason`, `cabeza` and `generacion` in `error.details`: read everything again, then continue from `cabeza`. |
| `createWebhook(input, options?)` | `{ url, events?, description?, environments?, dteTypes?, origins?, includeDrafts? }` → `WebhookWithSecret` | `catalog:read` | `POST /v1/webhooks`. The `secret` is returned once. `https://`, port 443, public host; at most 5 per key (`webhook_limit_reached`, `webhook_duplicate`). See the [webhooks guide](webhooks.md). |
| `listWebhooks(options?)` | → `Webhook[]` | `catalog:read` | The key's webhooks, never with secrets. |
| `getWebhook(id, options?)` | Webhook ID → `Webhook` | `catalog:read` | Another key's webhook is `not_found`. |
| `updateWebhook(id, changes, options?)` | `{ url?, events?, description?, active?, environments?, dteTypes?, origins?, includeDrafts? }` → `Webhook` | `catalog:read` | `active: true` switches it back on and clears the failure count. |
| `deleteWebhook(id, options?)` | Webhook ID → `void` | `catalog:read` | Deletes it, its secret and what it had queued. |
| `rotateWebhookSecret(id, options?)` | Webhook ID → `WebhookWithSecret` | `catalog:read` | The old secret stops verifying at once; the new one is shown once. |
| `testWebhook(id, options?)` | Webhook ID → `{ deliveryId, event: "webhook.test" }` | `catalog:read` | Queues a signed test delivery; it leaves within the next minute. |
| `getDocuments(codes, options?)` | `string[]` of generation codes, `{ include?: ["dte"], signal? }` → `{ documentos, noEncontrados }` | `query` (+ `download` with `include`) | **Preferred to read several documents.** `GET /v1/dte?codigos=`: one call per 100 codes (25 with `include: ["dte"]`), also answers for rejected and unsealed ones (`motivo`, no seal). Unknown or foreign codes go to `noEncontrados`. Throws `batch_reads_unsupported` (nothing sent) without `capabilities.batchReads`. |
| `listDraftsChangedSince(checkpoint, options?)` | ISO instant or the previous `checkpoint` / `next`, `{ limit?, include?, signal? }` → `DraftChangesPage` (`drafts[]`, `checkpoint`, `next`, `hasMore`) | `draft` (+ `download` with `include: ["dte"]`) | **Preferred to poll drafts.** `GET /v1/drafts?cambiadosDesde=`: only what changed; store `checkpoint` after you handled the page. Needs `capabilities.batchReads`. |
| `draftChanges(checkpoint, options?)` | Same → `AsyncGenerator<DraftChangesPage>` | `draft` | Follows `next` until the last page; keep the last page's `checkpoint`. |
| `confirmStorage(items, options?)` | `{ generationCode, where, sha256 \| bytes }[]` → `{ results[], confirmed, failed }` | `issue` | **Preferred to confirm several documents.** `POST /v1/dte/storage-confirmations`: one call per 100; one failing item does not stop the rest (`ok: false` with `error.code`). Needs `capabilities.batchReads`. |
| `getDrafts(ids, options?)` | Draft ids, `{ include?, signal? }` → `{ drafts, noEncontrados }` | `draft` (+ `download` with `dte`) | **Preferred to read several drafts.** `GET /v1/drafts?ids=`: one call per 100 ids (50 with `contenido`, 25 with `dte`); a draft under a live claim comes back with its real state; an id that is not this key's goes to `noEncontrados`. Needs `capabilities.batchReads`. `getDraft` stays the call for ONE draft. |
| `subscribeEvents(options)` | `{ cursorStore, onEvent, filters?, enrich?, onError?, webSocket?, signal?, … }` → `EventSubscription` (`close()`, `stopped`) | `query` / `draft` | Live billing events over the WebSocket hint channel with an authoritative catch-up from your persisted cursor. **Server-side only.** Needs `capabilities.billingEventStream`, else `event_stream_unsupported` (nothing opened). See [events.md](events.md#live-events-over-the-websocket). |
| `listEvents(options?)` | `{ since?, filters?, limit?, signal? }` → `EventPage` (`events[]`, `next`, `head`, `hasMore`, `retentionFloor`, `unknownEvents`) | `query` or `dte:read` (`draft` or `drafts:read` for drafts) | `GET /v1/eventos`: the 30-day feed of billing events (ids and states). `since` older than retention throws `EventCursorExpiredError` (410). Throws `billing_events_unsupported` without `capabilities.billingEvents`. See [events.md](events.md). |
| `enrichEvents(events, options?)` | `BillingEvent[]`, `{ enrich?, includeDte?, concurrency?, maxAttempts?, deadlineMs?, signal? }` → `EventOutcome[]` | `query`, `draft` | Reads the documents and drafts behind events **in batches** (100 codes per call, one drafts read per group). `enrich: false`: no request. Never masks an event on 403, 404 or 429. |
| `processEvents(events, options?)` | `enrichEvents` options plus `onEvent` → `EventOutcome[]` | same | Enriches the group, then awaits `onEvent` for each outcome in order. Checkpoint your cursor after it resolves. |
| `handleWebhook(rawBody, signatureHeader, secret, options?)` | Raw body, `Facta-Signature`, `whsec_…`, `{ enrich?, onEvent?, replayStore?, … }` → `HandledWebhook` | none (enrichment uses `query` / `draft`) | Verifies first (`ok: false` with a `reason` on failure: answer 400), then dispatches a billing event as an `EventOutcome` (enriched by default) or any other delivery as `kind: "other"`. |
| `createDraft(input, options?)` | The `issue` request plus `{ id?, reference? }`, and optional `{ idempotencyKey?, signal? }` → `Draft` (`id`, `state`, `version`, `totals`) | `draft` | `POST /v1/drafts`: leaves an invoice for a person of the company to review and issue; spends no number. `drafts_not_ready` (409) until the owner opens Facta once. See [drafts.md](drafts.md). |
| `listDrafts(options?)` | `{ state?, reference?, limit?, cursor?, include?, signal? }` → `DraftPage` (`drafts[]`, `next`) | `draft` | This key's drafts. To follow what changed, use `listDraftsChangedSince`. `include` also accepts `"dte"` or an array. |
| `getDraft(id, options?)` | Draft ID → `Draft` | `draft` | An issued draft carries its document (`generationCode`, `controlNumber`, `sealed`). |
| `getDraftByKey(idempotencyKey, options?)` | The key the draft was created with → `Draft` | `draft` | Follows draft → invoice without the generation code. |
| `updateDraft(id, version, input, options?)` | Draft ID, the `version` you read (sent as `If-Match`) and the request → `Draft` | `draft` | `PUT /v1/drafts/{id}`; `version_mismatch` (409) when stale. |
| `cancelDraft(id, options?)` | Draft ID → `Draft` | `draft` | Only while pending and closed. |
| `issueDraft(id, version, request, options?)` | Draft ID, version, the `issue` request and `IssueOptions` → `IssueResult & { borradorId }` | `draft` + `issue` | Spends a control number through the same road as `issue` (needs the signing key). `draft_issuing` / `draft_claimed` (409) spent nothing. |
| `deactivateProduct(id, options?)` | Product ID → `CatalogProduct` (`active: false`) | `catalog:write`; plain catalog | `DELETE` deactivates; the product can no longer be issued and past documents are untouched. |

The catalog read methods call `GET /v1/customers` and `GET /v1/products` in every catalog mode; the server reads an encrypted catalog itself, so no `unlockKey` is needed. Write methods fail locally with `validation_failed` (HTTP 422, before any request) when a field breaks a rule the server also enforces, and with `catalog_write_disabled` (403) when the company has not enabled catalog administration from the API.

Invalid limits and missing runtime configuration fail locally with `TypeError`
or `RangeError`. API failures use `FactaError`; the specific method
descriptions above identify the relevant state and fallback. Read methods do
not reserve fiscal numbers or mutate the remote catalog.

`customerId` / `productId` in a fiscal request are resolved by the server (0.6), never by the SDK. Explicit inline fields win over stored values. Missing or inactive records fail with `not_found`. Inline request
data does not create or update catalog records.

## DTE operations

Every HTTP operation can reject with `FactaError` for authentication, scope,
validation, or server failures. GET operations are safe to repeat. For
idempotent POST operations, pass a stable `idempotencyKey` and repeat the same
request. `AbortError` only stops client-side waiting and retries; it cannot
prove the server did not accept an in-flight request. Local input validation
throws `TypeError`/`RangeError` before sending. Server responses keep their
Spanish field names and enum values from the wire contract.

| Method | Inputs / return | Scope / secret | Side effects, retry, and recovery |
|---|---|---|---|
| `issue(request, options?)` | `DteRequest`, optional `{ idempotencyKey?, signal?, deliver? }` → `IssueResult` | `issue`; `signKey` required | `POST /v1/dte`; server prepares, signs, and submits. A sealed response is final; `contingencia` is an accepted 202 result that still needs reconciliation. A rejection can mean the control number was spent (`error.spent`). Retry only with the same key and same request. `deliver: { email?: true \| string, whatsapp?: { number, consent: true } }` marks delivery channels (wire `entrega`); issuing never waits for delivery, and a marked sealed result carries `entrega: { token, venceEn, canales }`. See `deliverEmail`. |
| `prepare(request, options?)` | `DteRequest`, optional call options → `PreparedDte` | `issue`; no `signKey` | `POST /v1/dte/prepare`; reserves a control number and returns the canonical unsigned document and prepare token. The reservation is a fiscal side effect. |
| `sign(prepared, options?)` | Unmodified `PreparedDte`, optional `{ representacion?, ...call options }` → `IssueResult` | `issue`; `signKey` required | `POST /v1/dte/sign`; transmits the prepared token/document. Pass the result through unchanged. Reuse the same idempotency key after an uncertain response. |
 `representacion` (datos + plantilla) goes here, not on `prepare`, which rejects it.
| `listTemplates({ tipoDte?, signal? })` | optional DTE type → `RepresentationTemplates` | `query` | `GET /v1/representacion/plantillas`; lists the letter and ticket templates the company can request per document (`representacion.plantilla`): `predeterminada`, and per template `id`, `tipo`, `nombre`, `origen`, `permitida` (+ `motivo`), `tiposDte`, `clavesDatos` (the `representacion.datos` keys it prints). A server without the route answers 404. |
| `getDocumentStatus(generationCode)` | Generation code → `DocumentStatus` | `query` | `GET /v1/dte/{codigoGeneracion}`; reads known sealed, rejected, or pending status. No idempotency key is sent. The natural call for ONE document (supported, not deprecated); for several, use `getDocuments`. |
| `deliverEmail(generationCode, token, options?)` | UUID, `result.entrega.token`, optional `{ signal? }` → `DeliveryChannelResult` | `issue` (or `entrega:correo`) | `POST /v1/dte/{codigoGeneracion}/entrega/correo` with `{ token }`. Token valid 5 minutes from issuance. 200 carries the final channel state, 202 is `en_proceso` (not an error); a second call returns the current state without a second message. A channel that cannot deliver is a **state** (`fallido`, `sin_credito`, `no_permitido`, …) with `motivo`, never an exception. Expiry throws `FactaError` `entrega_vencida` (410); a wrong token `entrega_token_invalido`; a channel the issue did not mark `canal_no_marcado`. The token is redacted from error messages and details. |
| `deliverWhatsApp(generationCode, token, options?)` | Same → `DeliveryChannelResult` | `issue` (or `entrega:whatsapp`) | `POST /v1/dte/{codigoGeneracion}/entrega/whatsapp`. Billed to the company's prepaid wallet; without credit the state is `sin_credito`, an explicit `consentimiento: false` on the wire leaves it `sin_consentimiento` (the HTTP default is `true`; the `deliver.whatsapp` helper still requires `consent: true`). Content is the approved template plus the document only. |
| `getDelivery(generationCode, options?)` | UUID, optional `{ signal? }` → `DeliveryStatus` | `query` | `GET /v1/dte/{codigoGeneracion}/entrega`; every channel's state with masked destinations. Works after the token expired. |
| `waitForDelivery(generationCode, options?)` | UUID, optional `{ channels?, timeoutMs = 60000, intervalMs = 2000, signal? }` → `WaitedDelivery` | `query` | Polls `getDelivery` until every awaited channel is final (anything but `pendiente`/`en_proceso`; `esperando_sello` is not waited for). On timeout it returns the last status with `settled: false` instead of throwing: delivery never changes the fiscal outcome. |
| `isDeliveryLimitReason(reason)` | a `motivo` → `boolean` | none | Exported from the root and `/browser`. `true` for `quota_exceeded` and `provider_unavailable` (`DELIVERY_LIMIT_REASONS`): the sending limit was reached or the mail provider was unavailable. The document is already issued; show a warning and offer the PDF or JSON. Neither `issue` nor `waitForDelivery` throws for these states. |
| `listDocuments(filters?)` | Optional date/state/type/limit/cursor filters → `DtePage` | `query` | `GET /v1/dte`; default page size is 50 and the API maximum is 100. Follow `siguiente` exactly; rows are summaries rather than full signed documents. They may include the recipient's name and document number; private-mode encryption at rest does not hide these fields from an authorized API key. Treat the response as personal data and keep it out of general logs. Rejected reservations are queried by generation code and cannot be listed. `include: ["dte"]` (needs `download`; 20 rows by default, 25 max) adds `archivoDte`, `resumen` and, when a row cannot be read, `dteError`; see [archivo-dte.md](archivo-dte.md#listing-documents-with-their-dte). To read documents you already know by code use `getDocuments`. |
| `invalidate(generationCode, request, options?)` | Generation code, `InvalidationRequest`, optional call options → `InvalidationResult` | `issue`; `signKey` required | `POST /v1/dte/{codigoGeneracion}/invalidate`; irreversible fiscal action. POST retry uses the same idempotency key. |
| `registerReturn(generationCode, request, options?)` | Generation code of the document, `ReturnRequest` (`items` with `linea` from 1 and `cantidad` or `noGravado`, optional `fechaEvento`), optional call options → `ReturnResult` | `issue`; `signKey` required | `POST /v1/dte/{codigoGeneracion}/return`; irreversible once sealed, spends no control number, and many returns may be registered until they add up to what was sold (`disponible` says what is left). A 202 (`estado: "firmado"`) means Hacienda did not answer: repeat with the SAME `idempotencyKey` and request to resend the same signed event. Refusals are codes: `return_exceeds_available` (with `details.lineas`), `return_window_closed`, `return_type_not_allowed`; `invalidate` on a returned document is `has_return_events` (409). Local input checks throw `TypeError`/`RangeError` before sending. |
| `invalidateAndArchive(generationCode, request, options)` | Generation code, request, `{ archive, operationId, idempotencyKey, signal? }` → `InvalidationArchiveResult` | `issue`; `signKey` required when sending | Writes an encrypted command journal before sending, reuses the same key after an interrupted response, and retains the returned event JWS. `archive.state` is separate from fiscal success. |
| `recoverInvalidation(operationId, archive?, signal?)` | Journal ID and optional archive → `InvalidationArchiveResult` | `issue`; `signKey` required only when retrying the same unresolved command | Replays with the saved idempotency key only within the 23-hour safety window. Expired operations or sparse “already invalidated” responses stop with `operation_outcome_unknown`; manual reconciliation is required. |
| `listPendingInvalidations(archive?)` | Optional archive → allow-listed pending event summaries | No Facta scope; requires the local archive | Lists incomplete invalidation journals without returning representative fields, full response, or JWS. |
| `listHolding(limit=50)` | Optional integer limit → `HoldingPage` | `download` | `GET /v1/dte/holding`; API caps the result at 100. Returns retention/sync evidence, not document bytes and not a paginated history. |
| `listPendingDocuments(filters?)` | `{ estado?, tipoDte?, limit?, cursor? }` → `PendingDocumentsPage` | `query` | `GET /v1/dte/pendientes`; documents Facta signed whose number is spent but that Hacienda has not answered (or refused). Metadata only, oldest first. Look here after any uncertain emission, before issuing again. See [pending documents](pending-documents.md). |
| `retryDocument(generationCode)` | Generation code → `RetryResult` | `issue` | `POST /v1/dte/{codigoGeneracion}/reintentar`; sends the signing key. Asks Hacienda first and resends the SAME signed bytes only if it never received them; never signs or numbers. `estado: "pendiente"` (HTTP 202) means no answer: call again later. |
| `recoverServerPending(options?)` | `{ limit?, tipoDte?, signal? }` → `RecoverServerPendingReport` | `query` + `issue`; `signKey` required | Opt-in recovery for documents Facta signed but Hacienda has not answered. Lists `GET /v1/dte/pendientes` (default 50, at most 500, oldest first) and calls `retryDocument()` for each retryable one, one at a time, with this client's own keys. Never throws per document: each ends as `sealed`, `rejected`, `pending`, `not_retryable` or `error` in the report. Throws only if the list cannot be read or `signal` aborts. Never signs, numbers or issues. Call it at process start-up or on a schedule. |

## Download, archive, recovery, replication, and printing

| Method | Inputs / return | Scope / secrets | Behavior and important outcomes |
|---|---|---|---|
| `getStorageStatus(options?)` | Optional `{ signal? }` → `ManagedStorageStatus` | `download` | Checks capability v1, managed coverage/quota/integration, and verified BYOS readiness for the key's issuer/environment. Old servers (404/501) become `storage_unsupported`; malformed present responses fail as `storage_contract_invalid`. |
| `getDocumentCopies(options?)` | Optional `{ generationCode?, signal? }` → `ManagedDocumentCopy[]` | `download` | Lists only managed JSON/PDF receipts for the authenticated issuer/environment. Includes pending/failed states; never returns object paths or signed URLs. |
| `retryDocumentStorage(generationCode, options?)` | UUID and optional `{ signal? }` → `ManagedStorageReceipt` | `download` + `issue` | Repairs stored bytes for an already sealed DTE. It never calls `issue`, reserves a fiscal number, or accepts replacement content; errors when the API cannot recover originals. |
| `listUnconfirmedDocuments(options?)` | Optional `{ limit? (1-100), cursor?, signal? }` → `UnconfirmedPage` | `download` | Sealed documents that still depend on Facta's temporary encrypted copy, deleted-first at the top, each with `borradoEl` (the deletion date) and `diasRestantes`. `total` counts all of them; follow `siguiente`. No content, paths or receiver data. Old servers: `storage_unsupported`. |
| `confirmDocumentStorage(generationCode, { where, sha256 \| bytes }, options?)` | UUID and the place name plus the SHA-256 of the stored JSON (or the bytes, hashed for you) → `StorageConfirmation` | `issue` | Tells Facta you stored the JSON: the temporary copy is deleted 2 days later instead of at 30. `verificado: true` when Facta could rebuild the file and the hash matched (API-issued documents); otherwise `informado: true`. Idempotent (`yaConfirmado`). Throws `storage_unsupported` unless the server advertises `capabilities.storageConfirmation`; a wrong hash is `storage_hash_mismatch`. `runtime.emergencyStore` alone does not confirm. See [the temporary copy](temporary-copy.md). For several documents use `confirmStorage` (supported, not deprecated). |
| `storeAndConfirmUnconfirmed({ store, ... })` | `store(files, document)` plus optional `{ limit=200, pageSize=50, where, includePdf=true, maxFailures=5, signal }` → `StoreAndConfirmReport` | `download` + `issue` | List, download JSON and PDF, call your `store`, confirm with the hash of the bytes it received. Bounded and safe to run daily; a failed document is reported (`results[].step`, `code`) and skipped, never confirmed. Stops on `maxFailures`, `limit`, your signal or an error that affects every document; the report says why (`stopped`) and what remains. |
| `downloadDocument(generationCode, kind="json", options?)` | `kind`: `json`, `pdf`, or `ticket`; optional `{ paperWidthMm?, raw?, source?, signal? }` → `DownloadedDocument` | `download` | Returns exact server bytes, content type, and suggested filename. **JSON is the Archivo DTE by default** (document + `firmaElectronica` + `selloRecibido`) and `jsonFormat` reports `archivo-dte` or `raw` from `X-Facta-Json-Format`; `raw: true` (JSON only) returns the stored original `{codigoGeneracion, ambiente, jws}`. A document with no seal (contingency) answers `409 not_sealed`; retry with `raw: true`. `storageSource` identifies managed, holding, or archive retrieval when the server reports it. PDF and ticket downloads also carry `plantilla` (from `X-Facta-Plantilla`): the template the sheet was drawn with, a catalogue id or `custom:<uuid>@<version>`. Ticket is regenerated from an already sealed API-issued document without another DTE; documents issued in the web app are not available through this regeneration route. `paperWidthMm` applies only to ticket and must be an integer from 40 to 120; default is 80. |
| `issueAndArchive(request, options)` | Requires stable `operationId` and `idempotencyKey`; archive and remote destinations may come from `runtime`, with per-call overrides; optional signal and `ticketPaperWidthMm=80` → `ArchiveEmissionResult` | `issue` + `download` (ticket and recovery); `signKey` for issuance; `unlockKey` only when resolving catalog references | Verifies local archive readiness before reserving a number, records a restart-safe journal, and stores the exact server-returned signed JSON and PDF bytes without fetching them again. It derives the JWS from that JSON and downloads only the optional receipt ticket. Older API responses fall back to artifact downloads. Inspect `result.archive.state` separately from fiscal success; archive failure does not undo an issued DTE. Remote copy outcomes are separate. With `unlockKey` and a published snapshot it also replicates to the synced destinations (canonical `DTE/…` paths) unless `replicate: false` or `remoteDestinations` is given, reports each copy it wrote to Facta (a report, not a verification) when the server advertises `byosCopyReport`, and returns non-throwing `warnings` (`byos_not_replicated`, `copy_report_failed`, `confirmation_failed`) and a `confirmation` field (`confirmed`, `pending`, `failed` or `unsupported`): `pending` is the default when nothing reported the document, and `runtime.confirmArchive` / `{ confirmArchive: true }` reports the local archive as the stored copy. See [the temporary copy](temporary-copy.md) and [storage adapters](storage-adapters.md#where-documents-go-each-mode). |
| `recoverOperation(operationId, options?)` | Journal ID and optional `{ request?, archive?, signal?, remoteDestinations?, replicate? }` → `ArchiveEmissionResult` | `issue` and possibly `download`; signing key needed only if the saved operation was never confirmed | Uses the encrypted request snapshot when available and verifies its fingerprint; accepts `request` for legacy journals without a saved snapshot. Reuses the saved idempotency key. Verifies API endpoint, key identity, issuer, and environment before any fiscal request. Expired or mismatched operations stop for manual reconciliation. Also retries unconfirmed BYOS copies and unsent copy reports. |
| `listPendingOperations(archive?)` | Optional archive override → `PendingArchiveOperation[]` | No Facta scope; requires a ready local archive | Lists local operations that still need archive completion or remote-copy reconciliation. Returns an allow-listed summary without the stored fiscal request. Journal contents are encrypted by the archive adapter. |
| `replicateArchive(operationId, archive, destinations, options?)` | Completed local operation, archive, runtime-owned destination adapters, optional signal → `RemoteReplicationReport` | No Facta scope; provider credentials belong to each adapter | Reads and hash-verifies local artifact bytes, then writes/checks copies sequentially and persists one result per destination/artifact. A previously stored matching copy is skipped; ambiguous copies are reconciled where supported. Cancellation or journal-write failure is reported as unknown and requires reconciliation. |
| `diagnoseDestinations(operationId, archive, destinations, options?)` | Completed local operation, archive, runtime-owned destination adapters, optional signal/artifact kinds → `RemoteDestinationProbeReport` | No Facta scope; provider credentials belong to each adapter | Read-only check of existing copies. `stored` confirms matching bytes and read access; `missing` does not trigger a write; `unknown` means the check could not establish state; `unsupported` means the adapter has no check method. It does not prove remote write permission. |
| `print(document, transport?, options?)` | Previously downloaded PDF/ticket; transport defaults to `runtime.printTransport` → `PrintResult` | No Facta scope; transport owns printer access | Submits one job. Reports `submitted` or `unknown`, never physical `printed`. Uncertain submissions are not automatically retried. |

`InvalidationResult` is a union. A new successful invalidation includes its event,
document and JWS. If the API reports that the target was already invalidated,
its idempotent response may contain only the target identifiers and
`yaEstabaInvalidado: true`; that response cannot reconstruct the prior event.
Use `invalidateAndArchive()` when local event recovery is required.

`issueAndArchive` and `recoverOperation` retain the immutable resolved request,
its hash, idempotency key, and remote-copy state in the
encrypted local journal. Remote writers must use stable paths and support
idempotent same-byte writes, or expose `check` so the SDK can resolve an
ambiguous outcome. The built-in destination adapters are documented in
[`storage-adapters.md`](storage-adapters.md). Delivery by e-mail and WhatsApp is done by the API, not
the SDK: mark channels with `issue(…, { deliver })` and start them with
`deliverEmail` / `deliverWhatsApp` (see above).

## The sealed result and the Archivo DTE

`SealedDte.archivoDte?: string` is the exact UTF-8 Archivo DTE: the signed document plus `firmaElectronica` and `selloRecibido`. It is absent in contingency and on API servers that predate it. `archivoDteOf(result)` returns it, or builds the same bytes from `documento`, `jws` and `selloRecibido` (two-space pretty print, document keys first), or `null` when there is no seal. `archivoJson` and `jws` are unchanged. `FactaErrorCode` gains `not_sealed` (HTTP 409): the JSON download of an unsealed document.

## Testing on staging (`0.6.0`)

Install the staging SDK with `npm i @facta-dte/api@next` and point the client at the staging API with a `facta_test_` key created in https://staging.factadte.com. The default `baseUrl` is the PRODUCTION host, so staging needs it explicitly; a staging key sent to the default host fails with `401`, and production keys never go to staging.

```ts
import { Facta, FACTA_STAGING_BASE_URL } from "@facta-dte/api";
const facta = new Facta({
  apiKey: process.env.FACTA_API_KEY!, signKey: process.env.FACTA_SIGN_KEY,
  baseUrl: FACTA_STAGING_BASE_URL, // https://eobxzotnqzgtpuqvmpkc.supabase.co/functions/v1/api-v1
  config: { version: 1, expectedEnvironment: "00" },
});
```

| Field / helper | What it does |
|---|---|
| `LineItem.montoDescu` | Discount of one line in money, between 0 and `cantidad × precioUni`, in the same VAT basis as `precioUni`. For the whole sale use `descuentoGlobal`. |
| `DteRequest.descuentoGlobal` / `GlobalDiscount` | `{ modo: "monto" \| "porcentaje", valor }`: one discount for the whole sale, after line discounts, on 01, 03, 11 and 14 (`400 global_discount_not_supported` on 05/06). Gate on `status().capabilities?.descuentoGlobal`. See [payments-export-renta.md](payments-export-renta.md#global-discount-descuentoglobal). |
| `NonTaxedLine` / `isNonTaxedLine` / `assertNonTaxedLines` | `{ descripcion, noGravado, tipoItem, codigo? }`: a charge (+) or credit (−) that does not affect the tax base, its own line on 01, 03, 05, 06 and 11; only `totalNoGravado` and `totalPagar` move. No sale fields; `tipoItem` required; needs a sale line (`non_taxed_requires_sale_line`); `non_taxed_not_supported` on 14. Checked locally before sending. Gate on `status().capabilities?.noGravado`. See [payments-export-renta.md](payments-export-renta.md#non-taxed-lines-nogravado). |
| `LineItem.tipoVenta` | VAT treatment of the line: `gravada` (default), `exenta` or `no_sujeta`. Chosen by you, never deduced. 01, 03, 05, 06 only; `422` on 11 and 14. |
| `DteRequest.aplicarRetencionIva` / `aplicarPercepcionIva` | 1 % VAT withholding (01, 03) and perception (03 only, goods lines). Never automatic; `400` on other types, refused by the types. |
| `DteRequest.formaPago` / `plazo` / `periodo` | How payment is reported: cash with one method, `pagos[]` for several, credit with `formaPago` + `plazo` + `periodo` (never `pagos`), nothing on 05/06. See [payments-export-renta.md](payments-export-renta.md). |
| `DteRequest.pagos` / `Pago` | 1 to 10 `{ codigo, montoPago, referencia? }` rows (01, 03, 11, 14) that add up to the total to pay to the cent. Not with `formaPago`, not on 05/06 (the types refuse it), not with `condicionOperacion` 2 (`422`). |
| `result.unknownFields`, `unknownFieldWarnings(source)` | `campo_desconocido` warnings of `advertencias`: a request field Facta DTE does not know is ignored and is not in the document. Each has `campo` and, when obvious, `sugerencia`. |
| `prepared.unknownFields`, `error.unknownFields` | The same warnings on `prepare()` results and on a `FactaError` (from `details.advertencias`). Unknown fields are always warnings, never errors. |
| `result.factaWarning`, `parseFactaWarning(header)` | The `Facta-Warning: campo_desconocido; campos=N` response header, parsed to `{ code, count }`. |
| `draft.unknownFields`, `draft.factaWarning` | The same on `createDraft` / `updateDraft`. The field named is **not** in the draft: fix it and save a new version. |
| `error.signedNotTransmitted` | `{ codigoGeneracion, numeroControl, estado: "firmado_sin_transmitir", confirmado, siguientePaso }` on the `503` of a document signed but not sent; never retried. Do not issue again: `retryDocument(codigoGeneracion)`. |
| `FACTA_STAGING_BASE_URL` | The staging API base. |

Catalogue codes that are not in the Ministry's catalogue (`formaPago`, `exportacion.recintoFiscal`, `.regimen`, `.tipoRegimen`) answer `422 validation_failed` with `details.field`, `details.catalog` and `details.supported`, before any control number is spent.

## Types and deeper references

- Public request/response types and DTE union: [`../src/types.ts`](../src/types.ts)
- Client configuration, signatures, and retry implementation: [`../src/client.ts`](../src/client.ts)
- Archive journal and remote-copy states: [`../src/archive.ts`](../src/archive.ts)
- Error codes and rejection flags: [`../src/errors.ts`](../src/errors.ts)
- Diagnostic checks: [`../src/diagnostics.ts`](../src/diagnostics.ts)
- Server request/response schemas: [published OpenAPI contract](https://hcnvknpsbadplnfcflxx.supabase.co/functions/v1/api-v1/v1/openapi.json)

A successful fiscal response can carry `storageErrorCode: "storage_contract_invalid"`
when its storage receipt is malformed or differs from exact inline bytes. The
invalid receipt is omitted; the sealed invoice remains successful. File archive
journals keep this condition pending until copy repair returns a valid receipt.
Managed-only readiness satisfies durable destination checks without a BYOS vault;
signing and catalog reference checks remain independent. Malformed present
capabilities block `diagnose()`; absent older routes are explicitly unknown.
