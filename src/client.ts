// The Facta client. Node 22+, Deno, Bun and the browser — `fetch` and
// `crypto.randomUUID` are the only two globals it touches, and both are
// standard everywhere.
//
// TWO RULES THIS FILE OBEYS, and a test enforces (`test/architecture.test.ts`):
//
//   1. NO FISCAL LOGIC. Not one VAT rate, rounding rule, control-number format
//      or catalog. The server computes; this transports.
//   2. NO SIGNING. What signs a document never passes through here. Decision of
//      Marvin, 2-sep: «para los SDK no necesitas firmar, solo manejar los
//      vaults; las firmas es en el server».
//
//      What DOES pass through, on the two routes that sign, is
//      `X-Facta-Sign-Key`: the password that opens the signing vault ON THE
//      SERVER. The SDK forwards it and does nothing with it — no derivation, no
//      storage, no logging. That is the whole point of the two-vault design:
//      the API key alone authenticates and cannot sign, so a leaked token is a
//      scare rather than the power to emit fiscal documents in your name.
//
//      `FACTA_UNLOCK_KEY` (prefix `factauk_`) is the OTHER password and it must
//      never reach this class: it opens the storage credentials, locally, and
//      the day it travels to Facta the promise «tu almacenamiento no lo abrimos
//      nosotros» stops being true. The constructor refuses it by prefix.
//
// What it DOES add over a bare `fetch`, and why each thing earns its lines:
//
//   · An `Idempotency-Key` per operation, generated when the caller does not
//     supply one, and REUSED across retries. Retrying with a fresh key is the
//     bug this header exists to prevent, so the SDK must never generate a
//     second one for the same call.
//   · Retries only where a retry is safe: `409 idempotency_in_flight` (the
//     first attempt is still working) and 502/503 (nobody judged anything).
//     Never on 4xx and never on a rejection.
//   · Typed errors, so `catch (e) { if (e.isRejection) … }` is the whole
//     error-handling story.

import { FactaError, type FactaErrorCode } from "./errors.ts";
import {
  catalogChangesOf,
  type CatalogChangesOptions,
  type CatalogChangesPage,
  type Webhook,
  type WebhookChanges,
  type WebhookInput,
  type WebhookWithSecret,
  type WebhookDelivery,
  type WebhookReplayStore,
  type WebhookVerifyFailure,
  verifyWebhook,
  webhookBody,
  webhookOf,
} from "./webhooks.ts";
import {
  type BillingEvent,
  type EnrichOptions,
  type EnrichPorts,
  type EventOutcome,
  type EventPage,
  type ListEventsOptions,
  ENRICH_DOCUMENTS_PER_CALL,
  ENRICH_DOCUMENTS_WITH_DTE_PER_CALL,
  enrichEvents as enrichBillingEvents,
  EventCursorExpiredError,
  eventPageOf,
  eventsQuery,
  parseBillingEvent,
} from "./billing-events.ts";
import {
  type EventSocket,
  type EventSocketFactory,
  type EventSubscription,
  type EventTicket,
  runEventStream,
  type SubscribeEventsOptions,
} from "./event-stream.ts";
import {
  type Draft,
  type DraftInput,
  type DraftChangesPage,
  type DraftInclude,
  type DraftsBatch,
  type DraftPage,
  type ListDraftsChangedOptions,
  type ListDraftsOptions,
  draftBody,
  draftChangesPageOf,
  draftIdsPerCall,
  draftsBatchOf,
  draftIncludeParam,
  draftOf,
  draftPageOf,
  draftKey,
  draftVersion,
} from "./drafts.ts";
import { validateFactaConfig } from "./config-validation.ts";
import { validateFseWithholdingRequest } from "./fse-withholding.ts";
import {
  confirmationBody,
  isStorageConfirmation,
  isUnconfirmedPage,
  type ListUnconfirmedOptions,
  sha256OfBytes,
  type StorageConfirmation,
  type StorageConfirmationInput,
  type StorageConfirmationItem,
  type StorageConfirmationsBatch,
  storageConfirmationResultsOf,
  type StoreAndConfirmDocumentResult,
  type StoreAndConfirmOptions,
  type StoreAndConfirmReport,
  type UnconfirmedDocument,
  type UnconfirmedPage,
} from "./confirm-storage.ts";
import { envelopeDigest, fingerprintV1 } from "./jcs.ts";
import {
  CATALOG_WRITE_MESSAGES,
  nextCursor,
  normalizeCustomer,
  normalizeProduct,
  prepareCustomer,
  prepareProduct,
  recordOf,
  requireId,
  rowsOf,
} from "./catalog-write.ts";
import { buildSyncedDestinations, readDocumentIdentity } from "./byos-copies.ts";
import { completeLocally, summarizeRows } from "./listed-dte.ts";
import { createReferenceClock, type ReferenceClock } from "./reference-clock.ts";
import { DEFAULT_CLOCK_URL } from "./clock-config.ts";
import { submitPrintJob, type PrintResult, type PrintTransport } from "./printing.ts";
import {
  EmergencyDesk,
  emergencyWarningCodes,
  EMERGENCY_STORE_INFO,
  replicateEmergency,
  type EmergencyEvent,
  type EmergencyFiles,
  type EmergencyInfo,
  type EmergencyReplication,
  type EmergencyReport,
  type EmergencyStoreFn,
  type EmergencyTrigger,
} from "./emergency.ts";
import { diagnoseStatus, type DiagnoseOptions, type DiagnosticsReport } from "./diagnostics.ts";
import type {
  ArchiveArtifact,
  ArchiveEmissionOptions,
  ArchiveEmissionResult,
  ArchiveOperation,
  ArchiveOperationIdentity,
  ArchiveWarning,
  InvalidationArchive,
  InvalidationArchiveResult,
  InvalidationOperation,
  InvoiceArchive,
  PendingArchiveOperation,
  RemoteArtifactDestination,
  RemoteCopyRecord,
  RemoteDestinationProbeReport,
  RemoteReplicationReport,
} from "./archive.ts";
import { withWarnings } from "./warnings.ts";
import { assertNonTaxedLines } from "./non-taxed.ts";
import { assertObservations } from "./observations.ts";
import { DEBUG_HEADER, DEBUG_TIMINGS, debugFromBody, debugFromServerTiming } from "./debug.ts";
import { deliveryRequestFor, GENERATION_CODE, isFinalDeliveryState } from "./delivery.ts";
import type {
  CatalogCustomer,
  CatalogMode,
  CatalogProduct,
  CatalogWriteOptions,
  CustomerInput,
  ProductInput,
  CatalogReadOptions,
  CatalogSearchOptions,
  DeliverOptions,
  DeliveryChannel,
  DeliveryChannelResult,
  DeliveryRequest,
  DeliveryStatus,
  DocumentStatus,
  DocumentRow,
  DocumentsBatch,
  ListedDte,
  PreparedDte,
  InvalidationResult,
  DtePage,
  DownloadedDocument,
  HoldingPage,
  ListDocumentsFilters,
  ListPendingDocumentsFilters,
  PendingDocumentsPage,
  PendingNotRetryableReason,
  RecoverServerPendingOptions,
  RecoverServerPendingReport,
  RetryResult,
  IssueResult,
  LineItem,
  ManagedDocumentCopy,
  ManagedStorageReceipt,
  ManagedStorageStatus,
  InvalidationRequest,
  DteRequest,
  DteType,
  Representation,
  RepresentationTemplates,
  ReturnResult,
  ReturnRequest,
  Status,
  WaitedDelivery,
  WaitForDeliveryOptions,
} from "./types.ts";

export interface FactaOptions {
  /** `facta_test_<id>.<secreto>` (or `facta_live_…`). Read it from your secret
   * manager, not from a file in the repository. */
  apiKey: string;
  /**
   * `factask_…` — the password that opens your signing vault, on Facta's
   * server, for the length of one signature. Required to emit; not needed to
   * query. Keep it in your deployment's secret manager and NOT in the same
   * `.env` as `apiKey`: storing both together throws away half the defence.
   */
  signKey?: string;
  /** `factauk_…` opens the downloaded destination vault locally; this value is never sent. */
  unlockKey?: string;
  /** Defaults to the public production function; a facta_test_ key still uses MH test mode. */
  baseUrl?: string;
  /** Whole-request deadline, milliseconds. The MH can take ~40 s to answer. */
  timeoutMs?: number;
  /**
   * Functions region to pin every request to, sent as `x-region`. By default the client reads
   * `/v1/status` once, learns the API's region and uses it (falling back to a built-in default
   * for older APIs). A string overrides discovery; `false` disables the header. Also read from
   * `config.region` and the `FACTA_API_REGION` environment variable (in that order after this option).
   */
  region?: string | false;
  /** How many times to retry the two retryable conditions. */
  maxRetries?: number;
  /** Injected in tests. */
  fetch?: typeof globalThis.fetch;
  /**
   * Reference clock for the timestamps this SDK writes (archive records) and
   * signs (S3 uploads). Default `true`: calibrate lazily against the public
   * `https://clock.factadte.com/`, then keep time locally with no further
   * requests for hours. Pass a URL to use another endpoint or `false` to use
   * the device clock. Documents' own date and time are always set by the Facta
   * server; this clock never touches them. An unreachable clock service falls
   * back to the device clock and never fails an operation.
   */
  clock?: boolean | string;
  /** Fetch used only to calibrate the clock. Defaults to `fetch`. */
  clockFetch?: typeof globalThis.fetch;
  /**
   * A debugging aid, off by default: `{ timings: true }` sends `X-Facta-Debug: timings`, and the
   * API answers with its per-step processing times, exposed as `result.debug` (read from the
   * `Server-Timing` header when the body carries none). Do not leave it on in production.
   */
  debug?: DebugOptions;
  /** Versioned non-secret client behavior. Credentials remain separate above. */
  config?: FactaConfigV1;
  /** Runtime adapters and stores; keep separate from serializable scalar config and credentials. */
  runtime?: FactaRuntimeConfigV1;
}

/** Serializable behavioral defaults; never include credentials or runtime adapters here. */
export interface FactaConfigV1 {
  version: 1;
  /** Assert that this client is connected to the intended API key environment. */
  expectedEnvironment?: "00" | "01";
  /** Scopes the application expects this API key to have; checked by diagnose(). */
  requiredScopes?: readonly string[];
  /** @deprecated No effect since 0.6 (there is no local catalogue snapshot); accepted so saved configs keep loading. */
  allowStaleCatalogReads?: boolean;
  /** Default ticket width in millimeters; 40–120, defaults to 80. */
  ticketPaperWidthMm?: number;
  /** Whole-request deadline, including reading the response body. */
  timeoutMs?: number;
  /** Retry count for explicitly retryable conditions. */
  maxRetries?: number;
  /** API base URL. */
  baseUrl?: string;
  /** Functions region to send as `x-region`; `false` disables discovery. */
  region?: string | false;
}

/** Runtime-only defaults for capabilities implemented by the integrator. */
export interface FactaRuntimeConfigV1 {
  version: 1;
  archive?: InvoiceArchive;
  invalidationArchive?: InvalidationArchive;
  remoteDestinations?: readonly RemoteArtifactDestination[];
  /** Default `true`: replicate to the destinations synced from the Facta app. `false` opts out. */
  replicate?: boolean;
  printTransport?: PrintTransport;
  /**
   * The emergency safeguard: YOUR function, called only when Facta could not store a
   * document durably (server warnings) or every replication failed. It receives the
   * Archivo DTE, the stored original JSON, the PDF and what happened, once per
   * document. The SDK ships no storage of its own; see guides/emergency.md.
   */
  emergencyStore?: EmergencyStoreFn;
  /** Optional alert hook for the same emergencies; errors are swallowed. */
  onEmergency?: (event: EmergencyEvent) => void | Promise<void>;
  /**
   * Default `false`. When `true`, `issueAndArchive` / `recoverOperation` tell Facta the document is
   * stored as soon as the local archive holds it (`POST …/storage-confirmation`, `where:
   * "local-archive"`). Turn it on only when the archive is durable storage you are responsible
   * for: a `FileInvoiceArchive` on a disk that is backed up, not a temporary folder.
   */
  confirmArchive?: boolean;
}

/** `facta.emergency`. */
export interface FactaEmergencyApi {
  /** Whether `runtime.emergencyStore` is set. */
  readonly configured: boolean;
  /** Re-try normal replication (configured and synced destinations, then the copy report) from files your store kept. */
  replicate(files: EmergencyFiles, info: Pick<EmergencyInfo, "codigoGeneracion" | "numeroControl" | "fecEmi">): Promise<EmergencyReplication>;
}

/** Per-operation fields remain explicit; configured runtime adapters are fallbacks. */
export type FactaArchiveEmissionOptions = Omit<ArchiveEmissionOptions, "archive"> & {
  archive?: InvoiceArchive;
  /** Mark delivery channels. Part of the journaled request, so a recovery replays it. */
  deliver?: DeliverOptions;
  /** Per call override of `runtime.confirmArchive`: report the local archive as the stored copy. */
  confirmArchive?: boolean;
};

export interface FactaInvalidationArchiveOptions {
  archive?: InvalidationArchive;
  /** Stable application command ID, reused when resuming. */
  operationId: string;
  /** Stable API idempotency key, reused after process restarts. */
  idempotencyKey: string;
  signal?: AbortSignal;
}

/** What to ask the API to report about a call. Debugging only. */
export interface DebugOptions {
  /** Ask for per-step processing times (`X-Facta-Debug: timings`). */
  timings?: boolean;
}

export interface SignOptions extends CallOptions {
  /** Per-sale values and template choice for the graphical representation of the signed document. */
  representacion?: Representation;
  /**
   * Sheet-only notes in the prepared document's line order, one entry per line.
   * Supply an empty object for lines without notes. Never edit the prepared document.
   */
  items?: ReadonlyArray<Pick<LineItem, "nota">>;
}

export interface CallOptions {
  /** Per-call override of the client's `debug` option. */
  debug?: DebugOptions;
  /**
   * Supply your own when your system already has an id for this sale (an order
   * number, a POS ticket). That is strictly better than a random one: it makes
   * the operation idempotent across process restarts, not just across retries.
   */
  idempotencyKey?: string;
  /** Abort this operation; retries are stopped with the same signal. */
  signal?: AbortSignal;
}

/** Header carrying fingerprint-v1 (see conformance/fingerprint-v1.md). */
const FINGERPRINT_HEADER = "X-Facta-Request-Fingerprint";
/** The only routes whose idempotency claim may be hashed by fingerprint. */
const FINGERPRINT_PATHS: ReadonlySet<string> = new Set(["/v1/dte", "/v1/dte/prepare"]);

/** Internal: `CallOptions` plus the fingerprint some routes send. Never public. */
type RequestOptions = CallOptions & { fingerprint?: string; headers?: Record<string, string>; onHeaders?: (headers: Headers) => void };

/** `CallOptions` of the calls that can mark delivery channels. */
export interface IssueOptions extends CallOptions {
  /**
   * Mark e-mail and/or WhatsApp delivery. Issuing never waits for it: the
   * result carries `entrega.token`, and `deliverEmail` / `deliverWhatsApp`
   * start each channel within five minutes.
   */
  deliver?: DeliverOptions;
}

export interface DownloadOptions {
  /** Require the managed copy without temporary holding fallback (JSON/PDF only). */
  source?: "managed";
  signal?: AbortSignal;
  /** Ticket roll width in millimeters. The renderer supports integer widths from 40 through 120; default 80. */
  paperWidthMm?: number;
  /**
   * JSON only: ask for the stored original instead of the Archivo DTE (the
   * default). Needed for a contingency document, which has no seal yet.
   */
  raw?: boolean;
}

export interface DestinationSnapshot {
  version: number;
  destinos: Array<{ id: string; kind: string; label: string; secret: string }>;
}

interface RemoteOptions {
  destinations?: readonly RemoteArtifactDestination[] | undefined;
  replicate?: boolean | undefined;
  confirmArchive?: boolean | undefined;
}

/** The API's largest catalog page (`limite`). */
const SERVER_CATALOG_PAGE = 200;

export const FACTA_PRODUCTION_BASE_URL = "https://hcnvknpsbadplnfcflxx.supabase.co/functions/v1/api-v1";
const DEFAULT_BASE_URL = FACTA_PRODUCTION_BASE_URL;
/**
 * The staging API (test key `facta_test_…`, MH test environment 00; nothing reaches production). The
 * client defaults to the production URL, so a staging integration passes `baseUrl: FACTA_STAGING_BASE_URL`.
 */
export const FACTA_STAGING_BASE_URL = "https://eobxzotnqzgtpuqvmpkc.supabase.co/functions/v1/api-v1";
const RETRYABLE: ReadonlySet<FactaErrorCode> = new Set([
  "idempotency_in_flight",
  // Another retry of the same pending document holds the claim; nothing was sent.
  "retry_in_progress",
  "mh_unreachable",
  "service_unavailable",
  "correlative_unavailable",
  "storage_unavailable",
  // The shared data key could not be opened for this request, or is mid-rotation: both are the
  // server's 503 and clear on their own. `data_grant_revoked` (403) is the owner's decision and
  // is never retried.
  "data_grant_unavailable",
  "data_epoch_stale",
  "network_error",
]);

/** Local checks that save a round trip: the server enforces the same rules. */
function validateReturnRequest(request: ReturnRequest): void {
  if (!isRecord(request) || !Array.isArray(request.items) || request.items.length === 0) {
    throw new TypeError("registerReturn requires at least one item.");
  }
  for (const [index, item] of request.items.entries()) {
    const label = `items[${index}]`;
    if (!isRecord(item) || !Number.isInteger(item.linea) || (item.linea as number) < 1) {
      throw new RangeError(`${label}.linea must be an integer from 1 (the first line of the document is 1).`);
    }
    const hasQuantity = item.cantidad !== undefined;
    const hasCharge = item.noGravado !== undefined;
    if (hasQuantity === hasCharge) {
      throw new TypeError(`${label} must carry exactly one of cantidad or noGravado.`);
    }
    if (hasQuantity && !(typeof item.cantidad === "number" && Number.isFinite(item.cantidad) && item.cantidad > 0)) {
      throw new RangeError(`${label}.cantidad must be a number greater than zero.`);
    }
    if (hasCharge && !(typeof item.noGravado === "number" && Number.isFinite(item.noGravado) && item.noGravado !== 0)) {
      throw new RangeError(`${label}.noGravado must be a non-zero number.`);
    }
  }
  if (request.fechaEvento !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(request.fechaEvento)) {
    throw new RangeError("fechaEvento must be YYYY-MM-DD.");
  }
}

