# Eventos de facturación y lecturas por lote

[English guide](events.md) · [Webhooks](webhooks.es.md) · [Borradores](drafts.es.md) · [Referencia de métodos](reference.es.md) · [README en español](../README.es.md)

Requiere una API que anuncie `capabilities.billingEvents` (eventos) y `capabilities.batchReads` (lecturas por lote) en
`GET /v1/status`. Sin ellas, los métodos de esta guía lanzan `billing_events_unsupported` / `batch_reads_unsupported`
**antes de enviar nada**; todos los métodos por documento siguen funcionando igual que siempre.

## Qué es un evento

Un evento de facturación avisa que un documento o un borrador cambió de estado: `dte.signed`, `dte.rejected`, `dte.sealed`,
`dte.abandoned`, `dte.invalidated`, `contingency.sealed`, `invalidation.sealed`, `return.signed`, `return.rejected`,
`return.sealed` y `draft.created`, `.updated`, `.claimed`, `.returned`, `.issuing`, `.pending`, `.issued`, `.discarded`,
`.cancelled`, `.expired`. Trae **solo ids y estados**: nunca receptor, importes, líneas ni archivos. El mismo cuerpo llega
en un webhook y en `listEvents`; `eventId` identifica la transición en los dos, así que deduplique por él.

`BillingEvent` es una unión discriminada por `event`. Los campos conservan los nombres del servidor (`codigoGeneracion`,
`borradorId`, `estado`, `ambiente`, `cursor`, `at`…). `cursor` es una cadena decimal, nunca un número.

## Seguir los eventos sin webhook

```ts
let since = await load("cursor"); // omítalo la primera vez: empieza desde ahora
for (;;) {
  try {
    const page = await facta.listEvents({
      since,
      filters: { events: ["dte.sealed", "dte.rejected"], tiposDte: ["01", "03"] },
      limit: 100,
    });
    await facta.processEvents(page.events, { onEvent: (outcome) => save(outcome) }); // lecturas por lote
    since = page.next;
    await store("cursor", since); // solo después de que su proceso terminó bien
    if (!page.hasMore) break; // una página vacía puede decir hasMore: siga
  } catch (error) {
    if (error instanceof EventCursorExpiredError) {
      await resync(); // liste de nuevo sus documentos y continúe desde error.head
      since = error.head!;
      continue;
    }
    throw error;
  }
}
```

Los eventos se conservan 30 días. Un `since` más viejo es `410 event_cursor_expired`, que el SDK lanza como
`EventCursorExpiredError` (`retentionFloor`, `head`). La entrega es al menos una vez y puede repetirse: haga idempotentes
sus efectos por `eventId` y avance el cursor solo cuando su proceso terminó de forma duradera. `page.unknownEvents` guarda
los eventos de un tipo que un servidor más nuevo agregó: no se interpretan en `events`, `next` ya los pasó y nunca se reenvían: léalos de la página si los necesita. Cada página cuenta
contra el techo de solicitudes de la llave: respete `Retry-After` cuando reciba un 429.

## Registrar un webhook

```ts
const hook = await facta.createWebhook({
  url: "https://example.com/facta/hook",
  events: ["dte.sealed", "draft.issued"], // los de facturación se piden por nombre; por defecto no se envía ninguno
  environments: ["00"], // solo el ambiente de la llave
  dteTypes: ["01", "03"],
  origins: ["api"],
  includeDrafts: true, // obligatorio para draft.* (y el alcance `draft` / `drafts:read`)
});
```

Los eventos del catálogo y su registro no cambian. Una suscripción empieza desde su creación: nunca recibe eventos anteriores.

## Recibir una entrega

```ts
app.post("/facta/hook", express.raw({ type: "application/json" }), async (req, res) => {
  const handled = await facta.handleWebhook(req.body, req.header("Facta-Signature"), secret, {
    replayStore,
    onEvent: async (h) => { if (h.kind === "billing") await commit(h.outcome); },
  });
  if (!handled.ok) return res.sendStatus(handled.reason === "replayed" ? 204 : 400);
  res.sendStatus(204); // si onEvent lanzó un error, no llega aquí: responda 5xx y Facta reintenta
});
```

