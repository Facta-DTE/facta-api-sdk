# Starter files

Copy-paste starting points, **type-checked against the SDK in CI** (`pnpm skill:check`).
They are adapted from the playground's real, tested code (`playground/server/recipes/*`,
`playground/server/facta.ts`, `playground/site/sections/*/examples/*`), keeping only what a
real integration needs: the playground's Turnstile, per-visitor quota, response masking and
mock mode are removed, and each file says so in its header.

| File | What it is |
| --- | --- |
| `shared-order.ts` | Your order model, price list and `orderToRequest` (replace with your data). The fiscal request is always built on your server. |
| `express-server.ts` | Express: `createFactaHandler` behind `/api/facta` plus a session endpoint. |
| `nextjs-route.ts` | Next.js App Router: the same two routes as `Request → Response` handlers. |
| `react-checkout.tsx` | React page: asks your server for a session, opens `FactaInvoiceDialog` or `useFactaWindow().open()`. |
| `react-documents.tsx` | React documents screen: `FactaDocumentList`, `FactaDocumentDetail`, download buttons, service status and invalidation through your server's session. Needs the handler's `capabilities` (documented in the file). |
| `webhook-to-invoice.ts` | Order-paid webhook → idempotent issue → e-mail in two calls. An integration example: Facta DTE has no orders. |
| `event-subscription.ts` | Billing events: capability checks, `listEvents` catch-up and `subscribeEvents`, cursor saved only after the handler committed, replay-safe on `eventId`. Server-side only. |

Inside this repo they import `@facta-dte/api`; in your project that resolves to the installed
package. Keys come from environment variables (`FACTA_API_KEY`, `FACTA_SIGN_KEY`,
`FACTA_SESSION_SECRET`) and are never printed. Start with a `facta_test_` key on the same public API: no `baseUrl` is set anywhere (never configure a staging or internal URL); a `facta_live_` key (ambiente `01`, real documents) belongs only in the production deploy, and `express-server.ts` derives `expectedEnvironment` from the key prefix.