function newIdempotencyKey(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  // Older Node without randomUUID. Random enough for a key whose only job is
  // to be unique within one caller's 24-hour window.
  return `facta-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function digestEnvelope(envelope: object): Promise<string> {
  return envelopeDigest(envelope);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes).buffer as ArrayBuffer));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64Bytes(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStorageSource(value: string | null): value is "managed" | "holding" | "archive" {
  return value === "managed" || value === "holding" || value === "archive";
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const digestPattern = /^[0-9a-f]{64}$/i;
const validBytes = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const validTimestamp = (value: unknown) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));

function isManagedStorageReceipt(value: unknown): value is ManagedStorageReceipt {
  if (!isRecord(value) || (value.destination !== "managed" && value.destination !== "none") ||
    (value.environment !== "00" && value.environment !== "01") || typeof value.operationId !== "string" || !uuidPattern.test(value.operationId)) return false;
  const validArtifact = (artifact: unknown) => {
    if (!isRecord(artifact) || !["stored", "pending", "failed", "not_configured", "unsupported"].includes(String(artifact.state)) ||
      !(artifact.sha256 === null || typeof artifact.sha256 === "string" && digestPattern.test(artifact.sha256)) ||
      !(artifact.bytes === null || validBytes(artifact.bytes)) || !(artifact.storedAt === null || validTimestamp(artifact.storedAt)) ||
      !(artifact.errorCode === null || typeof artifact.errorCode === "string" && /^[a-z][a-z0-9_]*$/.test(artifact.errorCode)) || typeof artifact.retryable !== "boolean") return false;
    if (value.destination === "none" && artifact.state === "stored") return false;
    return artifact.state !== "stored" || (typeof artifact.sha256 === "string" && validBytes(artifact.bytes) && validTimestamp(artifact.storedAt) && artifact.errorCode === null && !artifact.retryable);
  };
  return validArtifact(value.json) && validArtifact(value.pdf);
}

function isManagedStorageStatus(value: unknown): value is ManagedStorageStatus {
  if (!isRecord(value) || value.capabilityVersion !== 1 || !isRecord(value.managed) || !isRecord(value.byos)) return false;
  const managed = value.managed;
  const nullableBytes = (field: unknown) => field === null || validBytes(field);
  const nullableString = (field: unknown) => field === null || typeof field === "string";
  return typeof managed.configured === "boolean" && typeof managed.ready === "boolean" &&
    typeof managed.state === "string" && (managed.integration === "ready" || managed.integration === "unavailable") &&
    (!managed.ready || managed.configured && managed.integration === "ready" && managed.state === "ready" && managed.bucketState === "ready" &&
      validBytes(managed.quotaBytes) && validBytes(managed.usedBytesTotal) && validBytes(managed.reservedBytesTotal) &&
      (managed.usedBytesTotal as number) + (managed.reservedBytesTotal as number) < (managed.quotaBytes as number) &&
      (managed.coveredUntil === null || validTimestamp(managed.coveredUntil) && Date.parse(managed.coveredUntil as string) > Date.now())) &&
    [managed.quotaBytes, managed.usedBytes, managed.reservedBytes, managed.usedBytesTotal, managed.reservedBytesTotal].every(nullableBytes) &&
    [managed.coveredUntil, managed.accessUntil].every((field) => field === null || validTimestamp(field)) &&
    [managed.bucketState, managed.backupState].every(nullableString) && typeof value.byos.ready === "boolean" &&
    isKindList(value.supportedKinds) && value.supportedKinds.includes("json") && value.supportedKinds.includes("pdf") &&
    isKindList(value.unsupportedKinds) && !value.unsupportedKinds.some((kind) => (value.supportedKinds as string[]).includes(kind));
}

// The kind lists are capabilities, so they grow: since the server stores the
// invalidation event as its own file it answers supportedKinds
// [json, pdf, invalidation] and unsupportedKinds [ticket]. Demanding exactly
// [json, pdf] made every getStorageStatus() on that server fail with
// storage_contract_invalid. Unique lowercase kind names; extra kinds accepted.
function isKindList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((kind) => typeof kind === "string" && /^[a-z][a-z0-9_]*$/.test(kind)) &&
    new Set(value).size === value.length;
}

function isManagedDocumentCopies(value: unknown): value is { capabilityVersion: 1; copies: ManagedDocumentCopy[] } {
  return isRecord(value) && value.capabilityVersion === 1 && Array.isArray(value.copies) &&
    new Set(value.copies.map((copy) => isRecord(copy) ? `${String(copy.generationCode).toUpperCase()}:${String(copy.kind)}` : "invalid")).size === value.copies.length && value.copies.every((copy) =>
    isRecord(copy) && typeof copy.generationCode === "string" && uuidPattern.test(copy.generationCode) && (copy.kind === "json" || copy.kind === "pdf" || copy.kind === "invalidation") &&
    (copy.environment === "00" || copy.environment === "01") && ["stored", "pending", "failed"].includes(String(copy.state)) &&
    validBytes(copy.bytes) && typeof copy.sha256 === "string" && digestPattern.test(copy.sha256) && typeof copy.issuedDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(copy.issuedDate) && Number.isFinite(Date.parse(copy.issuedDate)) && new Date(copy.issuedDate).toISOString().slice(0, 10) === copy.issuedDate &&
    (copy.storedAt === null || validTimestamp(copy.storedAt)) && (copy.state !== "stored" || validTimestamp(copy.storedAt))
  );
}

const cancelled = () => new DOMException("Operation cancelled.", "AbortError");
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  throwIfAborted(signal);
  const timer = setTimeout(done, ms);
  function done() {
    signal?.removeEventListener("abort", abort);
    resolve();
  }
  function abort() {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    reject(cancelled());
  }
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
});

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Operation cancelled.", "AbortError");
  }
}

/** The routes that open the signing vault, and therefore the only ones that
 * carry the second password. `prepare` is deliberately not one of them: it
 * reserves a correlative and builds a document, and neither needs a signature. */
const SIGNING_PATHS: ReadonlySet<string> = new Set(["/v1/dte", "/v1/dte/sign"]);
/** The two events signed on a document's own path: `/invalidate` and `/return`. */
const SIGNING_EVENT_PATH = /^\/v1\/dte\/[^/?]+\/(?:invalidate|return)$/;
/** Issuing a draft opens the signing vault like `POST /v1/dte`, so it carries the second password too. */
const SIGNING_DRAFT_PATH = /^\/v1\/drafts\/[^/?]+\/issue$/;
/** Retrying a pending document needs the vault too: the Hacienda credentials live there. */
const SIGNING_RETRY_PATH = /^\/v1\/dte\/[^/?]+\/reintentar$/;
const SENSITIVE_ERROR_FIELD = /(?:authorization|api[-_]?key|sign[-_]?key|unlock[-_]?key|password|passphrase|secret|token|credential|private[-_]?key|ciphertext|refresh[-_]?token|service[-_]?key)/i;

function redactErrorValue(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (depth > 8) return "[omitted]";
  if (typeof value === "string") {
    return secrets.reduce(
      (safe, secret) => secret.length > 0 ? safe.replaceAll(secret, "[REDACTED]") : safe,
      value,
    );
  }
  if (Array.isArray(value)) return value.map((item) => redactErrorValue(item, secrets, depth + 1));
  if (typeof value === "object" && value !== null) {
    const safe: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (!SENSITIVE_ERROR_FIELD.test(key)) safe[key] = redactErrorValue(item, secrets, depth + 1);
    }
    return safe;
  }
  return value;
}

function withDelivery(request: DteRequest, deliver: DeliverOptions | undefined): DteRequest {
  return deliver === undefined ? request : ({ ...request, entrega: deliveryRequestFor(deliver) } as unknown as DteRequest);
}

const SIGN_KEY_PREFIX = "factask_";
const UNLOCK_KEY_PREFIX = "factauk_";

function normalizeCatalogQuery(value: string): string {
  return value.trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

function catalogSearchLimit(value: number | undefined): number {
  const limit = value ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new RangeError('catalog search limit must be an integer from 1 to 500');
  }
  return limit;
}

/**
 * Supabase Edge Functions run near the caller, but the Facta database lives in one region, so every
 * extra hop across the country costs seconds. Used only when `/v1/status` does not advertise a
 * `region`. UPDATE THESE if a database moves.
 */
const DEFAULT_REGIONS = { test: "us-west-2", live: "us-west-2" } as const;
const REGION_PATTERN = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;
const TEMPLATE_TAG = /^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,63}|custom:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}@[1-9][0-9]{0,8})$/;
const REGION_DISCOVERY_TIMEOUT_MS = 5_000;
const REGION_RETRY_MS = 60_000;

function envRegion(): string | false | undefined {
  try {
    const value = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.FACTA_API_REGION ??
      (globalThis as { Deno?: { env: { get(name: string): string | undefined } } }).Deno?.env.get("FACTA_API_REGION");
    const trimmed = value?.trim().toLowerCase();
    if (trimmed === undefined || trimmed === "") return undefined;
    return trimmed === "false" || trimmed === "off" ? false : trimmed;
  } catch { return undefined; }
}

export class Facta {
  readonly #apiKey: string;
  readonly #signKey: string | null;
  readonly #unlockKey: string | null;
  readonly #baseUrl: string;
  readonly #timeoutMs: number;
  readonly #debug: DebugOptions;
  readonly #maxRetries: number;
  readonly #fetch: typeof globalThis.fetch;
  readonly #config: FactaConfigV1;
  readonly #runtime: FactaRuntimeConfigV1;
  readonly #secrets: readonly string[];
  readonly #clock: ReferenceClock | null;
  readonly emergency: FactaEmergencyApi;
  readonly #desk: EmergencyDesk;
  #catalogModeCache: { mode: CatalogMode | null; at: number } | null = null;
  readonly #regionSetting: string | false | undefined;
  #region: { value: string | null; at: number; failed: boolean } | null = null;
  #regionInFlight: Promise<string | null> | null = null;
  #servedRegion: string | null = null;

  constructor(options: FactaOptions) {
    const config = options.config;
    if (config !== undefined) validateFactaConfig(config);
    if (
      options.baseUrl !== undefined || options.timeoutMs !== undefined ||
      options.maxRetries !== undefined
    ) {
      validateFactaConfig({
        version: 1,
        ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.maxRetries === undefined ? {} : { maxRetries: options.maxRetries }),
      });
    }
    this.#config = config ?? { version: 1 };
    if (options.runtime !== undefined && options.runtime.version !== 1) {
      throw new TypeError("Facta runtime config version must be 1.");
    }
    this.#runtime = options.runtime ?? { version: 1 };
    const desk = new EmergencyDesk(this.#runtime.emergencyStore, this.#runtime.onEmergency, {
      stamp: () => this.#stamp(),
      download: (code, kind, opts) => this.downloadDocument(code, kind, { ...(opts.raw ? { raw: true as const } : {}), ...(opts.signal ? { signal: opts.signal } : {}) }),
    });
    this.#desk = desk;
    this.emergency = {
      get configured() { return desk.configured; },
      replicate: (files, info) => replicateEmergency({
        destinations: async (id) => await this.#emergencyDestinations(id),
        reportCopy: (code, destination, pdfStored) => this.#postByosReport(code, destination, pdfStored),
      }, files, info, () => this.#stamp()),
    };
    if (typeof options.apiKey !== "string" || options.apiKey === "") {
      throw new FactaError("unauthorized", "API key is required.", 0);
    }
    if (options.signKey !== undefined && options.signKey.startsWith(UNLOCK_KEY_PREFIX)) {
      // Refused here rather than at the server, because by then it would
      // already have travelled. This is the one mistake in the whole SDK that
      // cannot be undone by fixing the code afterwards.
      throw new FactaError(
        "unauthorized",
        "This is your FACTA_UNLOCK_KEY (factauk_), which opens your local storage and is never sent. " +
          "Use FACTA_SIGN_KEY (factask_) for signing.",
        0,
      );
    }
    this.#apiKey = options.apiKey;
    this.#signKey = options.signKey ?? null;
    if (options.unlockKey !== undefined && !options.unlockKey.startsWith(UNLOCK_KEY_PREFIX)) {
      throw new FactaError('unauthorized', 'FACTA_UNLOCK_KEY must start with factauk_.', 0);
    }
    this.#unlockKey = options.unlockKey ?? null;
    this.#secrets = [this.#apiKey, this.#signKey ?? "", this.#unlockKey ?? ""];
    this.#baseUrl = (options.baseUrl ?? config?.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.#timeoutMs = options.timeoutMs ?? config?.timeoutMs ?? 60_000;
    const regionSetting = options.region ?? config?.region ?? envRegion();
    if (regionSetting !== undefined && regionSetting !== false && !REGION_PATTERN.test(regionSetting)) {
      throw new TypeError("region must be a Supabase region such as 'us-west-2', or false.");
    }
    this.#regionSetting = regionSetting;
    this.#debug = { ...(options.debug ?? {}) };
    this.#maxRetries = options.maxRetries ?? config?.maxRetries ?? 3;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    const clockOption = options.clock ?? true;
    if (clockOption !== false && clockOption !== true && typeof clockOption !== "string") {
      throw new TypeError("Facta clock option must be a boolean or a URL string.");
    }
    this.#clock = clockOption === false ? null : createReferenceClock({
      url: typeof clockOption === "string" ? clockOption : DEFAULT_CLOCK_URL,
      fetch: options.clockFetch ?? this.#fetch,
      wallNow: () => Date.now(),
      monoNow: () => performance.now(),
    });
  }

  /**
   * The client's reference clock, or `null` when disabled. Share it with other
   * adapters: `createS3ArtifactDestination({ ..., clock: facta.clock ?? false })`.
   */
  get clock(): ReferenceClock | null {
    return this.#clock;
  }

  /** Corrected time as an ISO string (device clock when the clock is off or unreachable). */
  #stamp(): string {
    return (this.#clock?.now() ?? new Date()).toISOString();
  }

  #nowMs(): number {
    return this.#clock?.now().getTime() ?? Date.now();
  }

  /**
   * True when `runtime.archive` is configured, so `issueAndArchive` needs no
   * per-call archive. Lets a wrapper (the signing window's handler) decide
   * between `issue` and `issueAndArchive` without reaching into runtime config.
   */
  get archiveConfigured(): boolean { return this.#runtime.archive !== undefined; }
  /** Whether `invalidateAndArchive` can run without passing an archive. */
  get invalidationArchiveConfigured(): boolean { return this.#runtime.invalidationArchive !== undefined; }

  /**
   * The environment the API key selects: `facta_test_` is "00", `facta_live_`
   * is "01", anything else null. Read-only and derived from the prefix; the key
   * itself is never exposed.
   */
  get environment(): "00" | "01" | null {
    if (this.#apiKey.startsWith("facta_test_")) return "00";
    if (this.#apiKey.startsWith("facta_live_")) return "01";
    return null;
  }

  /**
   * The functions region sent as `x-region`: the `region` option when set, otherwise what
   * `/v1/status` advertises (one lazy read per client, shared by concurrent callers), otherwise the
   * built-in default for this key's environment. `null` when disabled or when discovery failed;
   * this never throws.
   */
  async region(): Promise<string | null> {
    if (this.#regionSetting === false) return null;
    if (typeof this.#regionSetting === "string") return this.#regionSetting;
    const known = this.#region;
    if (known !== null && (!known.failed || Date.now() - known.at < REGION_RETRY_MS)) return known.value;
    this.#regionInFlight ??= this.#discoverRegion().finally(() => { this.#regionInFlight = null; });
    return await this.#regionInFlight;
  }

  /** The region that actually served the latest response (`x-sb-edge-region`), or null before any/when absent. */
  get servedRegion(): string | null { return this.#servedRegion; }

  async #discoverRegion(): Promise<string | null> {
    const fallback = DEFAULT_REGIONS[this.environment === "00" ? "test" : "live"];
    try {
      // One attempt, short deadline, and no `#request`: it would wait for this very promise.
      const status = await this.#attempt<Status>("GET", "/v1/status", {
        "X-Facta-Key": this.#apiKey,
        "x-region": fallback,
      }, undefined, false, undefined, false, Math.min(this.#timeoutMs, REGION_DISCOVERY_TIMEOUT_MS));
      this.#rememberCatalogMode(status);
      const advertised = (status as { region?: unknown }).region;
      const value = typeof advertised === "string" && REGION_PATTERN.test(advertised) ? advertised : fallback;
      this.#region = { value, at: Date.now(), failed: false };
      return value;
    } catch {
      // Never fail an operation over an optimisation: send no header for a while, then try again.
      this.#region = { value: null, at: Date.now(), failed: true };
      return null;
    }
  }

  /** Health, environment and the ceilings left on this key. */
  status(options: CallOptions = {}): Promise<Status> {
    return this.#request<Status>("GET", "/v1/status", undefined, options);
  }

  /** Actionable readiness checks; this reads status but never opens a vault or reserves a correlative. */
  async diagnose(options: DiagnoseOptions = {}): Promise<DiagnosticsReport> {
    let status: Status;
    try {
      status = await this.status();
    } catch (cause) {
      const code = cause instanceof FactaError ? cause.code : "network_error";
      return {
        overall: "blocked",
        canIssue: false,
        canQuery: false,
        canDownload: false,
        canIssueAndArchive: false,
        pendingArchiveOperations: null,
        revisions: null,
        catalogMode: this.#catalogModeCache?.mode ?? null,
        servedRegion: this.#servedRegion,
        checks: [{
          id: "api",
          state: "blocked",
          message: "No se pudo consultar el estado de la API (" + code + ").",
        }],
      };
    }
    const expectedEnvironment = options.expectedEnvironment ?? this.#config.expectedEnvironment;
    const requiredScopes = options.requiredScopes ?? this.#config.requiredScopes;
    let storageCapability: ManagedStorageStatus | null = null;
    let storageFailure: unknown;
    try { storageCapability = await this.getStorageStatus(); } catch (cause) { storageFailure = cause; }
    const report = await diagnoseStatus(status, {
      ...options,
      ...((options.archive ?? this.#runtime.archive) === undefined ? {} : { archive: options.archive ?? this.#runtime.archive }),
      ...(expectedEnvironment === undefined ? {} : { expectedEnvironment }),
      ...(requiredScopes === undefined ? {} : { requiredScopes }),
    }, storageCapability?.managed.ready === true);
    let storageReady: boolean | null = null;
    try {
      if (!storageCapability) throw storageFailure;
      const storage = storageCapability;
      storageReady = storage.managed.ready || storage.byos.ready;
      report.checks.push({
        id: "managed-storage",
        state: storageReady ? "ok" : "blocked",
        message: storageReady
          ? storage.managed.ready ? "Facta-managed storage is ready." : "A verified BYOS destination is ready."
          : "Neither Facta-managed storage nor a verified BYOS destination is ready.",
      });
      if (!storageReady) {
        report.canIssue = false;
        report.canIssueAndArchive = false;
        report.overall = "blocked";
      }
    } catch (cause) {
      const capabilityMissing = cause instanceof FactaError && (
        cause.code === "storage_unsupported" || cause.code === "not_found" || cause.code === "forbidden_scope"
      );
      report.checks.push({
        id: "managed-storage",
        state: "unknown",
        message: capabilityMissing
          ? "This API key or server does not expose managed-storage readiness; the server still controls whether issuance can proceed."
          : "Could not confirm managed-storage readiness.",
      });
      if (!capabilityMissing) {
        report.canIssue = false; report.canIssueAndArchive = false; report.overall = "blocked";
        report.checks[report.checks.length - 1].state = "blocked";
      } else if (report.overall === "ready") report.overall = "attention";
    }
    // Informational only: the store is optional, so this never changes `overall`.
    report.checks.push({
      id: "emergency-store",
      state: "ok",
      message: this.#runtime.emergencyStore === undefined ? EMERGENCY_STORE_INFO : "runtime.emergencyStore is configured.",
    });
    report.storageReady = storageReady;
    report.region = this.#regionSetting === false ? null : (typeof this.#regionSetting === "string" ? this.#regionSetting : this.#region?.value ?? null);
    report.servedRegion = this.#servedRegion;
    report.catalogMode = this.#rememberCatalogMode(status);
    return report;
  }

  #environment(): "00" | "01" { return this.#apiKey.startsWith("facta_test_") ? "00" : "01"; }

  /** Check managed-storage coverage, capacity, environment and BYOS readiness. */
  async getStorageStatus(options: CallOptions = {}): Promise<ManagedStorageStatus> {
    let value: unknown;
    try {
      value = await this.#request<unknown>("GET", "/v1/storage/status", undefined, options);
    } catch (cause) {
      if (cause instanceof FactaError && (cause.status === 404 || cause.status === 501)) {
        throw new FactaError("storage_unsupported", "This API server does not expose managed-storage status.", cause.status);
      }
      throw cause;
    }
    if (!isManagedStorageStatus(value)) {
      throw new FactaError("storage_contract_invalid", "API returned an invalid storage capability response.", 502);
    }
    return value;
  }

  /** List stored, pending, or failed managed JSON/PDF copies for this key's issuer and environment. */
  async getDocumentCopies(options: { generationCode?: string; signal?: AbortSignal } = {}): Promise<ManagedDocumentCopy[]> {
    const query = options.generationCode ? `?generationCode=${encodeURIComponent(options.generationCode)}` : "";
    let value: unknown;
    try {
      value = await this.#request<unknown>("GET", `/v1/storage/copies${query}`, undefined, options);
    } catch (cause) {
      if (cause instanceof FactaError && (cause.status === 404 || cause.status === 501)) {
        throw new FactaError("storage_unsupported", "This API server does not expose managed document-copy status.", cause.status);
      }
      throw cause;
    }
    if (!isManagedDocumentCopies(value) || value.copies.some((copy) => copy.environment !== this.#environment() ||
      options.generationCode !== undefined && copy.generationCode.toUpperCase() !== options.generationCode.toUpperCase())) {
      throw new FactaError("storage_contract_invalid", "API returned an invalid managed document-copy response.", 502);
    }
    return value.copies;
  }

  /** Repair only managed copies for an already sealed DTE; this method never submits a DTE. */
  async retryDocumentStorage(generationCode: string, options: CallOptions = {}): Promise<ManagedStorageReceipt> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(generationCode)) {
      throw new TypeError("generationCode must be a UUID.");
    }
    let value: unknown;
    try {
      value = await this.#request<unknown>("POST", `/v1/storage/copies/${encodeURIComponent(generationCode)}/repair`, undefined, options);
    } catch (cause) {
      if (cause instanceof FactaError && (cause.status === 404 || cause.status === 501)) {
        throw new FactaError("storage_unsupported", "This API server does not expose managed document-copy repair.", cause.status);
      }
      throw cause;
    }
    const receipt = isRecord(value) ? value.storage : undefined;
    if (!isManagedStorageReceipt(receipt) || receipt.environment !== this.#environment() || receipt.operationId.toLowerCase() !== generationCode.toLowerCase()) {
      throw new FactaError("storage_contract_invalid", "API returned an invalid managed-storage repair receipt.", 502);
    }
    return receipt;
  }

  /**
   * The sealed documents that still depend on Facta's temporary encrypted copy, the ones deleted
   * first at the top. Each row carries `borradoEl`, the date its copy is deleted if nobody confirms
   * it. No document content, paths or receiver data. `download` scope.
   *
   * Poll it daily, or let `storeAndConfirmUnconfirmed` drain it. The company owner is mailed the
   * same table from day one (production only).
   *
   * @throws FactaError `storage_unsupported` on a server that predates the route.
   */
  async listUnconfirmedDocuments(options: ListUnconfirmedOptions = {}): Promise<UnconfirmedPage> {
    if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 100)) {
      throw new TypeError("limit must be an integer from 1 through 100.");
    }
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor !== undefined && options.cursor !== "") query.set("cursor", options.cursor);
    const text = query.toString();
    let value: unknown;
    try {
      value = await this.#request<unknown>("GET", `/v1/storage/unconfirmed${text ? `?${text}` : ""}`, undefined, options.signal ? { signal: options.signal } : {});
    } catch (cause) {
      if (cause instanceof FactaError && (cause.status === 404 || cause.status === 501)) {
        throw new FactaError("storage_unsupported", "This API server does not list unconfirmed documents.", cause.status);
      }
      throw cause;
    }
    if (!isUnconfirmedPage(value)) {
      throw new FactaError("storage_contract_invalid", "API returned an invalid unconfirmed-documents response.", 502);
    }
    return value;
  }

  /**
   * Tell Facta you stored the JSON of a sealed document, so its temporary encrypted copy is deleted
   * 2 days later instead of at 30 days. `issue` scope. Safe to repeat: a second call answers
   * `yaConfirmado: true` and keeps the first source.
   *
   * Give `sha256` (of the JSON bytes you stored, as `downloadDocument(code, "json")` returned them)
   * or `bytes` and the SDK hashes them. A document issued by the API is checked against the file
   * Facta can rebuild (`verificado: true`; a wrong hash is `FactaError` `storage_hash_mismatch` and
   * nothing is recorded). A document issued from the app cannot be checked: it is accepted as
   * `informado: true`.
   *
   * `emergencyStore` alone does not confirm: call this after your store (or after
   * `facta.emergency.replicate` left nothing in a synced destination).
   *
   * For several documents use {@link Facta.confirmStorage}: one call per 100 documents. This method stays
   * supported and is not deprecated.
   *
   * @throws FactaError `storage_unsupported` on a server that does not advertise
   * `capabilities.storageConfirmation`; `not_found`; `storage_hash_mismatch`.
   */
  async confirmDocumentStorage(generationCode: string, input: StorageConfirmationInput, options: CallOptions = {}): Promise<StorageConfirmation> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(generationCode)) {
      throw new TypeError("generationCode must be a UUID.");
    }
    const body = await confirmationBody(input);
    const version = (await this.#capabilities())["storageConfirmation"];
    if (typeof version !== "number" || version < 1) {
      throw new FactaError("storage_unsupported", "This API server does not advertise capabilities.storageConfirmation.", 501);
    }
    const value = await this.#request<unknown>("POST", `/v1/dte/${encodeURIComponent(generationCode)}/storage-confirmation`, body, options);
    if (!isStorageConfirmation(value)) {
      throw new FactaError("storage_contract_invalid", "API returned an invalid storage-confirmation response.", 502);
    }
    return value;
  }

  /**
   * Drain the unconfirmed list: for each document, download the JSON (and the PDF), hand them to
   * YOUR `store`, and confirm with the SHA-256 of the exact bytes you were given. Bounded
   * (`limit`, default 200), safe to run daily, and it never throws for a per-document problem:
   * read the report. A failed document is skipped (it stays on the list and in the owner's mail);
   * the run stops early after `maxFailures`, on your signal, or on an error that affects every
   * document (a revoked key, a server without the capability).
   *
   * Your `store` must resolve only when the files are durably stored.
   */
  async storeAndConfirmUnconfirmed(options: StoreAndConfirmOptions): Promise<StoreAndConfirmReport> {
    if (typeof options?.store !== "function") throw new TypeError("storeAndConfirmUnconfirmed requires a store function.");
    const limit = options.limit ?? 200;
    const pageSize = options.pageSize ?? 50;
    const maxFailures = options.maxFailures ?? 5;
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new TypeError("limit must be an integer from 1 through 1000.");
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) throw new TypeError("pageSize must be an integer from 1 through 100.");
    if (!Number.isInteger(maxFailures) || maxFailures < 1) throw new TypeError("maxFailures must be a positive integer.");
    const where = options.where?.trim() || "store";
    const signal = options.signal;
    const call = signal ? { signal } : {};
    const results: StoreAndConfirmDocumentResult[] = [];
    const left = new Map<string, string>(); // code -> borradoEl of documents NOT confirmed
    let confirmed = 0;
    let failed = 0;
    let listed = 0;
    let total: number | null = null;
    let cursor: string | undefined;
    let stopped: StoreAndConfirmReport["stopped"] = "complete";
    let error: StoreAndConfirmReport["error"];
    const FATAL = new Set<string>(["storage_unsupported", "unauthorized", "invalid_api_key", "key_revoked", "key_expired", "key_inactive", "forbidden_scope", "ip_not_allowed", "environment_not_allowed", "storage_contract_invalid"]);
    const describe = (cause: unknown) => cause instanceof FactaError
      ? { code: cause.code as string, message: cause.message }
      : { code: "store_failed", message: cause instanceof Error ? cause.message : String(cause) };

    run: while (true) {
      if (signal?.aborted) { stopped = "aborted"; break; }
      let page: UnconfirmedPage;
      try {
        page = await this.listUnconfirmedDocuments({ limit: Math.min(pageSize, limit - listed), ...(cursor === undefined ? {} : { cursor }), ...call });
      } catch (cause) {
        if (signal?.aborted) { stopped = "aborted"; break; }
        stopped = "list_failed";
        error = describe(cause);
        break;
      }
      total = page.total;
      for (const doc of page.documentos) {
        if (signal?.aborted) { stopped = "aborted"; break run; }
        listed++;
        const row = await this.#storeOne(doc, options, where, call, FATAL, describe);
        results.push(row.result);
        if (row.result.state === "confirmed") confirmed++;
        else {
          failed++;
          left.set(doc.codigoGeneracion, doc.borradoEl);
        }
        if (row.fatal) { stopped = "fatal"; error = { code: row.result.code ?? "unknown", message: row.result.message ?? "" }; break run; }
        if (failed >= maxFailures) { stopped = "too_many_failures"; break run; }
        if (listed >= limit) { stopped = page.siguiente === null && doc === page.documentos[page.documentos.length - 1] ? "complete" : "limit"; break run; }
      }
      if (page.siguiente === null) break;
      cursor = page.siguiente;
    }
    if (signal?.aborted && stopped === "complete") stopped = "aborted";
    const waiting = [...left.values()].sort();
    return {
      listed,
      confirmed,
      failed,
      results,
      remaining: total === null ? null : Math.max(0, total - confirmed),
      firstDeletionAt: waiting[0] ?? null,
      stopped,
      ...(error === undefined ? {} : { error }),
    };
  }

  async #storeOne(
    doc: UnconfirmedDocument,
    options: StoreAndConfirmOptions,
    defaultWhere: string,
    call: { signal?: AbortSignal },
    fatalCodes: ReadonlySet<string>,
    describe: (cause: unknown) => { code: string; message: string },
  ): Promise<{ result: StoreAndConfirmDocumentResult; fatal: boolean }> {
    const code = doc.codigoGeneracion;
    const fail = (step: "download" | "store" | "confirm", cause: unknown) => {
      const info = describe(cause);
      return { result: { codigoGeneracion: code, state: "failed" as const, step, ...info }, fatal: step !== "store" && fatalCodes.has(info.code) };
    };
    let json: Uint8Array;
    try {
      json = (await this.downloadDocument(code, "json", call)).bytes;
    } catch (cause) {
      return fail("download", cause);
    }
    let pdf: Uint8Array | null = null;
    if (options.includePdf !== false) {
      try { pdf = (await this.downloadDocument(code, "pdf", call)).bytes; } catch { pdf = null; }
    }
    const sha256 = await sha256OfBytes(json);
    let place: string | void;
    try {
      place = await options.store({ codigoGeneracion: code, json, pdf, sha256 }, doc);
    } catch (cause) {
      return fail("store", cause);
    }
    const stored = typeof place === "string" && place.trim() !== "" ? place.trim().slice(0, 200) : defaultWhere;
    try {
      const answer = await this.confirmDocumentStorage(code, { where: stored, sha256 }, call);
      return {
        fatal: false,
        result: {
          codigoGeneracion: code,
          state: "confirmed",
          by: answer.por,
          alreadyConfirmed: answer.yaConfirmado,
          verificado: answer.verificado,
          informado: answer.informado,
          where: stored,
          ...(pdf === null && options.includePdf !== false ? { pdfMissing: true } : {}),
          borradoEl: answer.borradoEl,
        },
      };
    } catch (cause) {
      return fail("confirm", cause);
    }
  }

  /** Download and open the destination snapshot in this process only. */
  async syncDestinations(): Promise<DestinationSnapshot> {
    if (this.#unlockKey === null) {
      throw new FactaError('unauthorized', 'Configure FACTA_UNLOCK_KEY to open the destination vault locally.', 0);
    }
    const bundle = await this.#request<Record<string, unknown>>('GET', '/v1/vault/destinations');
    const status = bundle['syncStatus'];
    if (status !== 'ready' && status !== 'legacy') {
      throw new FactaError('no_storage_destination', 'Destination vault must be synced from the Facta app.', 422, {
        syncStatus: status,
        desiredRevision: bundle['desiredRevision'],
        publishedRevision: bundle['publishedRevision'],
      });
    }
    const vault = bundle['vault'] as Record<string, unknown> | null;
    const wrapped = vault?.['wrapPass'] as { iv?: string; ciphertext?: string } | undefined;
    const secret = vault?.['secret'] as Record<string, unknown> | null | undefined;
    const vaultId = vault?.['id'];
    const salt = vault?.['passSalt'];
    const companyId = bundle['companyId'];
    if (typeof vaultId !== 'string' || typeof salt !== 'string' || typeof companyId !== 'string' || !wrapped?.iv || !wrapped.ciphertext || !secret) {
      throw new FactaError('service_unavailable', 'Response does not contain a complete destination vault.', 503);
    }
    if (secret['formatVersion'] === 2 && bundle['syncStatus'] === 'ready') {
      const envelope = {
        id: secret['id'],
        kind: 'storage_destinations',
        iv: secret['iv'],
        ciphertext: secret['ciphertext'],
        formatVersion: secret['formatVersion'],
        revision: secret['revision'],
      };
      if (await digestEnvelope(envelope) !== bundle['envelopeDigest']) {
        throw new FactaError('service_unavailable', 'Destination vault digest does not match; snapshot was not opened.', 503);
      }
    }
    const fromBase64 = (value: string) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
    const dekBytes = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(wrapped.iv), additionalData: new TextEncoder().encode(`api-vault:${vaultId}:pass`) },
      await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: fromBase64(salt), info: new TextEncoder().encode('facta-api-vault-destinations') },
        await crypto.subtle.importKey('raw', new TextEncoder().encode(this.#unlockKey), 'HKDF', false, ['deriveKey']),
        { name: 'AES-GCM', length: 256 }, false, ['decrypt']),
      fromBase64(wrapped.ciphertext),
    );
    try {
      const dek = await crypto.subtle.importKey('raw', dekBytes, 'AES-GCM', false, ['decrypt']);
      const rowId = secret['id'];
      const version = secret['formatVersion'];
      const revision = secret['revision'];
      const aad = version === 2
        ? `api-secret:v2:${companyId}:${this.#keyId()}:destinations:storage_destinations:${String(rowId)}:${String(revision)}`
        : String(rowId);
      const plaintext = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: fromBase64(String(secret['iv'])), additionalData: new TextEncoder().encode(aad) },
        dek,
        fromBase64(String(secret['ciphertext'])),
      );
      const snapshot = JSON.parse(new TextDecoder().decode(plaintext)) as DestinationSnapshot;
      if (snapshot === null || snapshot.version !== 1 || !Array.isArray(snapshot.destinos)) {
        throw new FactaError('service_unavailable', 'Destination snapshot has an unrecognized format.', 503);
      }
      return snapshot;
    } finally {
      new Uint8Array(dekBytes).fill(0);
    }
  }

  /**
   * List customers through the API. The server reads the catalogue (also when the company keeps it
   * encrypted at rest), so no `unlockKey` is needed. Deactivated customers are left out unless
   * `includeInactive` is set.
   */
  async listCustomers(options: CatalogReadOptions = {}): Promise<CatalogCustomer[]> {
    return (await this.#listAll<CatalogCustomer>('/v1/customers', ['clientes'], options, options.includeInactive === true ? { incluirInactivos: 'true' } : {})).filter((row) => options.includeInactive === true || row.active !== false);
  }

  /** Find one authorized customer by its stable Facta ID. */
  async getCustomer(customerId: string, options: CatalogReadOptions = {}): Promise<CatalogCustomer | null> {
    const row = await this.#getOne<CatalogCustomer>(`/v1/customers/${encodeURIComponent(customerId)}`, ['cliente'], options);
    return row === null || (row.active === false && options.includeInactive !== true) ? null : row;
  }

  /** Search customer name, document number, NRC, and email. */
  async searchCustomers(query: string, options: CatalogSearchOptions = {}): Promise<CatalogCustomer[]> {
    const needle = normalizeCatalogQuery(query);
    if (!needle) return [];
    const limit = catalogSearchLimit(options.limit);
    return (await this.#searchServer<CatalogCustomer>('/v1/customers', ['clientes'], query, limit, options))
      .filter((row) => options.includeInactive === true || row.active !== false)
      .slice(0, limit);
  }

  /** List active products (all of them with `includeInactive`). Same modes as `listCustomers`. */
  async listProducts(options: CatalogReadOptions = {}): Promise<CatalogProduct[]> {
    return (await this.#listAll<CatalogProduct>('/v1/products', ['productos'], options, options.includeInactive === true ? { incluirInactivos: 'true' } : {}))
      .filter((product) => options.includeInactive === true || product.active !== false);
  }

  /** Find one authorized product by its stable Facta ID. Inactive products are `null` unless `includeInactive`. */
  async getProduct(productId: string, options: CatalogReadOptions = {}): Promise<CatalogProduct | null> {
    const row = await this.#getOne<CatalogProduct>(`/v1/products/${encodeURIComponent(productId)}`, ['producto'], options);
    return row === null || (row.active === false && options.includeInactive !== true) ? null : row;
  }

  /** Search active product descriptions, codes, and barcodes. */
  async searchProducts(query: string, options: CatalogSearchOptions = {}): Promise<CatalogProduct[]> {
    const needle = normalizeCatalogQuery(query);
    if (!needle) return [];
    const limit = catalogSearchLimit(options.limit);
    return (await this.#searchServer<CatalogProduct>('/v1/products', ['productos'], query, limit, options))
      .filter((product) => options.includeInactive === true || product.active !== false)
      .slice(0, limit);
  }

  // --- Catalog writes (plain-text catalog, scope `catalog:write`) ---------------------------------
  // The company must have switched its catalog to plain text and enabled «Permitir administrar
  // clientes y productos desde el API»; otherwise the server answers `catalog_encrypted` (409) or
  // `catalog_write_disabled` (403). There is no hard delete: removing a record would break the
  // documents that reference it, so the API only deactivates.

  /** Create a customer. Pass `idempotencyKey` to make a retried create safe. */
  async createCustomer(input: CustomerInput, options: CatalogWriteOptions = {}): Promise<CatalogCustomer> {
    const body = prepareCustomer(input, 'create');
    return await this.#catalogWrite<CatalogCustomer>('POST', '/v1/customers', ['cliente'], body, options);
  }

  /** Change fields of a customer; only the fields you pass change. */
  async updateCustomer(customerId: string, changes: CustomerInput, options: CatalogWriteOptions = {}): Promise<CatalogCustomer> {
    const id = requireId(customerId, 'customer');
    return await this.#catalogWrite<CatalogCustomer>('PATCH', `/v1/customers/${encodeURIComponent(id)}`, ['cliente'], prepareCustomer(changes, 'update'), options, id);
  }

  /** Deactivate a customer (`DELETE`). It keeps existing documents intact and stops being listed. */
  async deactivateCustomer(customerId: string, options: CatalogWriteOptions = {}): Promise<CatalogCustomer> {
    const id = requireId(customerId, 'customer');
    return await this.#catalogWrite<CatalogCustomer>('DELETE', `/v1/customers/${encodeURIComponent(id)}`, ['cliente'], undefined, options, id);
  }

  /** Create a product. `item_type` is required and never defaulted. */
  async createProduct(input: ProductInput, options: CatalogWriteOptions = {}): Promise<CatalogProduct> {
    const body = prepareProduct(input, 'create');
    return await this.#catalogWrite<CatalogProduct>('POST', '/v1/products', ['producto'], body, options);
  }

  /** Change fields of a product; only the fields you pass change. */
  async updateProduct(productId: string, changes: ProductInput, options: CatalogWriteOptions = {}): Promise<CatalogProduct> {
    const id = requireId(productId, 'product');
    return await this.#catalogWrite<CatalogProduct>('PATCH', `/v1/products/${encodeURIComponent(id)}`, ['producto'], prepareProduct(changes, 'update'), options, id);
  }

  /** Deactivate a product (`DELETE`). Existing documents keep it; it can no longer be issued. */
  async deactivateProduct(productId: string, options: CatalogWriteOptions = {}): Promise<CatalogProduct> {
    const id = requireId(productId, 'product');
    return await this.#catalogWrite<CatalogProduct>('DELETE', `/v1/products/${encodeURIComponent(id)}`, ['producto'], undefined, options, id);
  }

  async #catalogWrite<T extends { id: string }>(
    method: 'POST' | 'PATCH' | 'DELETE',
    path: string,
    keys: readonly string[],
    body: Record<string, unknown> | undefined,
    options: CatalogWriteOptions,
    id?: string,
  ): Promise<T> {
    let revision: number | null = null;
    const payload = await this.#request<unknown>(method, path, body, {
      ...(options.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(method === 'PATCH' && options.ifMatch !== undefined ? { headers: { 'If-Match': ifMatchHeader(options.ifMatch) } } : {}),
      onHeaders: (headers) => { revision = catalogRevisionOf(headers); },
    });
    const record = recordOf<T>(payload, keys);
    if (record !== null) return withRevision(normalizeRecord(path, record), revision);
    if (method === 'DELETE' && id !== undefined) return normalizeRecord(path, { id, activo: false } as unknown as T);
    throw new FactaError('internal_error', 'La respuesta del catálogo no trae el registro.', 502);
  }

  #rememberCatalogMode(status: Status): CatalogMode | null {
    // A company with an unencrypted catalog is advertised as `readable` (older SDKs resolve ids
    // through it); `catalogoSinCifrar` is what tells this SDK the catalog is also writable.
    const advertised = status.llave?.catalogoSinCifrar === true ? 'plain' : status.llave?.catalogMode;
    const mode = advertised === 'plain' || advertised === 'readable' || advertised === 'encrypted' ? advertised : null;
    this.#catalogModeCache = { mode, at: Date.now() };
    return mode;
  }

  async #listPage<T extends { id: string }>(path: string, keys: readonly string[], query: Record<string, string>, options: { signal?: AbortSignal }): Promise<T[]> {
    const search = new URLSearchParams(query).toString();
    const payload = await this.#request<unknown>('GET', search === '' ? path : `${path}?${search}`, undefined, options.signal ? { signal: options.signal } : {});
    return rowsOf<T>(payload, keys).map((row) => normalizeRecord(path, row));
  }

  /**
   * Server-side catalog search. The API pages at most 200 rows (`limite` 1–200, 400 otherwise),
   * while the local snapshot search never had a ceiling; a larger `limit` follows the cursor
   * instead of failing, so both modes answer the same call.
   */
  async #searchServer<T extends { id: string }>(path: string, keys: readonly string[], query: string, limit: number, options: CatalogSearchOptions): Promise<T[]> {
    const extra: Record<string, string> = { buscar: query.trim(), ...(options.includeInactive === true ? { incluirInactivos: 'true' } : {}) };
    if (limit <= SERVER_CATALOG_PAGE) {
      return await this.#listPage<T>(path, keys, { ...extra, limite: String(limit) }, options);
    }
    return await this.#listAll<T>(path, keys, options, extra);
  }

  async #listAll<T extends { id: string }>(path: string, keys: readonly string[], options: { signal?: AbortSignal }, extra: Record<string, string> = {}): Promise<T[]> {
    const rows: T[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 1000; page++) {
      const query = new URLSearchParams({ limite: '200', ...extra, ...(cursor === null ? {} : { cursor }) }).toString();
      const payload = await this.#request<unknown>('GET', `${path}?${query}`, undefined, options.signal ? { signal: options.signal } : {});
      rows.push(...rowsOf<T>(payload, keys).map((row) => normalizeRecord(path, row)));
      cursor = nextCursor(payload);
      if (cursor === null) return rows;
    }
    throw new FactaError('internal_error', 'El catálogo devolvió demasiadas páginas.', 502);
  }

  async #getOne<T extends { id: string }>(path: string, keys: readonly string[], options: { signal?: AbortSignal }): Promise<T | null> {
    try {
      let revision: number | null = null;
      const payload = await this.#request<unknown>('GET', path, undefined, {
        ...(options.signal ? { signal: options.signal } : {}),
        onHeaders: (headers) => { revision = catalogRevisionOf(headers); },
      });
      const record = recordOf<T>(payload, keys);
      return record === null ? null : withRevision(normalizeRecord(path, record), revision);
    } catch (cause) {
      if (cause instanceof FactaError && cause.status === 404 && cause.code === 'not_found') return null;
      throw cause;
    }
  }

  #keyId(): string { return this.#apiKey.slice(0, this.#apiKey.indexOf('.')); }

  async #archiveIdentity(signal?: AbortSignal): Promise<ArchiveOperationIdentity> {
    throwIfAborted(signal);
    const status = await this.status(signal ? { signal } : {});
    throwIfAborted(signal);
    const environment = status.emisor?.ambiente ?? status.ambiente;
    if (status.llave.keyId !== this.#keyId() || !status.emisor?.nit || (environment !== "00" && environment !== "01")) {
      throw new FactaError("archive_integrity_error", "Could not confirm the key’s fiscal identity; the archived operation was not started.", 0);
    }
    const endpointUrl = new URL(this.#baseUrl);
    endpointUrl.hostname = endpointUrl.hostname.toLowerCase();
    const identity: ArchiveOperationIdentity = {
      version: 1,
      endpoint: endpointUrl.toString().replace(/\/$/, ""),
      keyId: status.llave.keyId,
      issuerNit: status.emisor.nit,
      environment,
    };
    if (this.#config.expectedEnvironment && identity.environment !== this.#config.expectedEnvironment) {
      throw new FactaError("archive_integrity_error", "The key does not match the expected environment; the archived operation was not started.", 0);
    }
    return identity;
  }

  #assertArchiveIdentity(saved: ArchiveOperationIdentity | undefined, current: ArchiveOperationIdentity, operationId: string): void {
    if (!saved || JSON.stringify(saved) !== JSON.stringify(current)) {
      throw new FactaError("archive_integrity_error", "Operation " + operationId + " belongs to a different API identity (endpoint, key, issuer, or environment). It was not retried; use the original client and credentials or reconcile manually.", 0, { operationId });
    }
  }

  /** Emit in one call: correlative, signature, transmission and index. */
  async issue(request: DteRequest, options: IssueOptions = {}): Promise<IssueResult> {
    validateFseWithholdingRequest(request);
    throwIfAborted(options.signal);
    assertNonTaxedLines(request);
    assertObservations(request);
    await this.#assertFseWithholdingSupported(request, options.signal);
    const { deliver, ...call } = options;
    // `customerId` / `productId` travel as given: the server resolves them, so the body is the
    // request and the server's idempotency claim hashes the body (no fingerprint header, AP-07).
    const resolved = withDelivery(request, deliver);
    throwIfAborted(options.signal);
    let warningHeader: string | null = null;
    const result = await this.#guard(await this.#request<IssueResult>("POST", "/v1/dte", resolved, {
      ...call, onHeaders: (headers) => { warningHeader = headers.get("facta-warning"); },
    }), []);
    return withWarnings(result, warningHeader);
  }

  /**
   * Run the emergency safeguard when the server warned (or the caller found) that the
   * document has no durable copy. It runs after the fiscal result exists and never
   * throws: the sealed result always comes back, with `emergency` and `sdkWarnings`.
   */
  async #guard<T extends IssueResult>(result: T, extra: EmergencyTrigger[], signal?: AbortSignal): Promise<T> {
    const warnings = emergencyWarningCodes(result);
    const trigger: EmergencyTrigger | undefined = warnings.length ? "server_warning" : extra[0];
    if (trigger === undefined) return result;
    let report: EmergencyReport;
    try {
      report = await this.#desk.protect(result as never, trigger, { warnings, ...(signal ? { signal } : {}) });
    } catch {
      return result;
    }
    // Not configured is not a failure: the store is optional (the server e-mails the owner a backup).
    if (report.reason === "not_configured") return { ...result, emergency: report };
    const sdkWarnings = [...(result.sdkWarnings ?? []), { code: report.saved ? "emergency_saved" as const : "emergency_failed" as const, detail: report.detail }];
    return { ...result, emergency: report, sdkWarnings };
  }

  async #emergencyDestinations(identity: { numeroControl: string; fecEmi: string | null }): Promise<RemoteArtifactDestination[]> {
    const out: RemoteArtifactDestination[] = [...(this.#runtime.remoteDestinations ?? [])];
    if (out.length > 0 || this.#runtime.replicate === false || this.#unlockKey === null || identity.fecEmi === null) return out;
    const snapshot = await this.syncDestinations();
    return buildSyncedDestinations(snapshot, {
      environment: this.#environment(),
      identity: { numeroControl: identity.numeroControl, fecEmi: identity.fecEmi },
      fetch: this.#fetch,
    }).destinations;
  }

  async #postByosReport(code: string, destination: RemoteArtifactDestination, pdfStored: boolean): Promise<boolean> {
    const canonical = destination.canonicalCopy;
    if (!canonical || !await this.#serverAcceptsByosReports()) return false;
    const response = await this.#request<unknown>("POST", `/v1/storage/copies/${encodeURIComponent(code)}/byos`, {
      secretId: canonical.secretId,
      jsonPath: canonical.jsonPath,
      pdfPath: pdfStored ? canonical.pdfPath : null,
      verified: true,
      pdfRegenerated: false,
    });
    const copy = isRecord(response) && isRecord(response.copy) ? response.copy : undefined;
    return copy?.recorded === true;
  }

  /**
   * Check the archive before reserving a control number, then retain exact
   * JSON/PDF/JWS bytes and a regenerated ticket PDF. A fiscal success is returned
   * even if archival later fails; callers must inspect `archive.state`.
   */
  async issueAndArchive(request: DteRequest, options: FactaArchiveEmissionOptions): Promise<ArchiveEmissionResult> {
    validateFseWithholdingRequest(request);
    await this.#assertFseWithholdingSupported(request, options.signal);
    const archive = options.archive ?? this.#runtime.archive;
    if (!archive) throw new TypeError("issueAndArchive requires archive or runtime.archive.");
    const { operationId, idempotencyKey, signal } = options;
    throwIfAborted(signal);
    assertNonTaxedLines(request);
    assertObservations(request);
    const remote: RemoteOptions = {
      destinations: options.remoteDestinations ?? this.#runtime.remoteDestinations,
      replicate: options.replicate ?? this.#runtime.replicate,
      confirmArchive: options.confirmArchive ?? this.#runtime.confirmArchive,
    };
    if (options.includeTicket === false && options.ticketPaperWidthMm !== undefined) {
      throw new TypeError("ticketPaperWidthMm cannot be supplied when includeTicket is false.");
    }
    const ticketPaperWidthMm = options.includeTicket === false
      ? undefined : options.ticketPaperWidthMm ?? this.#config.ticketPaperWidthMm ?? 80;
    if (!operationId.trim() || !idempotencyKey.trim()) {
      throw new TypeError("operationId and idempotencyKey are required for issueAndArchive.");
    }
    if (ticketPaperWidthMm !== undefined && (!Number.isInteger(ticketPaperWidthMm) || ticketPaperWidthMm < 40 || ticketPaperWidthMm > 120)) {
      throw new TypeError("ticketPaperWidthMm must be an integer from 40 through 120 millimeters.");
    }
    await archive.assertReady();
    throwIfAborted(signal);
    await this.#clock?.ensure();
    const identity = await this.#archiveIdentity(signal);
    const resolved = withDelivery(request, options.deliver);
    throwIfAborted(signal);
    const requestBytes = new TextEncoder().encode(JSON.stringify(resolved));
    const requestSha256 = await sha256Hex(requestBytes);
    const created = await archive.begin({
      id: operationId,
      identity,
      idempotencyKey,
      requestSha256,
      idempotencyHash: "body",
      request: resolved,
      createdAt: this.#stamp(),
      state: "started",
      ...(ticketPaperWidthMm === undefined ? {} : { ticketPaperWidthMm }),
    });
    if (!created) {
      return await this.recoverOperation(operationId, {
        request: withDelivery(request, options.deliver),
        archive,
        ...(signal ? { signal } : {}),
        ...(remote.destinations ? { remoteDestinations: remote.destinations } : {}),
        ...(remote.replicate === undefined ? {} : { replicate: remote.replicate }),
        ...(remote.confirmArchive === undefined ? {} : { confirmArchive: remote.confirmArchive }),
      });
    }

    const emission = await this.#request<IssueResult>("POST", "/v1/dte", resolved, { idempotencyKey, ...(signal ? { signal } : {}) });
    return await this.#archiveEmission({ id: operationId, idempotencyKey, requestSha256, createdAt: this.#stamp(), state: "started", ...(ticketPaperWidthMm === undefined ? {} : { ticketPaperWidthMm }) }, emission, archive, signal, remote);
  }

  /**
   * Resume an interrupted issuance from its encrypted journal.
   *
   * @param operationId Stable local operation ID passed to `issueAndArchive`.
   * @param options Optional archive/runtime overrides, cancellation signal,
   * remote destinations, and a request for legacy journals that predate saved
   * request snapshots. New journals do not require `request`.
   * @returns Fiscal result when recovered plus local artifact and remote-copy
   * outcomes; archival failure remains visible as `archive.state`.
   * @throws FactaError for identity/integrity or API failures, `TypeError` when
   * no archive is configured, and `Error` when recovery cannot be proven safe.
   */
  async recoverOperation(
    operationId: string,
    options: {
      request?: DteRequest;
      archive?: InvoiceArchive;
      signal?: AbortSignal;
      remoteDestinations?: readonly RemoteArtifactDestination[];
      /** `false` opts out of the default replication to the synced destinations. */
      replicate?: boolean;
      /** Per call override of `runtime.confirmArchive`. */
      confirmArchive?: boolean;
    } = {},
  ): Promise<ArchiveEmissionResult> {
    const request = options.request;
    if (request !== undefined) validateFseWithholdingRequest(request);
    const archive = options.archive ?? this.#runtime.archive;
    const signal = options.signal;
    const remote: RemoteOptions = {
      destinations: options.remoteDestinations ?? this.#runtime.remoteDestinations,
      replicate: options.replicate ?? this.#runtime.replicate,
      confirmArchive: options.confirmArchive ?? this.#runtime.confirmArchive,
    };
    if (!archive) throw new TypeError("recoverOperation requires archive or runtime.archive.");
    await archive.assertReady();
    await this.#clock?.ensure();
    throwIfAborted(signal);
    const operation = await archive.find(operationId);
    if (operation === null) throw new Error("Archive operation not found: " + operationId + ".");
    const savedRequest = request ?? operation.request;
    if (savedRequest !== undefined) validateFseWithholdingRequest(savedRequest);
    const identity = await this.#archiveIdentity(signal);
    this.#assertArchiveIdentity(operation.identity, identity, operationId);
    throwIfAborted(signal);
    let managedStorage = operation.managedStorage;
    let storageErrorCode = operation.storageErrorCode;
    if (operation.codigoGeneracion && (operation.storageErrorCode || managedStorage && [managedStorage.json, managedStorage.pdf].some((artifact) =>
      artifact.state === "pending" || artifact.state === "failed"
    ))) {
      try {
        const repairedStorage = await this.retryDocumentStorage(operation.codigoGeneracion, signal ? { signal } : {});
        for (const kind of ["json", "pdf"] as const) {
          const local = await this.#getVerifiedArtifact(archive, operation.codigoGeneracion, kind);
          const copy = repairedStorage[kind];
          if (local && copy.state === "stored" && (copy.sha256 !== local.sha256 || copy.bytes !== local.bytes.byteLength)) {
            throw new FactaError("archive_integrity_error", "Managed repair receipt differs from the exact local artifact.", 0);
          }
        }
        managedStorage = repairedStorage;
        await archive.recordManagedStorage?.(operation.id, managedStorage);
        storageErrorCode = undefined;
      } catch (cause) {
        const unsupported = cause instanceof FactaError && cause.code === "storage_unsupported";
        if (!unsupported) {
          const detail = cause instanceof Error ? cause.message : String(cause);
          await archive.markNeedsAttention(operation.id, detail.slice(0, 500)).catch(() => undefined);
          return {
            ...(managedStorage === undefined ? {} : { managedStorage }),
            ...(storageErrorCode === undefined ? {} : { storageErrorCode }),
            archive: { state: "needs_attention", operationId, artifacts: [], detail },
          };
        }
      }
    }
    if (operation.state === "complete") {
      if (!operation.codigoGeneracion) throw new Error("Completed journal has no generation code.");
      const storedArtifacts = await this.#storedArtifactDigests(operation.codigoGeneracion, archive);
      const requiredKinds = operation.ticketPaperWidthMm === undefined
        ? ["json", "pdf", "jws"]
        : ["json", "pdf", "jws", "ticket"];
      if (requiredKinds.some((kind) => !storedArtifacts.some((artifact) => artifact.kind === kind))) {
        throw new FactaError("archive_integrity_error", "Journal is marked complete but required artifacts are missing.", 0, { operationId });
      }
      const step = await this.#remoteStep(operationId, archive, remote, storedArtifacts, signal);
      const remoteCopies = step.remoteCopies ?? operation.remoteCopies;
      return await this.#confirmArchived({
        ...(managedStorage === undefined ? {} : { managedStorage }),
        ...(storageErrorCode === undefined ? {} : { storageErrorCode }),
        ...(step.warnings.length ? { warnings: step.warnings } : {}),
        archive: {
          state: "complete",
          operationId,
          artifacts: storedArtifacts,
          ...(remoteCopies ? { remoteCopies } : {}),
        },
      }, archive, remote, signal);
    }

    const recoveryRequest = request ?? operation.request;
    if (!recoveryRequest) {
      throw new Error("Legacy journal does not contain the original request; provide it to recover the operation.");
    }
    const resolved = recoveryRequest;
    const requestSha256 = await sha256Hex(new TextEncoder().encode(JSON.stringify(resolved)));
    if (requestSha256 !== operation.requestSha256) {
      throw new Error("Request does not match the saved fingerprint; it was not retried to avoid issuing a different document.");
    }

    if (operation.state === "issued" || (operation.state === "needs_attention" && operation.codigoGeneracion)) {
      const codigoGeneracion = operation.codigoGeneracion!;
      await this.getDocumentStatus(codigoGeneracion);
      const archived = await this.#archiveArtifacts(operation.id, codigoGeneracion, archive, signal, operation.ticketPaperWidthMm, remote);
      return await this.#confirmArchived({ ...(managedStorage === undefined ? {} : { managedStorage }), ...(storageErrorCode === undefined ? {} : { storageErrorCode }), ...(archived.warnings.length ? { warnings: archived.warnings } : {}), archive: archived.archive }, archive, remote, signal);
    }

    {
      // API idempotency claims expire at 24 h. Stop one hour early to leave
      // margin for clock skew; beyond that window a human must reconcile.
      const age = this.#nowMs() - Date.parse(operation.createdAt);
      if (!Number.isFinite(age) || age < 0 || age >= 23 * 60 * 60 * 1000) {
        const detail = "The safe idempotency window (23 h) expired; reconcile the document before issuing again.";
        await archive.markNeedsAttention(operationId, detail);
        throw new Error(detail);
      }
      await this.#assertFseWithholdingSupported(recoveryRequest, signal);
      // `idempotencyHash` says how the server claim was hashed. "fingerprint-v1" sends the stored
      // fingerprint; "body" sends no header. A record without it (written by an older SDK, or the
      // field was dropped by a custom archive) is ambiguous: try without the header first, and if
      // the server says `idempotency_key_reuse` (it did not act on that attempt) resend the SAME
      // body once with the fingerprint. Never a third attempt.
      const send = (fingerprint: string | undefined) => this.#request<IssueResult>("POST", "/v1/dte", resolved, {
        idempotencyKey: operation.idempotencyKey,
        ...(fingerprint === undefined ? {} : { fingerprint }),
        ...(signal ? { signal } : {}),
      });
      const fingerprintFor = async () => operation.requestFingerprint ?? await fingerprintV1(recoveryRequest);
      let emission: IssueResult;
      if (operation.idempotencyHash === "fingerprint-v1") {
        emission = await send(await fingerprintFor());
      } else if (operation.idempotencyHash === "body") {
        emission = await send(undefined);
      } else {
        try {
          emission = await send(undefined);
        } catch (cause) {
          if (!(cause instanceof FactaError) || cause.code !== "idempotency_key_reuse") throw cause;
          emission = await send(await fingerprintFor());
        }
      }
      return await this.#archiveEmission(operation, emission, archive, signal, remote);
    }
  }

  /** List operations that still need local archival or remote-copy reconciliation. */
  async listPendingOperations(archiveOption?: InvoiceArchive): Promise<PendingArchiveOperation[]> {
    const archive = archiveOption ?? this.#runtime.archive;
    if (!archive) throw new TypeError("listPendingOperations requires archive or runtime.archive.");
    await archive.assertReady();
    return (await archive.pending()).map(({ id, createdAt, state, codigoGeneracion, remoteCopies, managedStorage, storageErrorCode }) => ({
      id,
      createdAt,
      state,
      ...(codigoGeneracion === undefined ? {} : { codigoGeneracion }),
      ...(managedStorage === undefined ? {} : { managedStorage }),
      ...(storageErrorCode === undefined ? {} : { storageErrorCode }),
      ...(remoteCopies === undefined ? {} : {
        remoteCopies: remoteCopies.map(({ destinationId, kind, state: copyState, sha256, updatedAt }) => ({
          destinationId,
          kind,
          state: copyState,
          sha256,
          updatedAt,
        })),
      }),
    }));
  }

  /** Write locally archived bytes to runtime adapters and durably record every outcome. */
  async replicateArchive(
    operationId: string,
    archive: ArchiveEmissionOptions["archive"],
    destinations: readonly RemoteArtifactDestination[],
    options: { signal?: AbortSignal } = {},
  ): Promise<RemoteReplicationReport> {
    throwIfAborted(options.signal);
    await archive.assertReady();
    await this.#clock?.ensure();
    const operation = await archive.find(operationId);
    if (!operation?.codigoGeneracion || operation.state !== "complete") {
      throw new Error("Operation must have a complete local archive before remote copies can be replicated.");
    }
    const ids = new Set<string>();
    for (const destination of destinations) {
      if (!destination.id.trim() || !destination.kind.trim() || !destination.label.trim() || ids.has(destination.id)) {
        throw new TypeError("Each remote destination must have a unique ID, type, label, and identity.");
      }
      ids.add(destination.id);
    }

    const outcomes: RemoteCopyRecord[] = [];
    const kinds = operation.ticketPaperWidthMm === undefined
      ? ["json", "pdf", "jws"] as const
      : ["json", "pdf", "jws", "ticket"] as const;
    const artifacts = new Map<ArchiveArtifact["kind"], ArchiveArtifact>();
    for (const kind of kinds) {
      const artifact = await archive.getArtifact(operation.codigoGeneracion, kind);
      if (!artifact) throw new Error("Local artifact is missing: " + kind + "; remote replication was not started.");
      const actualHash = await sha256Hex(artifact.bytes);
      if (actualHash !== artifact.sha256) throw new Error("Local artifact failed its SHA-256 integrity check.");
      artifacts.set(kind, artifact);
    }
    for (const destination of destinations) {
      for (const kind of kinds) {
        if (destination.kinds && !destination.kinds.includes(kind)) continue;
        throwIfAborted(options.signal);
        const artifact = artifacts.get(kind)!;
        const prior = (operation.remoteCopies ?? []).find((row) =>
          row.destinationId === destination.id && row.kind === kind
        );
        if (prior?.state === "stored" && prior.sha256 === artifact.sha256) {
          outcomes.push(prior);
          continue;
        }

        let state: RemoteCopyRecord["state"];
        let detail: string | undefined;
        let cancelled = false;
        try {
          if (prior?.state === "unknown" && prior.sha256 === artifact.sha256 && destination.check) {
            try {
              const checked = await destination.check(artifact, options.signal ? { signal: options.signal } : {});
              throwIfAborted(options.signal);
              if (checked === "stored") state = "stored";
              else if (checked !== "missing") {
                state = "unknown";
                detail = "Adapter could not confirm the copy; it was not retried.";
              } else state = await this.#writeRemote(destination, artifact, options.signal);
            } catch (cause) {
              if (options.signal?.aborted) throw cause;
              state = "unknown";
              detail = "Remote reconciliation failed and the outcome remains ambiguous.";
            }
          } else {
            state = await this.#writeRemote(destination, artifact, options.signal);
            if (state === "unknown") detail = "Write finished without confirmation; reconcile it or retry idempotently.";
          }
        } catch (cause) {
          if (!options.signal?.aborted) throw cause;
          state = "unknown";
          detail = "Replication was cancelled during a remote operation; reconcile before assuming its state.";
          cancelled = true;
        }
        let record: RemoteCopyRecord = {
          destinationId: destination.id,
          kind,
          label: destination.label,
          state,
          sha256: artifact.sha256,
          updatedAt: this.#stamp(),
          ...(detail ? { detail } : {}),
        };
        try {
          await archive.recordRemoteCopy(operationId, record);
        } catch {
          // Do not misreport a completed local archive as incomplete. The remote writer
          // contract requires idempotent same-hash writes, so reconciliation can safely
          // repeat the operation after a journal-write failure.
          record = {
            ...record,
            state: record.state === "stored" ? "unknown" : record.state,
            detail: "No se pudo persistir el resultado remoto; concilie antes de asumir que existe una copia.",
          };
        }
        outcomes.push(record);
        operation.remoteCopies = [
          ...(operation.remoteCopies ?? []).filter((row) => !(row.destinationId === record.destinationId && row.kind === record.kind)),
          record,
        ];
        if (cancelled) throw options.signal?.reason ?? new DOMException("Remote replication cancelled.", "AbortError");
      }
    }
    for (const prior of operation.remoteCopies ?? []) {
      if (prior.state === "stored" || ids.has(prior.destinationId)) continue;
      const record: RemoteCopyRecord = {
        ...prior,
        state: "unavailable",
        updatedAt: this.#stamp(),
        detail: "El snapshot o los adaptadores actuales no incluyen este destino remoto.",
      };
      try {
        await archive.recordRemoteCopy(operationId, record);
      } catch {
        record.state = "unknown";
        record.detail = "No se pudo guardar el estado del destino ausente.";
      }
      outcomes.push(record);
    }
    return { operationId, outcomes };
  }

  /** Check existing remote copies without writing test objects or changing the archive. */
  async diagnoseDestinations(
    operationId: string,
    archive: ArchiveEmissionOptions["archive"],
    destinations: readonly RemoteArtifactDestination[],
    options: { signal?: AbortSignal; artifacts?: readonly ArchiveArtifact["kind"][] } = {},
  ): Promise<RemoteDestinationProbeReport> {
    throwIfAborted(options.signal);
    await archive.assertReady();
    const operation = await archive.find(operationId);
    if (!operation?.codigoGeneracion || operation.state !== "complete") {
      throw new Error("Operation must have complete local artifacts before remote destinations can be checked.");
    }
    const ids = new Set<string>();
    for (const destination of destinations) {
      if (!destination.id.trim() || !destination.kind.trim() || !destination.label.trim() || ids.has(destination.id)) {
        throw new TypeError("Each remote destination must have a unique ID, type, label, and identity.");
      }
      ids.add(destination.id);
    }

    const supportedKinds = new Set<ArchiveArtifact["kind"]>([
      "json",
      "pdf",
      "jws",
      "ticket",
    ]);
    const defaultKinds: ArchiveArtifact["kind"][] = operation.ticketPaperWidthMm === undefined
      ? ["json", "pdf", "jws"]
      : ["json", "pdf", "jws", "ticket"];
    const requestedKinds = new Set<string>(options.artifacts ?? defaultKinds);
    const results: RemoteDestinationProbeReport["results"] = [];
    for (const kind of requestedKinds) {
      if (!supportedKinds.has(kind as ArchiveArtifact["kind"])) {
        throw new TypeError("Artifact kind is not valid for remote diagnostics.");
      }
      const artifactKind = kind as ArchiveArtifact["kind"];
      throwIfAborted(options.signal);
      const artifact = await archive.getArtifact(operation.codigoGeneracion, artifactKind);
      if (!artifact) {
        throw new Error("Local artifact is missing: " + artifactKind + "; remote destination could not be checked.");
      }
      if (await sha256Hex(artifact.bytes) !== artifact.sha256) {
        throw new Error("Local artifact failed its SHA-256 integrity check.");
      }
      for (const destination of destinations) {
        throwIfAborted(options.signal);
        let state: RemoteDestinationProbeReport["results"][number]["state"] = "unsupported";
        if (destination.check) {
          try {
            state = await destination.check(
              { ...artifact, bytes: new Uint8Array(artifact.bytes) },
              options.signal ? { signal: options.signal } : {},
            );
          } catch {
            if (options.signal?.aborted) throw options.signal.reason;
            state = "unknown";
          }
        }
        results.push({
          destinationId: destination.id,
          kind: destination.kind,
          label: destination.label,
          artifact: artifactKind,
          state,
          expectedSha256: artifact.sha256,
        });
      }
    }
    return { operationId, results };
  }

  async #writeRemote(destination: RemoteArtifactDestination, artifact: ArchiveArtifact, signal?: AbortSignal): Promise<RemoteCopyRecord["state"]> {
    throwIfAborted(signal);
    try {
      const state = await destination.write(
        { ...artifact, bytes: new Uint8Array(artifact.bytes) },
        signal ? { signal } : {},
      );
      return (["stored", "unknown", "failed", "unavailable"] as const).includes(state)
        ? state
        : "unknown";
    } catch {
      if (signal?.aborted) throw signal.reason ?? new DOMException("Remote write cancelled.", "AbortError");
      // A thrown network error may happen after the remote side committed the bytes.
      return "unknown";
    }
  }

  async #storedArtifactDigests(code: string, archive: ArchiveEmissionOptions["archive"]): Promise<ArchiveEmissionResult["archive"]["artifacts"]> {
    const rows: ArchiveEmissionResult["archive"]["artifacts"] = [];
    for (const kind of ["json", "pdf", "jws", "ticket"] as const) {
      const artifact = await this.#getVerifiedArtifact(archive, code, kind);
      if (artifact) rows.push({ kind, sha256: artifact.sha256 });
    }
    return rows;
  }

  async #getVerifiedArtifact(
    archive: InvoiceArchive,
    generationCode: string,
    kind: ArchiveArtifact["kind"],
  ): Promise<ArchiveArtifact | null> {
    const artifact = await archive.getArtifact(generationCode, kind);
    if (!artifact) return null;
    if (artifact.codigoGeneracion !== generationCode || artifact.kind !== kind ||
      await sha256Hex(artifact.bytes) !== artifact.sha256) {
      throw new FactaError("archive_integrity_error", `Archived ${kind} artifact does not match its identity or digest.`, 0, {
        codigoGeneracion: generationCode,
        kind,
      });
    }
    return artifact;
  }

  async #archiveEmission(
    operation: ArchiveOperation,
    emission: IssueResult,
    archive: ArchiveEmissionOptions["archive"],
    signal?: AbortSignal,
    remote: RemoteOptions = {},
  ): Promise<ArchiveEmissionResult> {
    const artifacts: ArchiveEmissionResult["archive"]["artifacts"] = [];
    const base = {
      ...(emission.storage === undefined ? {} : { managedStorage: emission.storage }),
      ...(emission.storageErrorCode === undefined ? {} : { storageErrorCode: emission.storageErrorCode }),
    };
    let result: ArchiveEmissionResult;
    try {
      await archive.markIssued(operation.id, emission);
      const archived = await this.#archiveArtifacts(
        operation.id,
        emission.codigoGeneracion,
        archive,
        signal,
        operation.ticketPaperWidthMm,
        remote,
        emission,
      );
      result = { emission, ...(emission.entrega === undefined ? {} : { entrega: emission.entrega }), ...base, ...(archived.warnings.length ? { warnings: archived.warnings } : {}), archive: archived.archive };
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      try { await archive.markNeedsAttention(operation.id, detail.slice(0, 500)); } catch { /* Preserve the successful fiscal result. */ }
      result = { emission, ...(emission.entrega === undefined ? {} : { entrega: emission.entrega }), ...base, archive: { state: "needs_attention", operationId: operation.id, artifacts, detail } };
    }
    return await this.#confirmArchived(await this.#guardArchived(result, signal), archive, remote, signal);
  }

  /**
   * Say whether Facta was told the document is stored. Never throws: the document is already sealed.
   * Free of HTTP calls unless `confirmArchive` is on and nothing else already marked the document.
   */
  async #confirmArchived(
    result: ArchiveEmissionResult,
    archive: InvoiceArchive,
    remote: RemoteOptions,
    signal?: AbortSignal,
  ): Promise<ArchiveEmissionResult> {
    const code = result.emission?.codigoGeneracion ?? (await archive.find(result.archive.operationId))?.codigoGeneracion;
    if (!code) return result;
    const copies = result.archive.remoteCopies ?? [];
    const reported = copies.some((copy) => copy.kind === "json" && copy.state === "stored" && copy.report === "reported");
    if (reported) return { ...result, confirmation: { state: "confirmed", by: "sdk_report" } };
    if ((result.managedStorage ?? result.emission?.storage)?.json.state === "stored") {
      return { ...result, confirmation: { state: "confirmed", by: "facta_managed" } };
    }
    if (remote.confirmArchive === true && result.archive.state === "complete") {
      try {
        const json = await archive.getArtifact(code, "json");
        if (json) {
          const answer = await this.confirmDocumentStorage(code, { where: "local-archive", bytes: json.bytes }, signal ? { signal } : {});
          return { ...result, confirmation: { state: "confirmed", by: answer.por, borradoEl: answer.borradoEl } };
        }
      } catch (cause) {
        // A server that predates the rule deletes nothing: nothing to confirm, nothing to warn about.
        if (cause instanceof FactaError && cause.code === "storage_unsupported") {
          return { ...result, confirmation: { state: "unsupported", detail: "This API server does not advertise capabilities.storageConfirmation; it deletes no temporary copy." } };
        }
        const reason = cause instanceof FactaError ? cause.code : "network_error";
        return {
          ...result,
          confirmation: { state: "failed" },
          warnings: [...(result.warnings ?? []), {
            code: "confirmation_failed",
            detail: `The local archive holds the document but Facta was not told (${reason}). Call confirmDocumentStorage, or run storeAndConfirmUnconfirmed, before its temporary copy is deleted.`,
          }],
        };
      }
    }
    // Not a warning: a document archived without a synced destination is normal for many integrations
    // and the warnings list of existing callers stays as it was. The field is the signal.
    return {
      ...result,
      confirmation: {
        state: "pending",
        detail: "No copy was reported to Facta. Its temporary encrypted copy is deleted 30 days after sealing (2 days after you confirm it): call confirmDocumentStorage, or run storeAndConfirmUnconfirmed daily. runtime.emergencyStore alone does not confirm.",
      },
    };
  }

  /** Emergency triggers of an archived emission: server warnings, no durable destination, or every destination failed. */
  async #guardArchived(result: ArchiveEmissionResult, signal?: AbortSignal): Promise<ArchiveEmissionResult> {
    const emission = result.emission;
    if (emission === undefined) return result;
    const managedOk = emission.storage?.json.state === "stored" || emission.storage?.json.state === "pending";
    const copies = result.archive.remoteCopies ?? [];
    const remoteStored = copies.some((copy) => copy.kind === "json" && copy.state === "stored");
    const extra: EmergencyTrigger[] = [];
    if (!managedOk && !remoteStored) {
      if (copies.length > 0) extra.push("all_destinations_failed");
      // The local archive is itself a destination: only a missing or incomplete one counts as «none».
      else if (emission.storage !== undefined && result.archive.state !== "complete") extra.push("no_destination");
    }
    const guarded = await this.#guard(emission, extra, signal);
    if (guarded === emission) return result;
    const report = guarded.emergency!;
    if (report.reason === "not_configured") return { ...result, emission: guarded, emergency: report };
    const warning = { code: report.saved ? "emergency_saved" as const : "emergency_failed" as const, detail: report.detail };
    return { ...result, emission: guarded, emergency: report, warnings: [...(result.warnings ?? []), warning] };
  }

  async #archiveArtifacts(
    operationId: string,
    generationCode: string,
    archive: ArchiveEmissionOptions["archive"],
    signal?: AbortSignal,
    ticketPaperWidthMm?: number,
    remote: RemoteOptions = {},
    emission?: IssueResult,
  ): Promise<{ archive: ArchiveEmissionResult["archive"]; warnings: ArchiveWarning[] }> {
    const artifacts: ArchiveEmissionResult["archive"]["artifacts"] = [];
    try {
      const kinds = emission?.estado === "contingencia" ? ["json"] as const : ["json", "pdf"] as const;
      for (const kind of kinds) {
        let artifact = await this.#getVerifiedArtifact(archive, generationCode, kind);
        if (!artifact) {
          const inlineBytes = kind === "json" && typeof emission?.archivoJson === "string"
            ? new TextEncoder().encode(emission.archivoJson)
            : kind === "pdf" && emission?.estado === "sellado" && emission.representacionGrafica
            ? base64Bytes(emission.representacionGrafica)
            : null;
          if (inlineBytes !== null) {
            if (kind === "json") {
              const signed = JSON.parse(new TextDecoder().decode(inlineBytes)) as Record<string, unknown>;
              if (
                signed["codigoGeneracion"] !== generationCode ||
                signed["ambiente"] !== emission!.ambiente ||
                signed["jws"] !== emission!.jws
              ) {
                throw new FactaError("archive_integrity_error", "The inline legal JSON does not match the issued DTE.", 0, { codigoGeneracion: generationCode });
              }
            } else if (
              inlineBytes.length < 5 ||
              new TextDecoder().decode(inlineBytes.subarray(0, 5)) !== "%PDF-"
            ) {
              throw new FactaError("archive_integrity_error", "The inline document representation is not a PDF.", 0, { codigoGeneracion: generationCode });
            }
            artifact = {
              codigoGeneracion: generationCode,
              kind,
              filename: `${generationCode}.${kind}`,
              contentType: kind === "json" ? "application/json" : "application/pdf",
              bytes: inlineBytes,
              sha256: await sha256Hex(inlineBytes),
            };
          } else {
            const downloaded = await this.downloadDocument(generationCode, kind, signal ? { signal } : {});
            artifact = {
              codigoGeneracion: generationCode,
              kind,
              filename: downloaded.filename,
              contentType: downloaded.contentType,
              bytes: downloaded.bytes,
              sha256: await sha256Hex(downloaded.bytes),
            };
          }
          await archive.saveArtifact(artifact);
        }
        artifacts.push({ kind, sha256: artifact.sha256 });
        if (kind === "json") {
          const signed = JSON.parse(new TextDecoder().decode(artifact.bytes)) as { jws?: unknown };
          if (typeof signed.jws !== "string" || signed.jws.length === 0) {
            throw new Error("The downloaded legal JSON does not contain its compact JWS.");
          }
          const bytes = new TextEncoder().encode(signed.jws);
          const expectedJws: ArchiveArtifact = {
            codigoGeneracion: generationCode,
            kind: "jws",
            filename: generationCode + ".jws",
            contentType: "application/jose",
            bytes,
            sha256: await sha256Hex(bytes),
          };
          const storedJws = await this.#getVerifiedArtifact(archive, generationCode, "jws");
          if (storedJws && storedJws.sha256 !== expectedJws.sha256) {
            throw new FactaError("archive_integrity_error", "Archived JWS does not match the stored legal JSON.", 0, { codigoGeneracion: generationCode });
          }
          if (!storedJws) await archive.saveArtifact(expectedJws);
          artifacts.push({ kind: "jws", sha256: storedJws?.sha256 ?? expectedJws.sha256 });
        }
      }
      if (ticketPaperWidthMm !== undefined && emission?.estado !== "contingencia") {
        let ticket = await this.#getVerifiedArtifact(archive, generationCode, "ticket");
        if (!ticket) {
          const downloaded = await this.downloadDocument(generationCode, "ticket", {
            ...(signal ? { signal } : {}),
            paperWidthMm: ticketPaperWidthMm,
          });
          ticket = {
            codigoGeneracion: generationCode,
            kind: "ticket",
            filename: downloaded.filename,
            contentType: downloaded.contentType,
            bytes: downloaded.bytes,
            sha256: await sha256Hex(downloaded.bytes),
          };
          await archive.saveArtifact(ticket);
        }
        artifacts.push({ kind: ticket.kind, sha256: ticket.sha256 });
      }
      await archive.finish(operationId);
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      try { await archive.markNeedsAttention(operationId, detail.slice(0, 500)); } catch { /* Preserve fiscal success if journaling fails. */ }
      return { archive: { state: "needs_attention", operationId, artifacts, detail }, warnings: [] };
    }
    const step = await this.#remoteStep(operationId, archive, remote, artifacts, signal);
    return {
      archive: {
        state: "complete",
        operationId,
        artifacts,
        ...(step.remoteCopies ? { remoteCopies: step.remoteCopies } : {}),
      },
      warnings: step.warnings,
    };
  }

  /**
   * Replicate to BYOS destinations and tell Facta about verified canonical copies.
   * Never throws for a storage or report problem: the document is already sealed.
   */
  async #remoteStep(
    operationId: string,
    archive: InvoiceArchive,
    remote: RemoteOptions,
    artifacts: ArchiveEmissionResult["archive"]["artifacts"],
    signal?: AbortSignal,
  ): Promise<{ remoteCopies?: RemoteCopyRecord[]; warnings: ArchiveWarning[] }> {
    const warnings: ArchiveWarning[] = [];
    let destinations = remote.destinations;
    if (destinations === undefined && remote.replicate !== false) {
      const resolved = await this.#syncedDestinations(operationId, archive, signal);
      destinations = resolved.destinations;
      warnings.push(...resolved.warnings);
    }
    if (!destinations?.length) return { warnings };
    const kindsOf = (destination: RemoteArtifactDestination) =>
      artifacts.map(({ kind }) => kind).filter((kind) => destination.kinds === undefined || destination.kinds.includes(kind));
    let outcomes: RemoteCopyRecord[];
    try {
      outcomes = (await this.replicateArchive(operationId, archive, destinations, signal ? { signal } : {})).outcomes;
    } catch {
      outcomes = destinations.flatMap((destination) => artifacts.filter(({ kind }) => kindsOf(destination).includes(kind)).map(({ kind, sha256 }) => ({
        destinationId: destination.id,
        kind,
        label: destination.label,
        state: "unknown" as const,
        sha256,
        updatedAt: this.#stamp(),
        detail: "Could not record the remote outcome; the local archive is complete.",
      })));
    }
    for (const destination of destinations) {
      const bad = outcomes.filter((row) => row.destinationId === destination.id && row.state !== "stored" && kindsOf(destination).includes(row.kind));
      if (bad.length) {
        warnings.push({
          code: "byos_not_replicated",
          destinationId: destination.id,
          detail: `Not confirmed at "${destination.label}": ${bad.map((row) => `${row.kind} (${row.state})`).join(", ")}. Retry with recoverOperation.`,
        });
      }
    }
    await this.#reportCopies(operationId, archive, destinations, outcomes, warnings, signal);
    return { remoteCopies: outcomes, warnings };
  }

  async #syncedDestinations(
    operationId: string,
    archive: InvoiceArchive,
    signal?: AbortSignal,
  ): Promise<{ destinations: RemoteArtifactDestination[]; warnings: ArchiveWarning[] }> {
    const none = { destinations: [] as RemoteArtifactDestination[], warnings: [] as ArchiveWarning[] };
    if (this.#unlockKey === null) return none;
    const warn = (detail: string): { destinations: RemoteArtifactDestination[]; warnings: ArchiveWarning[] } => ({
      destinations: [],
      warnings: [{ code: "byos_not_replicated", detail }],
    });
    let snapshot: DestinationSnapshot;
    try {
      throwIfAborted(signal);
      snapshot = await this.syncDestinations();
    } catch (cause) {
      if (cause instanceof FactaError && (cause.code === "no_storage_destination" || cause.code === "not_found")) return none;
      const code = cause instanceof FactaError ? cause.code : "unexpected_error";
      return warn(`The destinations snapshot could not be opened (${code}); no BYOS copy was written. Retry with recoverOperation.`);
    }
    if (snapshot.destinos.length === 0) return none;
    try {
      const operation = await archive.find(operationId);
      const code = operation?.codigoGeneracion;
      const json = code ? await this.#getVerifiedArtifact(archive, code, "json") : null;
      if (!json) return warn("The archived legal JSON is not available, so the canonical BYOS path could not be built.");
      const built = buildSyncedDestinations(snapshot, {
        environment: this.#environment(),
        identity: readDocumentIdentity(json.bytes),
        fetch: this.#fetch,
      });
      return {
        destinations: built.destinations,
        warnings: built.skipped.map((skip) => ({
          code: "byos_not_replicated" as const,
          destinationId: skip.destinationId,
          detail: `${skip.kind}: ${skip.reason}`,
        })),
      };
    } catch (cause) {
      return warn(`BYOS destinations could not be prepared: ${cause instanceof Error ? cause.message.slice(0, 200) : "unknown error"}`);
    }
  }

  /**
   * The capability numbers `GET /v1/storage/status` advertises; cached per client. A server that
   * predates the route (404/501) has none. A transient failure is not cached.
   */
  #storageCapabilities: Promise<Record<string, unknown>> | undefined = undefined;
  async #capabilities(): Promise<Record<string, unknown>> {
    this.#storageCapabilities ??= (async () => {
      try {
        const status = await this.#request<unknown>("GET", "/v1/storage/status");
        return isRecord(status) && isRecord(status.capabilities) ? status.capabilities : {};
      } catch (cause) {
        if (cause instanceof FactaError && (cause.status === 404 || cause.status === 501)) return {};
        throw cause;
      }
    })();
    try {
      return await this.#storageCapabilities;
    } catch (cause) {
      this.#storageCapabilities = undefined; // a transient failure is not cached
      throw cause;
    }
  }

  /** `true` when the server advertises `capabilities.byosCopyReport` (1 or higher). */
  async #serverAcceptsByosReports(): Promise<boolean> {
    const version = (await this.#capabilities())["byosCopyReport"];
    return typeof version === "number" && version >= 1;
  }

  async #reportCopies(
    operationId: string,
    archive: InvoiceArchive,
    destinations: readonly RemoteArtifactDestination[],
    outcomes: RemoteCopyRecord[],
    warnings: ArchiveWarning[],
    signal?: AbortSignal,
  ): Promise<void> {
    const candidates = destinations.filter((destination) => destination.canonicalCopy !== undefined);
    if (candidates.length === 0) return;
    const code = (await archive.find(operationId))?.codigoGeneracion;
    if (!code) return;
    for (const destination of candidates) {
      const canonical = destination.canonicalCopy!;
      const index = outcomes.findIndex((row) => row.destinationId === destination.id && row.kind === "json");
      const json = outcomes[index];
      if (!json || json.state !== "stored" || json.report === "reported") continue;
      const pdf = outcomes.find((row) => row.destinationId === destination.id && row.kind === "pdf");
      let report: "reported" | "failed";
      try {
        throwIfAborted(signal);
        if (!await this.#serverAcceptsByosReports()) continue;
        const response = await this.#request<unknown>("POST", `/v1/storage/copies/${encodeURIComponent(code)}/byos`, {
          secretId: canonical.secretId,
          jsonPath: canonical.jsonPath,
          pdfPath: pdf?.state === "stored" ? canonical.pdfPath : null,
          verified: true,
          pdfRegenerated: false,
        }, signal ? { signal } : {});
        const copy = isRecord(response) && isRecord(response.copy) ? response.copy : undefined;
        if (copy?.recorded !== true) throw new FactaError("service_unavailable", "Facta did not confirm the copy report.", 502);
        report = "reported";
      } catch (cause) {
        if (signal?.aborted) return;
        report = "failed";
        const reason = cause instanceof FactaError ? cause.code : "network_error";
        warnings.push({
          code: "copy_report_failed",
          destinationId: destination.id,
          detail: `The copy at "${destination.label}" is stored but Facta was not told (${reason}). Retry with recoverOperation.`,
        });
      }
      const updated: RemoteCopyRecord = { ...json, report };
      outcomes[index] = updated;
      try { await archive.recordRemoteCopy(operationId, updated); } catch { /* the stored copy stays valid; reporting retries */ }
    }
  }

  /** Reserve the correlative and get the canonical document, unsigned. */
  async prepare(request: DteRequest, options: CallOptions = {}): Promise<PreparedDte> {
    validateFseWithholdingRequest(request);
    throwIfAborted(options.signal);
    assertNonTaxedLines(request);
    assertObservations(request);
    await this.#assertFseWithholdingSupported(request, options.signal);
    let warningHeader: string | null = null;
    // `representacion` belongs to sign/issue; prepare rejects it, so a request shared between the two flows is stripped here.
    const { representacion: _representacion, ...forPrepare } = request as DteRequest & { representacion?: Representation };
    const prepared = await this.#request<PreparedDte>("POST", "/v1/dte/prepare", forPrepare, {
      ...options, onHeaders: (headers) => { warningHeader = headers.get("facta-warning"); },
    });
    return withWarnings(prepared, warningHeader);
  }

  /** Recheck every per-line operation so a stale positive result cannot hide a rollback. */
  async #assertFseWithholdingSupported(request: DteRequest, signal?: AbortSignal): Promise<void> {
    if (request.incomeWithholding?.mode !== "per_line") return;
    throwIfAborted(signal);
    const status = await this.status(signal ? { signal } : {});
    throwIfAborted(signal);
    if (status.capabilities?.fseIncomeWithholdingPerLine !== true) {
      throw new FactaError("fse_withholding_not_supported",
        "Esta versión de la API no confirma soporte para retención de renta por línea. No se emitió el documento.",
        0, { field: "incomeWithholding" });
    }
  }

  /**
   * Sign and transmit what `prepare` handed back.
   *
   * Pass the document through UNCHANGED. The server checks a MAC over its
   * canonical hash, so a single altered cent is refused instead of signed.
   */
  async sign(prepared: PreparedDte, options: SignOptions = {}): Promise<IssueResult> {
    const { representacion, items, ...call } = options;
    return await this.#guard(await this.#request<IssueResult>("POST", "/v1/dte/sign", {
      prepareToken: prepared.prepareToken,
      documento: prepared.documento,
      ...(representacion === undefined ? {} : { representacion }),
      ...(items === undefined ? {} : { items }),
    }, call), []);
  }

  /**
   * Templates the key's company can choose per document (`representacion.plantilla`), with the `datos`
   * keys each one prints. Free plans see only free templates as `permitida: true`; pass `tipoDte` to
   * list only those that can draw that type.
   * Throws a `FactaError` with status 404 on an API server that does not have the endpoint yet.
   */
  listTemplates(options: { tipoDte?: DteType } & CallOptions = {}): Promise<RepresentationTemplates> {
    const { tipoDte, ...call } = options;
    const query = tipoDte === undefined ? "" : `?tipoDte=${encodeURIComponent(tipoDte)}`;
    return this.#request<RepresentationTemplates>("GET", `/v1/representacion/plantillas${query}`, undefined, call);
  }

  /**
   * Start the e-mail delivery of a sealed document. `token` is
   * `result.entrega.token`, valid five minutes from issuance. Answers 200 with
   * the final channel state, or 202 with `en_proceso` (read it with
   * `getDelivery`/`waitForDelivery`). A second call returns the current state
   * without a second message. A channel that cannot be delivered is a state
   * (`fallido`, …), not an error; expiry is `FactaError("entrega_vencida")`.
   */
  deliverEmail(generationCode: string, token: string, options: { signal?: AbortSignal; debug?: DebugOptions } = {}): Promise<DeliveryChannelResult> {
    return this.#deliver("correo", generationCode, token, options);
  }

  /** WhatsApp counterpart of `deliverEmail`; billed to the company's prepaid wallet. */
  deliverWhatsApp(generationCode: string, token: string, options: { signal?: AbortSignal; debug?: DebugOptions } = {}): Promise<DeliveryChannelResult> {
    return this.#deliver("whatsapp", generationCode, token, options);
  }

  async #deliver(
    channel: DeliveryChannel,
    generationCode: string,
    token: string,
    options: { signal?: AbortSignal; debug?: DebugOptions },
  ): Promise<DeliveryChannelResult> {
    if (!GENERATION_CODE.test(generationCode)) throw new TypeError("generationCode must be a codigoGeneracion.");
    if (typeof token !== "string" || token === "") throw new TypeError("token is required (IssueResult.entrega.token).");
    try {
      return await this.#request<DeliveryChannelResult>(
        "POST",
        `/v1/dte/${encodeURIComponent(generationCode)}/entrega/${channel}`,
        { token },
        // The route is idempotent per channel on the server (a second call
        // returns the current state), so the default per-call key is enough.
        { ...(options.signal ? { signal: options.signal } : {}), ...(options.debug ? { debug: options.debug } : {}) },
      );
    } catch (error) {
      // The token is a bearer secret: strip it from anything the server echoed.
      if (error instanceof FactaError) {
        throw new FactaError(
          error.code,
          redactErrorValue(error.message, [token]) as string,
          error.status,
          redactErrorValue(error.details, [token]),
        );
      }
      throw error;
    }
  }

  /** Read every channel's delivery state. Works after the token expired. */
  getDelivery(generationCode: string, options: { signal?: AbortSignal; debug?: DebugOptions } = {}): Promise<DeliveryStatus> {
    if (!GENERATION_CODE.test(generationCode)) throw new TypeError("generationCode must be a codigoGeneracion.");
    return this.#request<DeliveryStatus>(
      "GET",
      `/v1/dte/${encodeURIComponent(generationCode)}/entrega`,
      undefined,
      { ...(options.signal ? { signal: options.signal } : {}), ...(options.debug ? { debug: options.debug } : {}) },
    );
  }

  /**
   * Poll `getDelivery` until every awaited channel is final (anything except
   * `pendiente`/`en_proceso`; `esperando_sello` is not waited for). On timeout
   * it returns the last status with `settled: false` instead of throwing:
   * delivery never changes the fiscal outcome.
   */
  async waitForDelivery(generationCode: string, options: WaitForDeliveryOptions = {}): Promise<WaitedDelivery> {
    const timeoutMs = options.timeoutMs ?? 60_000;
    const intervalMs = options.intervalMs ?? 2_000;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new RangeError("timeoutMs must be a non-negative number.");
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new RangeError("intervalMs must be positive.");
    const { signal } = options;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      throwIfAborted(signal);
      const status = await this.getDelivery(generationCode, { ...(signal ? { signal } : {}), ...(options.debug ? { debug: options.debug } : {}) });
      const wanted = (options.channels ?? Object.keys(status.canales) as DeliveryChannel[]);
      const settled = wanted.every((c) => {
        const channel = status.canales[c];
        return channel !== undefined && isFinalDeliveryState(channel.estado);
      });
      if (settled || Date.now() + intervalMs > deadline) return { ...status, settled };
      await sleep(intervalMs, signal);
    }
  }

  /**
   * Look ONE document up. Answers for rejected ones too, not just sealed. This stays the natural call for a
   * single document and is not deprecated; for several documents use {@link Facta.getDocuments} (one call per
   * 100 codes), or follow events with {@link Facta.listEvents}.
   */
  getDocumentStatus(generationCode: string, options: { debug?: DebugOptions } = {}): Promise<DocumentStatus> {
    return this.#request<DocumentStatus>(
      "GET",
      `/v1/dte/${encodeURIComponent(generationCode)}`,
      undefined,
      options,
    );
  }

  /**
   * Documents Facta signed whose number is spent but that Hacienda has not answered
   * (`GET /v1/dte/pendientes`, scope `query`). Look here after any uncertain emission, BEFORE
   * issuing again: a new emission is another sale. Oldest first; metadata only.
   */
  listPendingDocuments(filters: ListPendingDocumentsFilters = {}, options: { signal?: AbortSignal } = {}): Promise<PendingDocumentsPage> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) if (value !== undefined) query.set(key, String(value));
    return this.#request<PendingDocumentsPage>("GET", `/v1/dte/pendientes${query.size ? `?${query}` : ""}`, undefined, options);
  }

  /**
   * Finish a pending document WITHOUT creating a new one (`POST /v1/dte/{cg}/reintentar`, scope
   * `issue`, carries the signing key). Facta asks Hacienda first and resends the SAME signed bytes
   * only if Hacienda never received them; it never signs or numbers anything. A 202
   * (`estado: "pendiente"`) means Hacienda did not answer: call again later. Safe to repeat.
   * Throws `mh_rejected` when Hacienda refuses, `document_not_retryable` for documents the app
   * issued, and retries `retry_in_progress` / `service_unavailable` itself, honouring `retryAfterSeconds`.
   */
  retryDocument(generationCode: string, options: { signal?: AbortSignal; debug?: DebugOptions } = {}): Promise<RetryResult> {
    return this.#request<RetryResult>("POST", `/v1/dte/${encodeURIComponent(generationCode)}/reintentar`, undefined, options);
  }

  /**
   * Opt-in recovery of the documents Facta signed but Hacienda has not answered: call it at
   * process start-up or on a schedule. It lists `GET /v1/dte/pendientes` and, for each retryable
   * document, calls `retryDocument()` with this client's own keys (the signing key is required).
   * `retryDocument()` asks Hacienda first and resends the SAME signed bytes only if Hacienda never
   * received them: this never signs, numbers or issues anything.
   *
   * It never throws for a document; each ends as `sealed`, `rejected`, `pending`, `not_retryable`
   * or `error` in the report, and the run goes on, oldest first, one at a time. It throws only when
   * the list itself cannot be read (for example a revoked key) or when `signal` aborts.
   */
  async recoverServerPending(options: RecoverServerPendingOptions = {}): Promise<RecoverServerPendingReport> {
    const limit = Math.max(1, Math.min(Math.floor(options.limit ?? 50), 500));
    const signal = options.signal;
    const report: RecoverServerPendingReport = {
      examined: 0, sealed: 0, rejected: 0, pending: 0, notRetryable: 0, errors: 0, results: [], truncated: false,
    };
    let cursor: string | undefined;
    for (;;) {
      throwIfAborted(signal);
      const page = await this.listPendingDocuments(
        {
          estado: "firmado",
          limit: Math.min(100, limit - report.examined),
          ...(options.tipoDte === undefined ? {} : { tipoDte: options.tipoDte }),
          ...(cursor === undefined ? {} : { cursor }),
        },
        signal ? { signal } : {},
      );
      for (const doc of page.pendientes) {
        if (report.examined >= limit) {
          report.truncated = true;
          return report;
        }
        throwIfAborted(signal);
        report.examined++;
        const base = { codigoGeneracion: doc.codigoGeneracion, numeroControl: doc.numeroControl, tipoDte: doc.tipoDte };
        if (!doc.reintentable) {
          report.notRetryable++;
          report.results.push({ ...base, outcome: "not_retryable", motivo: doc.motivoNoReintentable ?? null });
          continue;
        }
        try {
          const result = await this.retryDocument(doc.codigoGeneracion, signal ? { signal } : {});
          if (result.estado === "sellado") {
            report.sealed++;
            report.results.push({
              ...base, outcome: "sealed", via: result.via,
              ...(result.selloRecibido === undefined ? {} : { selloRecibido: result.selloRecibido }),
            });
          } else {
            report.pending++;
            report.results.push({ ...base, outcome: "pending" });
          }
        } catch (error) {
          if (signal?.aborted) throw error;
          if (error instanceof FactaError && error.isRejection) {
            report.rejected++;
            report.results.push({ ...base, outcome: "rejected", errorCode: error.code, message: error.message });
          } else if (error instanceof FactaError && error.code === "retry_in_progress") {
            report.pending++;
            report.results.push({ ...base, outcome: "pending", errorCode: error.code });
          } else if (error instanceof FactaError && error.code === "document_not_retryable") {
            report.notRetryable++;
            report.results.push({
              ...base, outcome: "not_retryable",
              motivo: ((error.details as { motivo?: PendingNotRetryableReason } | undefined)?.motivo) ?? null,
            });
          } else {
            report.errors++;
            report.results.push({
              ...base, outcome: "error",
              errorCode: error instanceof FactaError ? error.code : "unknown",
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
      if (page.siguiente === null || page.siguiente === undefined || page.pendientes.length === 0) return report;
      if (report.examined >= limit) {
        report.truncated = true;
        return report;
      }
      cursor = page.siguiente;
    }
  }

  /**
   * List sealed/reconciliable documents using the server cursor. To read documents you already know by code
   * (several of them), prefer {@link Facta.getDocuments}: one call per 100 codes instead of one per document.
   */
  async listDocuments(filters: ListDocumentsFilters = {}): Promise<DtePage> {
    const { include, ...rest } = filters;
    const withDte = include?.includes("dte") === true;
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(rest)) if (value !== undefined) query.set(key, String(value));
    if (withDte) query.set("include", "dte");
    const page = await this.#request<DtePage>("GET", `/v1/dte${query.size ? `?${query}` : ""}`);
    if (!withDte || !Array.isArray(page.documentos)) return page;
    // A server that predates the flag ignores it: rows then simply lack
    // `archivoDte`, and nothing below touches them.
    await this.#completeRows(page.documentos);
    return page;
  }

  /** Finishes `include: ["dte"]` rows the API could not open itself, with the destinations `unlockKey` opens. */
  async #completeRows(rows: ListedDte[]): Promise<void> {
    await completeLocally(rows, {
      unlockKeyConfigured: this.#unlockKey !== null,
      open: async () => {
        const snapshot = await this.syncDestinations();
        return buildSyncedDestinations(snapshot, { environment: this.#environment(), fetch: this.#fetch }).destinations;
      },
    });
    summarizeRows(rows);
  }

  /** Invalidate a sealed document. This sends the signing key and is irreversible. */
  invalidate(generationCode: string, request: InvalidationRequest, options: CallOptions = {}): Promise<InvalidationResult> {
    return this.#request<InvalidationResult>("POST", `/v1/dte/${encodeURIComponent(generationCode)}/invalidate`, request, options);
  }

  /**
   * Register a return (Evento de Retorno) over a sealed FE, FEX or FSE that the
   * API emitted. Lines are counted from 1. This sends the signing key; it is
   * irreversible once Hacienda seals it, spends no correlative, and several
   * returns may be registered until they add up to what was sold.
   *
   * A 202 (`estado: "firmado"`) means Hacienda did not answer: repeat the call
   * with the SAME `idempotencyKey` and request to resend the same signed event.
   */
  registerReturn(generationCode: string, request: ReturnRequest, options: CallOptions = {}): Promise<ReturnResult> {
    validateReturnRequest(request);
    return this.#request<ReturnResult>("POST", `/v1/dte/${encodeURIComponent(generationCode)}/return`, request, options);
  }

  /** Persist an invalidation command before sending and retain the signed event response. */
  async invalidateAndArchive(
    generationCode: string,
    request: InvalidationRequest,
    options: FactaInvalidationArchiveOptions,
  ): Promise<InvalidationArchiveResult> {
    throwIfAborted(options.signal);
    const archive = options.archive ?? this.#runtime.invalidationArchive;
    if (!archive) throw new TypeError("invalidateAndArchive requires archive or runtime.invalidationArchive.");
    if (!options.operationId.trim() || !options.idempotencyKey.trim()) {
      throw new TypeError("operationId and idempotencyKey are required for invalidateAndArchive.");
    }
    await archive.assertReady();
    await this.#clock?.ensure();
    throwIfAborted(options.signal);
    const identity = await this.#archiveIdentity(options.signal);
    const requestBytes = new TextEncoder().encode(`${generationCode}\n${JSON.stringify(request)}`);
    const requestSha256 = await sha256Hex(requestBytes);
    const created = await archive.beginInvalidation({
      id: options.operationId,
      identity,
      targetCodigoGeneracion: generationCode,
      idempotencyKey: options.idempotencyKey,
      requestSha256,
      request,
      createdAt: this.#stamp(),
      state: "started",
    });
    if (!created) return await this.recoverInvalidation(options.operationId, archive, options.signal);

    const result = await this.invalidate(generationCode, request, {
      idempotencyKey: options.idempotencyKey,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return await this.#archiveInvalidationResult(
      options.operationId,
      generationCode,
      result,
      archive,
    );
  }

  /** Resume the same invalidation only within its conservative idempotency window. */
  async recoverInvalidation(
    operationId: string,
    archiveOption?: InvalidationArchive,
    signal?: AbortSignal,
  ): Promise<InvalidationArchiveResult> {
    const archive = archiveOption ?? this.#runtime.invalidationArchive;
    if (!archive) throw new TypeError("recoverInvalidation requires an archive or runtime.invalidationArchive.");
    await archive.assertReady();
    throwIfAborted(signal);
    const operation = await archive.findInvalidation(operationId);
    if (!operation) throw new Error("Invalidation operation not found: " + operationId + ".");
    const identity = await this.#archiveIdentity(signal);
    this.#assertArchiveIdentity(operation.identity, identity, operationId);
    throwIfAborted(signal);
    if (operation.state === "complete") {
      if (
        !operation.result || !("jws" in operation.result) ||
        !operation.eventJwsSha256 ||
        await sha256Hex(new TextEncoder().encode(operation.result.jws)) !==
          operation.eventJwsSha256
      ) {
        throw new FactaError(
          "archive_integrity_error",
          "Invalidation journal failed its integrity check.",
          0,
          { operationId },
        );
      }
      return {
        invalidation: operation.result,
        archive: {
          state: "complete",
          operationId,
          ...(operation.eventJwsSha256 === undefined
            ? {}
            : { eventJwsSha256: operation.eventJwsSha256 }),
        },
      };
    }
    if (operation.result && "jws" in operation.result) {
      return await this.#archiveInvalidationResult(
        operationId,
        operation.targetCodigoGeneracion,
        operation.result,
        archive,
      );
    }
    if (operation.result && !("jws" in operation.result)) {
      throw new FactaError("operation_outcome_unknown", "API confirms invalidation, but did not return the event JWS to archive.", 0, {
        operationId,
        codigoGeneracion: operation.targetCodigoGeneracion,
      });
    }
    const createdAt = Date.parse(operation.createdAt);
    if (!Number.isFinite(createdAt) || this.#nowMs() - createdAt >= 23 * 60 * 60 * 1000) {
      const detail = "The safe recovery window expired; reconcile the document status before acting again.";
      await archive.markInvalidationNeedsAttention(operationId, detail);
      throw new FactaError("operation_outcome_unknown", detail, 0, {
        operationId,
        codigoGeneracion: operation.targetCodigoGeneracion,
      });
    }
    const result = await this.invalidate(operation.targetCodigoGeneracion, operation.request, {
      idempotencyKey: operation.idempotencyKey,
      ...(signal ? { signal } : {}),
    });
    return await this.#archiveInvalidationResult(
      operationId,
      operation.targetCodigoGeneracion,
      result,
      archive,
    );
  }

  async listPendingInvalidations(
    archiveOption?: InvalidationArchive,
  ): Promise<Array<Pick<InvalidationOperation, "id" | "targetCodigoGeneracion" | "createdAt" | "state">>> {
    const archive = archiveOption ?? this.#runtime.invalidationArchive;
    if (!archive) throw new TypeError("listPendingInvalidations requires archive or runtime.invalidationArchive.");
    await archive.assertReady();
    return (await archive.pendingInvalidations()).map(({ id, targetCodigoGeneracion, createdAt, state }) => ({
      id,
      targetCodigoGeneracion,
      createdAt,
      state,
    }));
  }

  async #archiveInvalidationResult(
    operationId: string,
    targetCodigoGeneracion: string,
    result: InvalidationResult,
    archive: InvalidationArchive,
  ): Promise<InvalidationArchiveResult> {
    // The server answers a document's code in lower case once it is indexed; the caller may hold either spelling.
    if (typeof result.codigoGeneracion !== "string" || result.codigoGeneracion.toUpperCase() !== targetCodigoGeneracion.toUpperCase()) {
      const detail = "Invalidation response identifies a different document than the requested one.";
      await archive.markInvalidationNeedsAttention(operationId, detail, result).catch(() => undefined);
      throw new FactaError(
        "internal_error",
        detail,
        502,
        { operationId },
      );
    }
    if (!("jws" in result) || result.jws.length === 0) {
      const detail = "The API already records this invalidation, but its event JWS is unavailable for archiving.";
      await archive.markInvalidationNeedsAttention(operationId, detail, result).catch(() => undefined);
      return { invalidation: result, archive: { state: "needs_attention", operationId, detail } };
    }
    const eventJwsSha256 = await sha256Hex(new TextEncoder().encode(result.jws));
    try {
      await archive.completeInvalidation(operationId, result);
      return { invalidation: result, archive: { state: "complete", operationId, eventJwsSha256 } };
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      await archive.markInvalidationNeedsAttention(operationId, detail, result).catch(() => undefined);
      return { invalidation: result, archive: { state: "needs_attention", operationId, eventJwsSha256, detail } };
    }
  }

  /** Download JSON/PDF bytes or regenerate a ticket PDF without issuing again. */
  async downloadDocument(
    generationCode: string,
    kind: "json" | "pdf" | "ticket" = "json",
    options: CallOptions & DownloadOptions = {},
  ): Promise<DownloadedDocument> {
    if (options.source !== undefined && (options.source !== "managed" || kind === "ticket")) {
      throw new TypeError("source=managed is only valid for JSON/PDF downloads.");
    }
    const paperWidthMm = options.paperWidthMm ?? this.#config.ticketPaperWidthMm;
    if (options.paperWidthMm !== undefined && kind !== "ticket") {
      throw new TypeError("paperWidthMm is only valid when downloading kind=ticket.");
    }
    if (kind === "ticket" && paperWidthMm !== undefined) {
      if (!Number.isInteger(paperWidthMm) || paperWidthMm < 40 || paperWidthMm > 120) {
        throw new TypeError("paperWidthMm must be an integer from 40 through 120 millimeters.");
      }
    }
    if (options.raw !== undefined && kind !== "json") {
      throw new TypeError("raw is only valid when downloading kind=json.");
    }
    const query = new URLSearchParams({ kind });
    if (kind === "json" && options.raw === true) query.set("raw", "true");
    if (options.source === "managed") query.set("source", "managed");
    if (kind === "ticket" && paperWidthMm !== undefined) query.set("paperWidthMm", String(paperWidthMm));
    const downloaded = await this.#request<DownloadedDocument>(
      "GET",
      `/v1/dte/${encodeURIComponent(generationCode)}/file?${query}`,
      undefined,
      options,
      true,
    );
    if (options.source === "managed" && downloaded.storageSource !== "managed") {
      throw new FactaError(downloaded.storageSource === undefined ? "storage_unsupported" : "storage_contract_invalid", "API did not return the explicitly requested managed copy.", 502);
    }
    const { plantilla: appliedTemplate, ...rest } = downloaded;
    return {
      ...rest,
      codigoGeneracion: generationCode,
      kind,
      ...(downloaded.storageSource === undefined ? {} : { storageSource: downloaded.storageSource }),
      ...(kind === "json" && downloaded.jsonFormat !== undefined ? { jsonFormat: downloaded.jsonFormat } : {}),
      ...(kind !== "json" && appliedTemplate !== undefined ? { plantilla: appliedTemplate } : {}),
      ...(kind === "ticket" ? { paperWidthMm: paperWidthMm ?? 80 } : {}),
    };
  }

  /** Submit a previously downloaded PDF once to a caller-supplied printer adapter. */
  print(
    document: DownloadedDocument,
    transport: PrintTransport | undefined = this.#runtime.printTransport,
    options: { signal?: AbortSignal } = {},
  ): Promise<PrintResult> {
    if (!transport) throw new TypeError("print requires transport or runtime.printTransport.");
    return submitPrintJob(document, transport, options);
  }

  /** Inspect the holding area; this does not download document bytes. */
  listHolding(limit = 50): Promise<HoldingPage> {
    return this.#request<HoldingPage>("GET", `/v1/dte/holding?limit=${encodeURIComponent(String(limit))}`);
  }

  // --- Catalogue changes and webhooks (scope `catalog:read`) --------------------------------------

  /**
   * What changed in the company catalogue since revision `since` (0 to start): ids, revisions and
   * who did it, never the content (read the record with `getCustomer` / `getProduct`). Follow `next`
   * while `hasMore`, and send back the `generation` you got. When Facta can no longer continue from
   * your cursor it throws `FactaError` `catalog_cursor_expired` (HTTP 410) and `error.details` carries
   * `reason` (`generation_changed`, `history_pruned`, `cursor_ahead` or `too_many`), `cabeza` and
   * `generacion`: read everything again, then continue from there.
   */
  async listCatalogChanges(options: CatalogChangesOptions = {}): Promise<CatalogChangesPage> {
    const query = new URLSearchParams({ since: String(options.since ?? 0) });
    if (options.generation !== undefined && options.generation !== null) query.set('generacion', options.generation);
    if (options.limit !== undefined) query.set('limite', String(options.limit));
    const payload = await this.#request<unknown>('GET', `/v1/catalog/changes?${query}`, undefined, options.signal ? { signal: options.signal } : {});
    return catalogChangesOf(payload);
  }

  /** Register a webhook. The returned `secret` is shown ONCE: store it to verify deliveries. */
  async createWebhook(input: WebhookInput, options: CallOptions = {}): Promise<WebhookWithSecret> {
    const payload = await this.#request<unknown>('POST', '/v1/webhooks', webhookBody(input, true), options);
    return webhookOf(payload, true);
  }

  /** The key's webhooks (never with their secrets). */
  async listWebhooks(options: CallOptions = {}): Promise<Webhook[]> {
    const payload = await this.#request<unknown>('GET', '/v1/webhooks', undefined, options);
    const rows = isRecord(payload) && Array.isArray(payload['webhooks']) ? payload['webhooks'] : [];
    return rows.map((row) => webhookOf(row, false));
  }

  /** One webhook of this key. */
  async getWebhook(webhookId: string, options: CallOptions = {}): Promise<Webhook> {
    return webhookOf(await this.#request<unknown>('GET', `/v1/webhooks/${encodeURIComponent(requireId(webhookId, 'webhook'))}`, undefined, options), false);
  }

  /** Change a webhook's URL, events, description, or switch it on and off (`active: true` clears a failure shutdown). */
  async updateWebhook(webhookId: string, changes: WebhookChanges, options: CallOptions = {}): Promise<Webhook> {
    return webhookOf(await this.#request<unknown>('PATCH', `/v1/webhooks/${encodeURIComponent(requireId(webhookId, 'webhook'))}`, webhookBody(changes, false), options), false);
  }

  /** Delete a webhook, its secret and whatever it had queued. */
  async deleteWebhook(webhookId: string, options: CallOptions = {}): Promise<void> {
    await this.#request<unknown>('DELETE', `/v1/webhooks/${encodeURIComponent(requireId(webhookId, 'webhook'))}`, undefined, options);
  }

  /** Replace the signing secret. The old one stops verifying at once; the new one is shown ONCE. */
  async rotateWebhookSecret(webhookId: string, options: CallOptions = {}): Promise<WebhookWithSecret> {
    return webhookOf(await this.#request<unknown>('POST', `/v1/webhooks/${encodeURIComponent(requireId(webhookId, 'webhook'))}/rotate-secret`, {}, options), true);
  }

  /** Queue a signed `webhook.test` delivery (it leaves within the next minute). */
  async testWebhook(webhookId: string, options: CallOptions = {}): Promise<{ deliveryId: string; event: 'webhook.test' }> {
    const payload = await this.#request<unknown>('POST', `/v1/webhooks/${encodeURIComponent(requireId(webhookId, 'webhook'))}/test`, {}, options);
    const row = isRecord(payload) ? payload : {};
    return { deliveryId: String(row['entregaId'] ?? ''), event: 'webhook.test' };
  }

  // --- Drafts (scope `draft`; issuing also needs `issue` and the signing password) ---------------

  /**
   * Leave an invoice as a draft for a person of the company to review and issue. Pass the same
   * request as `issue` (plus your own `id` and `reference` if you like). No control number is spent.
   * Repeating the call with the same `idempotencyKey` returns the same draft; a different body under
   * that key is `idempotency_key_reuse`. `drafts_not_ready` (409) means the owner has not opened Facta
   * with their vault since the company began sharing its data key: ask them to open it once.
   */
  async createDraft(input: DraftInput, options: CallOptions = {}): Promise<Draft> {
    assertNonTaxedLines(input);
    assertObservations(input);
    let warningHeader: string | null = null;
    const payload = await this.#request<unknown>("POST", "/v1/drafts", draftBody(input), {
      ...options, onHeaders: (headers) => { warningHeader = headers.get("facta-warning"); },
    });
    return withWarnings(draftOf(payload), warningHeader);
  }

  /**
   * The drafts this key left, newest first, with filters. Follow `next` for more. To follow drafts that
   * changed (instead of re-reading them all), use {@link Facta.listDraftsChangedSince}.
   */
  async listDrafts(options: ListDraftsOptions = {}): Promise<DraftPage> {
    const query = new URLSearchParams();
    if (options.state !== undefined) query.set("estado", options.state);
    if (options.reference !== undefined) query.set("referencia", options.reference);
    if (options.limit !== undefined) query.set("limite", String(options.limit));
    if (options.cursor !== undefined) query.set("cursor", options.cursor);
    const include = draftIncludeParam(options.include);
    if (include !== undefined) query.set("include", include);
    const suffix = query.size === 0 ? "" : `?${query}`;
    return draftPageOf(await this.#request<unknown>("GET", `/v1/drafts${suffix}`, undefined, options.signal ? { signal: options.signal } : {}));
  }

  /** One draft and, when it was issued, the document it became. */
  async getDraft(draftId: string, options: CallOptions = {}): Promise<Draft> {
    return draftOf(await this.#request<unknown>("GET", `/v1/drafts/${encodeURIComponent(requireId(draftId, "draft"))}`, undefined, options));
  }

  /** Follow draft → invoice without knowing the generation code: read a draft by the `idempotencyKey` it was created with. */
  async getDraftByKey(idempotencyKey: string, options: CallOptions = {}): Promise<Draft> {
    return draftOf(await this.#request<unknown>("GET", `/v1/drafts/by-key/${encodeURIComponent(draftKey(idempotencyKey))}`, undefined, options));
  }

  /** Save a new version of a draft that is still pending. `version` is the one you read (`If-Match`). */
  async updateDraft(draftId: string, version: number, input: DraftInput, options: CallOptions = {}): Promise<Draft> {
    assertNonTaxedLines(input);
    assertObservations(input);
    let warningHeader: string | null = null;
    const payload = await this.#request<unknown>("PUT", `/v1/drafts/${encodeURIComponent(requireId(draftId, "draft"))}`, draftBody(input), {
      ...options,
      headers: { "If-Match": String(draftVersion(version)) },
      onHeaders: (headers) => { warningHeader = headers.get("facta-warning"); },
    });
    return withWarnings(draftOf(payload), warningHeader);
  }

  /** Cancel a draft that is still pending and closed. */
  async cancelDraft(draftId: string, options: CallOptions = {}): Promise<Draft> {
    return draftOf(await this.#request<unknown>("DELETE", `/v1/drafts/${encodeURIComponent(requireId(draftId, "draft"))}`, undefined, options));
  }

  /**
   * Issue a draft through the same road as `issue` (needs the `issue` scope and the signing password;
   * spends a control number). `version` is the draft's current version. One door prevents double
   * issuing: `draft_issuing` or `draft_claimed` (409) spent nothing. A Hacienda rejection counts as
   * issued and the draft is not reopened. The result is the one of `issue` plus `borradorId`.
   */
  async issueDraft(draftId: string, version: number, request: DteRequest, options: IssueOptions = {}): Promise<IssueResult & { borradorId: string }> {
    throwIfAborted(options.signal);
    assertNonTaxedLines(request);
    assertObservations(request);
    const { deliver, ...call } = options;
    const resolved = withDelivery(request, deliver);
    const body = { ...resolved, version: draftVersion(version) };
    let warningHeader: string | null = null;
    const result = await this.#request<IssueResult & { borradorId: string }>("POST", `/v1/drafts/${encodeURIComponent(requireId(draftId, "draft"))}/issue`, body, {
      ...call, onHeaders: (headers) => { warningHeader = headers.get("facta-warning"); },
    });
    return withWarnings(await this.#guard(result, []), warningHeader);
  }

  // --- Batch reads (capabilities.batchReads) -----------------------------------------------------

  /**
   * Read the documents of a list of generation codes: ONE call per 100 codes (25 with `include: ["dte"]`),
   * however many documents. The preferred way to follow several documents: it also answers for rejected and
   * not-yet-sealed ones (rows with `motivo` and no seal), which a date range cannot. Codes that do not exist, or
   * that belong to another company or environment, come back in `noEncontrados` (the server does not tell them
   * apart) and never fail the call. Rows keep the order asked and repeats are dropped.
   * `getDocumentStatus` stays the natural call for ONE document.
   *
   * Needs `query` (and `download` with `include: ["dte"]`).
   * @throws FactaError `batch_reads_unsupported` (nothing sent) when the server does not advertise `capabilities.batchReads`.
   */
  async getDocuments(codes: readonly string[], options: { include?: Array<"dte">; signal?: AbortSignal } = {}): Promise<DocumentsBatch> {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const code of codes) {
      if (typeof code !== "string" || !GENERATION_CODE.test(code)) throw new TypeError("Every code must be a generation code (UUID).");
      const key = code.toUpperCase();
      if (!seen.has(key)) { seen.add(key); unique.push(code); }
    }
    const withDte = options.include?.includes("dte") === true;
    if (unique.length === 0) return { documentos: [], noEncontrados: [] };
    await this.#requireBatchReads(options.signal);
    const perCall = withDte ? ENRICH_DOCUMENTS_WITH_DTE_PER_CALL : ENRICH_DOCUMENTS_PER_CALL;
    const documentos: DocumentRow[] = [];
    const noEncontrados: string[] = [];
    for (let start = 0; start < unique.length; start += perCall) {
      throwIfAborted(options.signal);
      const chunk = await this.#documentsChunk(unique.slice(start, start + perCall), withDte, options.signal);
      documentos.push(...chunk.documentos);
      noEncontrados.push(...chunk.noEncontrados);
    }
    if (withDte) await this.#completeRows(documentos as ListedDte[]);
    return { documentos, noEncontrados };
  }

  async #documentsChunk(codes: string[], withDte: boolean, signal?: AbortSignal, onHeaders?: (headers: Headers) => void): Promise<DocumentsBatch> {
    const query = new URLSearchParams({ codigos: codes.join(",") });
    if (withDte) query.set("include", "dte");
    const page = await this.#request<unknown>("GET", `/v1/dte?${query}`, undefined, { ...(signal ? { signal } : {}), ...(onHeaders ? { onHeaders } : {}) });
    if (!isRecord(page) || !Array.isArray(page.documentos)) {
      throw new FactaError("internal_error", "La respuesta de documentos por lista no tiene la forma esperada.", 502);
    }
    return {
      documentos: page.documentos as DocumentRow[],
      noEncontrados: Array.isArray(page.noEncontrados) ? page.noEncontrados.filter((code): code is string => typeof code === "string") : [],
    };
  }

  /**
   * The drafts of this key that changed since a checkpoint (a state change, a new version or the issue; a
   * draft a person holds open in the app does not count until released). The preferred way to follow drafts:
   * a fixed number of calls per cycle, whatever the number of drafts. The first checkpoint is an ISO 8601
   * instant; afterwards store `checkpoint` and pass it back. While `hasMore`, continue with `next`.
   * {@link Facta.draftChanges} does that loop. `include: ["dte"]` attaches each issued draft's Archivo DTE
   * (needs `download`; 25 per page), so no `getDocumentStatus` or file call follows.
   *
   * Needs the `draft` scope. @throws FactaError `batch_reads_unsupported` when the server lacks `capabilities.batchReads`.
   */
  async listDraftsChangedSince(checkpoint: string, options: ListDraftsChangedOptions = {}): Promise<DraftChangesPage> {
    await this.#requireBatchReads(options.signal);
    return this.#draftChangesPage(checkpoint, options);
  }

  async #draftChangesPage(checkpoint: string, options: ListDraftsChangedOptions, onHeaders?: (headers: Headers) => void): Promise<DraftChangesPage> {
    if (typeof checkpoint !== "string" || checkpoint.trim() === "") throw new TypeError("checkpoint is an ISO 8601 instant or the `checkpoint` / `next` of the previous page.");
    const query = new URLSearchParams({ cambiadosDesde: checkpoint });
    if (options.limit !== undefined) query.set("limite", String(options.limit));
    const include = draftIncludeParam(options.include);
    if (include !== undefined) query.set("include", include);
    return draftChangesPageOf(await this.#request<unknown>("GET", `/v1/drafts?${query}`, undefined, {
      ...(options.signal ? { signal: options.signal } : {}), ...(onHeaders ? { onHeaders } : {}),
    }));
  }

  /**
   * Read drafts of this key by id: ONE call per 100 ids (50 with `include: ["contenido"]`, 25 with `["dte"]`).
   * Unlike the changed-since read it returns a draft a person holds open with its real state. An id that does not
   * exist or belongs to another key goes to `noEncontrados`, never an error. Needs `draft` (+ `download` with `dte`).
   * `getDraft` stays the natural call for ONE draft.
   * @throws FactaError `batch_reads_unsupported` without `capabilities.batchReads`.
   */
  async getDrafts(ids: readonly string[], options: { include?: readonly DraftInclude[]; signal?: AbortSignal } = {}): Promise<DraftsBatch> {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new TypeError("Every id must be a draft id (UUID).");
      const key = id.toLowerCase();
      if (!seen.has(key)) { seen.add(key); unique.push(key); }
    }
    if (unique.length === 0) return { drafts: [], noEncontrados: [] };
    await this.#requireBatchReads(options.signal);
    const perCall = draftIdsPerCall(options.include);
    const drafts: Draft[] = [];
    const noEncontrados: string[] = [];
    for (let start = 0; start < unique.length; start += perCall) {
      throwIfAborted(options.signal);
      const chunk = await this.#draftsChunk(unique.slice(start, start + perCall), options.include, options.signal);
      drafts.push(...chunk.drafts);
      noEncontrados.push(...chunk.noEncontrados);
    }
    return { drafts, noEncontrados };
  }

  async #draftsChunk(ids: string[], include: readonly DraftInclude[] | undefined, signal?: AbortSignal, onHeaders?: (headers: Headers) => void): Promise<DraftsBatch> {
    const query = new URLSearchParams({ ids: ids.join(",") });
    const param = draftIncludeParam(include);
    if (param !== undefined) query.set("include", param);
    return draftsBatchOf(await this.#request<unknown>("GET", `/v1/drafts?${query}`, undefined, { ...(signal ? { signal } : {}), ...(onHeaders ? { onHeaders } : {}) }));
  }

  /** Every page of `listDraftsChangedSince` from a checkpoint; store the `checkpoint` of the last page you handled. */
  async *draftChanges(checkpoint: string, options: ListDraftsChangedOptions = {}): AsyncGenerator<DraftChangesPage, void, void> {
    let from = checkpoint;
    for (;;) {
      throwIfAborted(options.signal);
      const page = await this.listDraftsChangedSince(from, options);
      yield page;
      if (!page.hasMore || page.next === null) return;
      from = page.next;
    }
  }

  /**
   * Tell Facta that you stored the JSON of several sealed documents: ONE call per 100 documents, each judged
   * exactly like {@link Facta.confirmDocumentStorage}. One failing item (`not_found`, `storage_hash_mismatch`…)
   * does not stop the others: read each result's `ok`. Idempotent per item. Needs the `issue` scope.
   *
   * @throws FactaError `batch_reads_unsupported` (nothing sent) without `capabilities.batchReads`.
   */
  async confirmStorage(items: readonly StorageConfirmationItem[], options: CallOptions = {}): Promise<StorageConfirmationsBatch> {
    if (!Array.isArray(items) || items.length === 0) throw new TypeError("Give at least one document to confirm.");
    const bodies: Array<{ codigoGeneracion: string; donde: string; sha256: string }> = [];
    for (const item of items) {
      if (typeof item?.generationCode !== "string" || !GENERATION_CODE.test(item.generationCode)) throw new TypeError("generationCode must be a UUID.");
      bodies.push({ codigoGeneracion: item.generationCode, ...(await confirmationBody(item)) });
    }
    await this.#requireBatchReads(options.signal);
    const results: StorageConfirmationsBatch["results"] = [];
    for (let start = 0; start < bodies.length; start += 100) {
      throwIfAborted(options.signal);
      const chunk = bodies.slice(start, start + 100);
      const value = await this.#request<unknown>("POST", "/v1/dte/storage-confirmations", { confirmaciones: chunk }, options);
      const parsed = storageConfirmationResultsOf(value, chunk.length);
      if (parsed === null) throw new FactaError("storage_contract_invalid", "API returned an invalid batch storage-confirmation response.", 502);
      results.push(...parsed);
    }
    const confirmed = results.filter((r) => r.ok).length;
    return { results, confirmed, failed: results.length - confirmed };
  }

  // --- Billing events (capabilities.billingEvents) -----------------------------------------------

  /**
   * One page of the company's billing events (ids and states, 30 days kept) from a cursor, for a receiver that
   * was down or never registered a webhook. Store `next` ONLY after your handler durably processed the page.
   * Delivery is at least once: dedupe on `eventId`. Pass events to {@link Facta.processEvents} to read their
   * documents in batches.
   *
   * @throws EventCursorExpiredError (`event_cursor_expired`, HTTP 410) when `since` is older than what Facta
   * keeps: list your documents again and continue from `error.head`.
   * @throws FactaError `billing_events_unsupported` (nothing sent) without `capabilities.billingEvents`.
   */
  async listEvents(options: ListEventsOptions = {}): Promise<EventPage> {
    const query = eventsQuery(options);
    const capabilities = await this.#statusCapabilities(options.signal);
    const version = capabilities["billingEvents"];
    if (typeof version !== "number" || version < 1) {
      throw new FactaError("billing_events_unsupported", "This API server does not advertise capabilities.billingEvents.", 501);
    }
    try {
      return eventPageOf(await this.#request<unknown>("GET", `/v1/events${query.size ? `?${query}` : ""}`, undefined, options.signal ? { signal: options.signal } : {}));
    } catch (cause) {
      if (cause instanceof FactaError && cause.code === "event_cursor_expired") throw new EventCursorExpiredError(cause.message, cause.status, cause.details);
      throw cause;
    }
  }

  /**
   * Read the documents and drafts behind a group of events, in batches: one `GET /v1/dte?codigos=` per 100
   * document codes and one drafts read per group, never one request per event. Returns one outcome per event,
   * in order; the event is never masked by a failed read (`enrichment` says `ok`, `disabled`, `unavailable` or
   * `retryable`). `enrich: false` makes no request. The data is the latest state, not the state at the event's time.
   */
  enrichEvents(events: readonly BillingEvent[], options: EnrichOptions = {}): Promise<EventOutcome[]> {
    return enrichBillingEvents(events, this.#enrichPorts(options), options);
  }

  /**
   * Enrich a group of events (by default, in batches) and hand each outcome to `onEvent` IN ORDER, awaiting each
   * one. Checkpoint your cursor only after `onEvent` resolved: a throw stops the loop and nothing after it ran.
   * Typical catch-up: `const page = await facta.listEvents({ since }); await facta.processEvents(page.events, { onEvent }); save(page.next)`.
   */
  async processEvents(events: readonly BillingEvent[], options: EnrichOptions & { onEvent?: (outcome: EventOutcome) => void | Promise<void> } = {}): Promise<EventOutcome[]> {
    const outcomes = await this.enrichEvents(events, options);
    if (options.onEvent !== undefined) for (const outcome of outcomes) await options.onEvent(outcome);
    return outcomes;
  }

  /**
   * Verify a webhook delivery FIRST (signature over the raw body, tolerance, replay), then dispatch it: a billing
   * event becomes an `EventOutcome` (enriched by default with one batched read, `enrich: false` for none);
   * anything else (catalogue events, `webhook.test`) comes back as `kind: "other"` with the verified delivery.
   * Never throws for a bad delivery: answer 400 when `ok` is false. If `onEvent` throws, so does this method:
   * answer 5xx so Facta retries, and dedupe on `eventId` (delivery is at least once). One delivery is one event, so
   * enrichment here costs one read per delivery; with a high event volume prefer `enrich: false`, or poll
   * `listEvents` and `processEvents` to enrich groups.
   */
  async handleWebhook(
    rawBody: string | Uint8Array | ArrayBuffer,
    signatureHeader: string | null | undefined,
    secret: string,
    options: HandleWebhookOptions = {},
  ): Promise<HandledWebhook> {
    const { onEvent, replayStore, nowSeconds, toleranceSeconds, ...enrich } = options;
    const verified = await verifyWebhook({
      secret, header: signatureHeader, body: rawBody,
      ...(replayStore ? { replayStore } : {}), ...(nowSeconds !== undefined ? { nowSeconds } : {}), ...(toleranceSeconds !== undefined ? { toleranceSeconds } : {}),
    });
    if (!verified.ok) return { ok: false, reason: verified.reason };
    const event = parseBillingEvent(verified.delivery);
    if (event === null) {
      const handled: HandledWebhook = { ok: true, kind: "other", delivery: verified.delivery };
      if (onEvent !== undefined) await onEvent(handled);
      return handled;
    }
    const [outcome] = await this.enrichEvents([event], enrich);
    const handled: HandledWebhook = { ok: true, kind: "billing", outcome: outcome! };
    if (onEvent !== undefined) await onEvent(handled);
    return handled;
  }

  /**
   * Follow billing events live over the WebSocket hint channel, with an authoritative catch-up from YOUR cursor.
   *
   * The socket only says «something changed»; the authoritative data is `GET /v1/events`, read on every connect,
   * 15 minutes apart even when the socket looks healthy, and after each hint (debounced). The cursor is saved with
   * `cursorStore.set` only after `onEvent` succeeded for the page, so a lost hint or a crash replays, never skips:
   * delivery is at least once, dedupe on `eventId`. Reconnects use a fresh ticket and jittered backoff (1 to 60 s,
   * `Retry-After` honoured); it stops, and reports through `onError` and `stopped`, on 401/403, `access_revoked`,
   * an expired cursor or an unsupported server. `enrich` (default true) reads documents and drafts in batches;
   * `enrich: false` makes no extra request.
   *
   * **Server-side only.** The ticket is a bearer secret and your API key never belongs in a browser: never forward a
   * ticket, or this subscription, to a client. Needs a `WebSocket` (Node 22+, Deno, Bun) or `options.webSocket`.
   *
   * @throws FactaError `event_stream_unsupported` / `billing_events_unsupported` (nothing opened) when the server
   * does not advertise `capabilities.billingEventStream` / `billingEvents`.
   */
  async subscribeEvents(options: SubscribeEventsOptions): Promise<EventSubscription> {
    if (typeof options?.onEvent !== "function") throw new TypeError("subscribeEvents requires onEvent.");
    if (typeof options.cursorStore?.get !== "function" || typeof options.cursorStore.set !== "function") throw new TypeError("subscribeEvents requires a cursorStore with get and set.");
    const factory: EventSocketFactory | undefined = options.webSocket ?? (typeof WebSocket === "function"
      ? (url, protocols) => new WebSocket(url, protocols) as unknown as EventSocket
      : undefined);
    if (factory === undefined) throw new TypeError("No WebSocket available: pass options.webSocket (for example from the `ws` package).");
    const capabilities = await this.#statusCapabilities(options.signal);
    const events = capabilities["billingEvents"];
    if (typeof events !== "number" || events < 1) throw new FactaError("billing_events_unsupported", "This API server does not advertise capabilities.billingEvents.", 501);
    const stream = capabilities["billingEventStream"];
    if (typeof stream !== "number" || stream < 1) throw new FactaError("event_stream_unsupported", "This API server does not advertise capabilities.billingEventStream; use listEvents or a webhook.", 501);
    const enrich: EnrichOptions = {
      ...(options.enrich !== undefined ? { enrich: options.enrich } : {}),
      ...(options.includeDte !== undefined ? { includeDte: options.includeDte } : {}),
    };
    return runEventStream({
      ticket: (filters, signal) => withRetryAfter((onHeaders) => this.#eventTicket(filters, signal, onHeaders)),
      list: (listOptions) => this.listEvents(listOptions),
      process: async (batch, deliver) => {
        await this.processEvents(batch, { ...enrich, onEvent: deliver });
      },
    }, factory, options);
  }

  async #eventTicket(filters: NonNullable<SubscribeEventsOptions["filters"]>, signal: AbortSignal, onHeaders: (headers: Headers) => void): Promise<EventTicket> {
    const body: Record<string, unknown> = {};
    if (filters.events?.length) body["eventos"] = [...filters.events];
    if (filters.tiposDte?.length) body["tiposDte"] = [...filters.tiposDte];
    if (filters.origins?.length) body["origenes"] = [...filters.origins];
    if (filters.includeDrafts !== undefined) body["incluirBorradores"] = filters.includeDrafts;
    const value = await this.#request<unknown>("POST", "/v1/events/ticket", body, { signal, onHeaders });
    if (!isRecord(value) || typeof value.ticket !== "string" || typeof value.url !== "string" || !/^wss?:\/\//.test(value.url)) {
      throw new FactaError("internal_error", "La respuesta del ticket de eventos no tiene la forma esperada.", 502);
    }
    return { ticket: value.ticket, url: value.url, head: typeof value.head === "string" ? value.head : null };
  }

  /** `GET /v1/status` capabilities, cached for this client (a transient failure is not cached). */
  #statusCaps: Promise<Record<string, unknown>> | undefined = undefined;
  async #statusCapabilities(signal?: AbortSignal): Promise<Record<string, unknown>> {
    this.#statusCaps ??= this.status(signal ? { signal } : {}).then((status) => isRecord(status) && isRecord(status.capabilities) ? status.capabilities : {});
    try {
      return await this.#statusCaps;
    } catch (cause) {
      this.#statusCaps = undefined;
      throw cause;
    }
  }

  async #requireBatchReads(signal?: AbortSignal): Promise<void> {
    if ((await this.#statusCapabilities(signal))["batchReads"] !== true) {
      throw new FactaError("batch_reads_unsupported", "This API server does not advertise capabilities.batchReads.", 501);
    }
  }

  #enrichPorts(options: EnrichOptions): EnrichPorts {
    const signal = options.signal;
    return {
      supported: async () => (await this.#statusCapabilities(signal))["batchReads"] === true,
      documents: (codes, includeDte) => withRetryAfter((onHeaders) => this.#documentsChunk(codes, includeDte, signal, onHeaders)),
      drafts: (ids, includeDte) => withRetryAfter((onHeaders) => this.#draftsChunk(ids, includeDte ? ["dte"] : undefined, signal, onHeaders)),
      now: () => new Date(),
      random: () => Math.random(),
    };
  }

  /** Fetch the server's published OpenAPI JSON contract. */
  getContract(): Promise<unknown> { return this.#request("GET", "/v1/openapi.json"); }

  async #request<T>(
    method: string,
    path: string,
    body?: unknown,
    options: RequestOptions = {},
    binary = false,
  ): Promise<T> {
    throwIfAborted(options.signal);
    const headers: Record<string, string> = { "X-Facta-Key": this.#apiKey };
    // Sent ONLY where it is needed. A password that rides along on every
    // request is a password in every proxy log the request passes through.
    if (this.#signKey !== null && method === "POST" && (SIGNING_PATHS.has(path) || SIGNING_EVENT_PATH.test(path) || SIGNING_DRAFT_PATH.test(path) || SIGNING_RETRY_PATH.test(path))) {
      headers["X-Facta-Sign-Key"] = this.#signKey;
    }
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (options.headers !== undefined) Object.assign(headers, options.headers);
    // A debugging aid: asked for per client or per call, never by default.
    const timings = options.debug?.timings ?? this.#debug.timings ?? false;
    if (timings) headers[DEBUG_HEADER] = DEBUG_TIMINGS;
    const region = await this.region();
    if (region !== null) headers["x-region"] = region;
    throwIfAborted(options.signal);
    // Minted ONCE, outside the retry loop. Regenerating it per attempt is
    // exactly the failure this header prevents.
    if (method === "POST") {
      headers["Idempotency-Key"] = options.idempotencyKey ?? newIdempotencyKey();
      if (options.fingerprint !== undefined && FINGERPRINT_PATHS.has(path)) headers[FINGERPRINT_HEADER] = options.fingerprint;
    }

    let lastError: FactaError | null = null;
    for (let attempt = 0; attempt <= this.#maxRetries; attempt++) {
      throwIfAborted(options.signal);
      if (attempt > 0) {
        // The server's own `retryAfterSeconds` (503 and retry_in_progress carry it) wins over our backoff, capped.
        const asked = lastError?.retryAfterSeconds ?? null;
        const backoff = Math.min(250 * 2 ** (attempt - 1), 4_000);
        await sleep(asked === null ? backoff : Math.max(backoff, Math.min(asked, 15) * 1000), options.signal);
      }
      throwIfAborted(options.signal);
      try {
        return await this.#attempt<T>(method, path, headers, body, binary, options.signal, timings, this.#timeoutMs, options.onHeaders);
      } catch (cause) {
        if (!(cause instanceof FactaError) || !RETRYABLE.has(cause.code)) throw cause;
        // Signed but not transmitted: the key is bound to that document and replays this same 503.
        // Another attempt changes nothing; the caller finishes it with `retryDocument`.
        if (cause.signedNotTransmitted !== null) throw cause;
        lastError = cause;
      }
    }
    throw lastError;
  }

  async #attempt<T>(
    method: string,
    path: string,
    headers: Record<string, string>,
    body: unknown,
    binary: boolean,
    signal?: AbortSignal,
    timings = false,
    timeoutMs = this.#timeoutMs,
    onHeaders?: (headers: Headers) => void,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) {
      controller.abort();
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      throw cancelled();
    }
    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method,
        headers,
        signal: controller.signal,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      clearTimeout(timer); signal?.removeEventListener("abort", abort);
      if (signal?.aborted) throw cancelled();
      throw new FactaError(
        "network_error",
        "Could not reach the Facta API; check connectivity and service status.",
        0,
      );
    }
    onHeaders?.(response.headers);
    const served = response.headers.get("x-sb-edge-region");
    if (served !== null && REGION_PATTERN.test(served)) this.#servedRegion = served;

    if (binary) {
      try {
        if (!response.ok) return await this.#parseError(response);
        const storageSource = response.headers.get("x-facta-storage-source");
        const jsonFormat = response.headers.get("x-facta-json-format");
        const plantilla = response.headers.get("x-facta-plantilla");
        return {
          bytes: new Uint8Array(await response.arrayBuffer()),
          contentType: response.headers.get("content-type") ?? "application/octet-stream",
          filename: response.headers.get("content-disposition")?.match(/filename="?([^";]+)\"?/)?.[1] ?? null,
          ...(isStorageSource(storageSource) ? { storageSource } : {}),
          ...(jsonFormat === "archivo-dte" || jsonFormat === "raw" ? { jsonFormat } : {}),
          ...(plantilla !== null && TEMPLATE_TAG.test(plantilla) ? { plantilla } : {}),
        } as T;
      } finally {
        clearTimeout(timer); signal?.removeEventListener("abort", abort);
      }
    }

    let text: string;
    try { text = await response.text(); } finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
    let payload: unknown = null;
    try {
      payload = text === "" ? null : JSON.parse(text);
    } catch {
      throw new FactaError(
        "internal_error",
        `API response was not valid JSON (HTTP ${response.status}).`,
        response.status,
      );
    }

    if (response.ok || response.status === 202) {
      if (timings && isRecord(payload)) {
        // The body's own `debug` wins; the `Server-Timing` header is the fallback.
        const debug = debugFromBody(payload.debug) ?? debugFromServerTiming(response.headers.get("server-timing"));
        if (debug === null) delete payload.debug; else payload.debug = debug;
      } else if (isRecord(payload)) {
        // Not asked for: never hand a debug member to the caller.
        delete payload.debug;
      }
      if (isRecord(payload) && (payload.estado === "sellado" || payload.estado === "contingencia") && "storage" in payload &&
        (!isManagedStorageReceipt(payload.storage) || payload.storage.environment !== this.#environment() ||
          typeof payload.codigoGeneracion !== "string" || payload.storage.operationId.toUpperCase() !== payload.codigoGeneracion.toUpperCase())) {
        delete payload.storage;
        payload.storageErrorCode = "storage_contract_invalid";
      }
      if (isRecord(payload) && isManagedStorageReceipt(payload.storage)) {
        const receipt = payload.storage;
        for (const kind of ["json", "pdf"] as const) {
          const bytes = kind === "json" && typeof payload.archivoJson === "string" ? new TextEncoder().encode(payload.archivoJson)
            : kind === "pdf" && typeof payload.representacionGrafica === "string" ? (() => { try { return base64Bytes(payload.representacionGrafica as string); } catch { return null; } })() : null;
          if (bytes && receipt[kind].state === "stored" && (receipt[kind].bytes !== bytes.byteLength || receipt[kind].sha256 !== await sha256Hex(bytes))) {
            delete payload.storage;
            payload.storageErrorCode = "storage_contract_invalid";
            break;
          }
        }
      }
      return payload as T;
    }

    return await this.#parseError(response, payload);
  }

  async #parseError(response: Response, payload?: unknown): Promise<never> {
    const value = payload ?? await response.json().catch(() => null);
    const error = (value as { error?: { code?: string; message?: string; details?: unknown } })?.error;
    const guidance = error?.code === "catalog_write_disabled" || error?.code === "catalog_encrypted"
      ? CATALOG_WRITE_MESSAGES[error.code]
      : undefined;
    const message = guidance ?? (typeof error?.message === "string" ? error.message : `HTTP ${response.status}`);
    throw new FactaError(
      (error?.code ?? "internal_error") as FactaErrorCode,
      redactErrorValue(message, this.#secrets) as string,
      response.status,
      redactErrorValue(error?.details, this.#secrets),
    );
  }
}