`handleWebhook` verifica primero la firma sobre el cuerpo crudo (el mismo verificador de `verifyWebhook`) y después
despacha: un evento de facturación se vuelve un `EventOutcome`; cualquier otro (catálogo, `webhook.test`) sale como
`kind: "other"` con la entrega verificada.

## Consulta de datos: activa por defecto y por lotes

Por defecto, el SDK consulta el documento o borrador cuando recibe un evento y le entrega el evento junto con los datos que
su llave tiene permiso de consultar. Los webhooks y el registro de eventos solo transportan identificadores y estados. Si
usted ya tiene los datos o solo necesita saber que cambió el estado, configure `enrich: false`. Es la mejor forma de ahorrar
solicitudes: evita la consulta adicional. **La consulta es por lotes**: el SDK agrupa los eventos y hace UNA llamada
`GET /v1/dte?codigos=` por cada 100 códigos de documento (25 con `includeDte`) y UNA lectura de borradores por grupo,
nunca una solicitud por evento. Con `enrich: false` no hace ninguna solicitud adicional (ni siquiera la de capacidades). La
recuperación de eventos perdidos (`listEvents`) sí usa solicitudes de la API. Consulte los encabezados `RateLimit-*` y
respete `Retry-After` cuando reciba un 429. Los datos consultados reflejan el estado actual, no necesariamente el del momento
del evento.

```ts
const outcomes = await facta.enrichEvents(page.events); // 250 eventos de documento: 3 lecturas
const crudos = await facta.enrichEvents(page.events, { enrich: false }); // 0 lecturas
```

Cada `EventOutcome` es `{ event, data?, enrichment, fetchedAt?, error? }`:

| `enrichment` | Significado |
|---|---|
| `ok` | `data` es la fila del documento (`ListedDte`) o el `Draft`, leído ahora. |
| `disabled` | `enrich: false`; no se hizo ninguna solicitud. |
| `unavailable` | Su llave no puede leerlo (403), no está (`not_found`: desconocido, ajeno o un borrador de otra llave), el evento no nombra un documento (`no_subject`) o el servidor no tiene `batchReads`. Volver a preguntar no lo cambia. |
| `retryable` | Un 429, un 5xx, un fallo de red. El evento está intacto: vuelva a consultarlo más tarde. |

Un fallo de lectura nunca esconde el evento. El 429 se reintenta dentro de `deadlineMs` (30 s por defecto, hasta
`maxAttempts`, 3 por defecto, con espera creciente y **respetando `Retry-After`**); un 403 o 404 no se reintenta. Corren como
máximo `concurrency` lecturas a la vez (2 por defecto).

Recuerde qué es `data`: el estado **más reciente**, no el del momento del evento; en `return.*`, `contingency.sealed` e
`invalidation.sealed` es el **documento objetivo**, no el evento. Un evento de borrador se enriquece con el borrador de la
propia llave (`GET /v1/drafts?ids=`, one call per 100 ids): el borrador de otra llave es `unavailable` (`not_found`), y uno que una persona tiene abierto
en la app sale con su estado real. Cada lectura cuenta contra el techo de la llave.

## Eventos en vivo por WebSocket

```ts
const subscription = await facta.subscribeEvents({
  cursorStore: { get: () => db.getCursor(), set: (cursor) => db.saveCursor(cursor) }, // por llave + filtros + ambiente
  filters: { events: ["dte.sealed", "dte.rejected"] },
  onEvent: async (outcome) => { await commit(outcome); }, // lance un error para dejar el cursor donde está
  onError: (error) => log.warn(error),
});
// después: await subscription.close();   subscription.stopped resuelve con { reason, error? }
```

