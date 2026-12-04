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
los eventos de un tipo que un servidor más nuevo agregó: se omiten, no se pierden, y `next` ya los pasó. Cada página cuenta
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
| `unavailable` | Su llave no puede leerlo (403), no está (`not_found`: desconocido, ajeno o un borrador que el delta no muestra), el evento no nombra un documento (`no_subject`) o el servidor no tiene `batchReads`. Volver a preguntar no lo cambia. |
| `retryable` | Un 429, un 5xx, un fallo de red o un borrador demasiado nuevo (`draft_not_visible_yet`). El evento está intacto: vuelva a consultarlo más tarde. |

Un fallo de lectura nunca esconde el evento. El 429 se reintenta dentro de `deadlineMs` (30 s por defecto, hasta
`maxAttempts`, 3 por defecto, con espera creciente y **respetando `Retry-After`**); un 403 o 404 no se reintenta. Corren como
máximo `concurrency` lecturas a la vez (2 por defecto).

Recuerde qué es `data`: el estado **más reciente**, no el del momento del evento; en `return.*`, `contingency.sealed` e
`invalidation.sealed` es el **documento objetivo**, no el evento. Un evento de borrador se enriquece con el borrador de la
propia llave (`GET /v1/drafts?cambiadosDesde=`): el borrador de otra llave es `unavailable`, y uno que una persona tiene abierto
en la app no aparece en esa lectura hasta que lo suelta. Cada lectura cuenta contra el techo de la llave.

## Prefiera los métodos por lista

Ningún método por documento está obsoleto: `getDocumentStatus`, `confirmDocumentStorage`, `listDrafts` y las rutas de archivo
siguen contestando igual, y `getDocumentStatus` sigue siendo la consulta natural de UN documento. Para seguir varios, los
métodos por lista cuestan un número fijo de llamadas en vez de una por documento:

| En vez de un ciclo de… | Use |
|---|---|
| `getDocumentStatus(code)` | `getDocuments(codes)` (100 por llamada; contesta también por rechazados) |
| `listDrafts()` + `getDraft(id)` | `listDraftsChangedSince(checkpoint, { include: ["dte"] })` |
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