/** The `If-Match` value for a revision: the API's ETag is the quoted revision (`"7"`). */
function ifMatchHeader(value: string | number): string {
  const text = String(value).trim();
  if (text === '*') return text;
  const bare = text.replace(/^W\//, '').replace(/^"(.*)"$/, '$1');
  if (!/^\d+$/.test(bare)) throw new TypeError('ifMatch must be the revision number read from the record (for example 7).');
  return `"${bare}"`;
}

/** The catalogue revision of a record, from `Facta-Catalog-Revision` or the ETag (shared catalogue only). */
function catalogRevisionOf(headers: Headers): number | null {
  const raw = headers.get('facta-catalog-revision') ?? headers.get('etag');
  const match = raw === null ? null : /(\d+)/.exec(raw);
  return match === null ? null : Number(match[1]);
}

function withRevision<T extends { id: string }>(record: T, revision: number | null): T {
  return revision === null ? record : { ...record, revision };
}

/** Both spellings on a record read through the API; the path says what kind it is. */
function normalizeRecord<T extends { id: string }>(path: string, row: T): T {
  return path.startsWith('/v1/customers') ? normalizeCustomer(row) : normalizeProduct(row);
}

/** Reads the `Retry-After` header of a failed attempt into the error's `details.retryAfterSeconds`, so retry logic can honour it. */
async function withRetryAfter<T>(run: (onHeaders: (headers: Headers) => void) => Promise<T>): Promise<T> {
  let seconds: number | null = null;
  try {
    return await run((headers) => {
      const value = Number(headers.get("retry-after"));
      seconds = Number.isFinite(value) && value > 0 ? value : null;
    });
  } catch (cause) {
    if (cause instanceof FactaError && seconds !== null && cause.retryAfterSeconds === null) {
      throw new FactaError(cause.code, cause.message, cause.status, { ...(isRecord(cause.details) ? cause.details : {}), retryAfterSeconds: seconds });
    }
    throw cause;
  }
}

/** Options of `handleWebhook`: the enrichment ones plus the verifier's. */
export interface HandleWebhookOptions extends Omit<EnrichOptions, "signal"> {
  /** Runs after verification and enrichment, with the result you are about to return. Throw to make Facta retry the delivery. */
  onEvent?: (handled: Extract<HandledWebhook, { ok: true }>) => void | Promise<void>;
  /** Refuses a `deliveryId` seen before. For more than one process back it with a database. */
  replayStore?: WebhookReplayStore;
  nowSeconds?: number;
  toleranceSeconds?: number;
  signal?: AbortSignal;
}

/** What `handleWebhook` returns. `ok: false` means the delivery was NOT verified: answer 400 and do not trust the body. */
export type HandledWebhook =
  | { ok: false; reason: WebhookVerifyFailure }
  | { ok: true; kind: "billing"; outcome: EventOutcome }
  | { ok: true; kind: "other"; delivery: WebhookDelivery };