El socket es un **canal de avisos**: solo dice «algo cambió» (ids y estados). Un aviso puede perderse, así que la fuente de
verdad es `GET /v1/events` desde su propio cursor, y el SDK lo lee **al conectar, cada 15 minutos aunque el socket parezca
sano y después de cada aviso** (con espera corta: una lectura por ráfaga). El cursor se guarda con `cursorStore.set` solo
después de que `onEvent` terminó bien para la página, y solo con un cursor leído por el registro, así que un aviso posterior
nunca se guarda por encima de un hueco. La entrega es al menos una vez: un fallo repite, nunca salta; deduplique por
`eventId`. La primera vez, con el almacén vacío, empieza desde ahora.

- **Reconexión.** Un corte, `4000 lease_expired` (la conexión vive 24 horas), `1008 permissions_changed` y `1013
  slow_consumer` reconectan con un **ticket nuevo** y espera creciente con variación (1 a 60 s); un 429 al pedir el ticket
  espera al menos `Retry-After`. Tras cada reconexión el SDK se pone al día antes de confiar en un aviso.
- **Parada.** `401` / `403`, `1008 access_revoked`, un cursor vencido (`event_cursor_expired`: sincronice como con
  `listEvents`) y un servidor sin soporte lo detienen definitivamente: lea `await subscription.stopped` (`reason`, `error`)
  y `onError`.
- **Consulta de datos** como arriba: activa, por lotes, `enrich: false` no hace lecturas extra.
- **Entorno.** Usa el `WebSocket` global (Node 22+, Deno, Bun). Si no, pase `webSocket: (url, protocols) => new WS(url, protocols)`
  (por ejemplo el paquete `ws`). El ticket viaja como segundo subprotocolo por defecto, para que nunca aparezca en una
  dirección (`ticketIn: "url"` envía `?ticket=`).
- **Solo del lado del servidor.** El ticket es un secreto de portador (60 segundos, un solo uso) y su llave de API nunca va en
  un navegador: nunca reenvíe un ticket, ni esta suscripción, a un cliente. En PHP y hosting compartido consulte `listEvents` o
  use webhooks.
- Requiere `capabilities.billingEventStream`, que solo se anuncia donde el canal en vivo está desplegado. Sin ella,
  `subscribeEvents` lanza `event_stream_unsupported` y no abre nada: use `listEvents` o un webhook.

## Prefiera los métodos por lista

Ningún método por documento está obsoleto: `getDocumentStatus`, `confirmDocumentStorage`, `listDrafts` y las rutas de archivo
siguen contestando igual, y `getDocumentStatus` sigue siendo la consulta natural de UN documento. Para seguir varios, los
métodos por lista cuestan un número fijo de llamadas en vez de una por documento:

| En vez de un ciclo de… | Use |
|---|---|
| `getDocumentStatus(code)` | `getDocuments(codes)` (100 por llamada; contesta también por rechazados) |
| `getDraft(id)` | `getDrafts(ids)` (100 por llamada) |
| `listDrafts()` periódico | `listDraftsChangedSince(checkpoint, { include: ["dte"] })` |
| `downloadDocument(code, "json")` tras un listado | `listDocuments({ include: ["dte"] })` / `getDocuments(codes, { include: ["dte"] })` |
| `confirmDocumentStorage(code, …)` | `confirmStorage(items)` (100 por llamada) |

```ts
const { documentos, noEncontrados } = await facta.getDocuments(codes);

let checkpoint = await load("drafts"); // instante ISO la primera vez
for await (const page of facta.draftChanges(checkpoint, { include: ["dte"] })) {
  for (const draft of page.drafts) await apply(draft); // los borradores emitidos traen archivoDte
  await store("drafts", page.checkpoint); // después de procesar la página
}
const { results, confirmed, failed } = await facta.confirmStorage(items); // un elemento que falla no detiene a los demás
```

Con una integración de 1 000 documentos al día son unas 2 llamadas por ciclo en vez de 5 por documento.
