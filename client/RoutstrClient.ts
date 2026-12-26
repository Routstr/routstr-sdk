import { getTokenMetadata } from "@cashu/cashu-ts";
import { eligibleForMode } from "./EnclavaTrust";
import type { EnclavaMode, EnclavaOptions, EnclavaTransport } from "./EnclavaTrust";
import { EnclavaNotEligibleError, isEnclavaPrewriteError } from "./EnclavaErrors";
import { proofBackoffMs } from "./enclavaProofBackoff";
import {
  guardedProviderFetch,
  ambientProviderFetch,
  ProviderDeadlineError,
  ProviderPrewriteError,
  isProviderDeadlineError,
  isProviderPrewriteError,
  type ProviderFetch,
} from "./ProviderFetch";
import { copyAttestationMetadata, setAttestationMetadata, usageAttestationMetadata, type AttestationMetadata } from "./attestationMetadata";
import { readAfterWalletSends } from "../wallet/walletSendQueue";
import { FundingCallers, throwIfFundingAborted } from "../wallet/fundingCancellation";
import { awaitWithAbort } from "./abortable";
import { retryAfterDeadline } from "../utils/retryAfter";
import { excludeRejectedMint, mintExclusions, type MintExclusions } from "../wallet/mintExclusions";
import { providerKey } from "../utils/providerKey";
import { beginRequestLifecycle, shouldTrackRequestLifecycle, type RequestLifecycleContext, type RequestLifecycleDriver } from "../storage/requestLifecycle";
/**
 * RoutstrClient - Main API client for Routstr
 *
 * Orchestrates:
 * - Token spending via CashuSpender
 * - API requests with authentication
 * - Streaming response processing
 * - Provider failover via ProviderManager
 * - Error handling and refunds
 *
 * Extracted from utils/apiUtils.ts
 */

import type { SdkLogger, TopUpResult, FundingUnavailableReason } from "../core/types";
import type { Model } from "../core/types";
import { consoleLogger } from "../core/types";
import { redactCredentials } from "../core/redact";
import { markError, matchesError } from "../core/errorBrand";
import type {
  RecoveryCredential,
  WalletAdapter,
  StorageAdapter,
} from "../wallet/interfaces";
import type { DiscoveryAdapter } from "../discovery/interfaces";
import { describeProviderReachability } from "../discovery/providerReachability";
import { safeUrl } from "../storage/requestLifecycle/privacy";
import type { UsageTrackingDriver } from "../storage/usageTracking";
import type { SdkStore } from "../storage/store";
import { CashuSpender } from "../wallet/CashuSpender";
import { BalanceManager, type PlannedTopUpOptions, ProviderTopUpUnresolvedError, isProviderTopUpUnresolvedError } from "../wallet/BalanceManager";
import type { FundingLeg } from "../wallet/fundingPlan";
import { LightningFunding } from "../wallet/LightningFunding";
import {
  MIN_DEPOSIT_SATS,
  PROPORTIONAL_TOPUP_POLICY,
  PROACTIVE_TOPUP_MIN_FRACTION,
  REACTIVE_TOPUP_POLICY,
  TOPUP_MARGIN,
  validFeeCap,
  type LightningSizingRequest,
} from "../wallet/topupSizing";
import { ProviderManager, completionCapFromBody } from "./ProviderManager";
import { MODEL_PATH_HEADER, canonicalModelPath, modelPathCandidateKey, selectorModelId } from "../utils/modelPaths";
import type { ModelPathLimits, ModelPathSatsPricing } from "../utils/modelPaths";
import {
  ProviderError,
  FailoverError,
  InsufficientBalanceError,
  toInsufficientBalanceError,
  isInsufficientBalanceError,
  ProviderMintBalanceError,
  isProviderMintBalanceError,
  TokenAlreadySpentError,
  MintError,
  InvalidTokenError,
  UntrustedMintError,
  CashuRedemptionError,
  TokenConsumedError,
  CoreInternalError,
} from "../core/errors";
import type { UpstreamEnvelope } from "../core/errors";
import {
  parseCoreError,
  CoreErrorCode,
  CoreErrorType,
  isInvalidTokenError,
  isUntrustedMintError,
  isCashuRedemptionError,
  isTokenConsumedError,
  isCoreInternalError,
  isHandledRedemptionError,
  isUpstreamRequestError,
  isUnknownPathError,
  isNodeAccountError,
  isProviderMintUnavailable,
  shouldFailoverToAnotherMint,
  shouldPurgeStoredCredential,
  type ParsedCoreError,
} from "../core/errorTypes";
import {
  canonicalIdForModel,
  canonicalizeModelId,
} from "../core/modelMappings";
import {
  getAvailableBalanceInSats,
  getBalanceInSats,
  isNetworkErrorCode,
  isNetworkErrorMessage,
  isTransientSocketErrorCode,
  isTransientSocketErrorMessage,
} from "../wallet/tokenUtils";
import { persistApiKeyBalance } from "../wallet/apiKeyBalance";
import { getDefaultSdkStore, getDefaultUsageTrackingDriver } from "../storage";
import {
  extractResponseId,
  extractUsageFromResponseBody,
  extractUsageFromResponseHeaders,
  type UsageTrackingData,
} from "./usage";
import { inspectSSEWebStream, isEventStreamContentType } from "./sse";
import { createDeadlineHandle, withProgress, type InferenceDeadlines } from "./deadlines";
import type {
  ConfidentialFetchParams,
  ConfidentialRequestOptions,
} from "./confidential/transport";
import type { ConfidentialOffer } from "./confidential/offer";
import { reservationUsageMsats, type ConfidentialPriceEntry } from "./confidential/rates";
import { chooseImageVariant } from "./confidential/imagePlan";
import {
  confidentialErrorCode,
  confidentialFailoverError,
  mayHaveReachedProvider,
} from "./confidential/errors";
import { confidentialKind } from "./confidential/endpoints";
import {
  isTinfoilModel,
  getTinfoilUpstreamModelId,
  prepareTinfoilClient,
  fetchTinfoilPreservingPlaintextErrors,
} from "./TinfoilSecure";
import { applyTinfoilReasoningEffort } from "./TinfoilReasoning";
import { applyAttemptReasoningReplay } from "./ReasoningReplay";
import { isOpenAiJsonBodyPath } from "../utils/openAiEndpoints";

/**
 * RoutstrClient is the main SDK entry point
 */
export type AlertLevel = "max" | "min";
/**
 * @deprecated The client always settles with API keys. The `"xcashu"`
 * per-request mode was removed; the alias remains so existing call sites
 * still typecheck while they drop the argument.
 */
export type RoutstrClientMode = "apikeys";
export type DebugLevel = "DEBUG" | "WARN" | "ERROR";

// Inference headers the caller intends the provider to see. Payment and
// attribution credentials are handled separately and never copied from here.
//
// `session_id`, `session-id` and `x-session-id` are distinct header names that
// several clients all use for the same affinity hint. They are forwarded as
// separate headers on purpose: the caller chose the spelling, and the node
// reads them in its own precedence order (routstrd ranks `x-session-id` first).
// Collapsing aliases here would silently overrule that order.
const FORWARDED_INFERENCE_HEADERS = new Set([
  "anthropic-beta",
  "x-session-id",
  "session-id",
  "session_id",
  "x-session-affinity",
  "x-opencode-session",
  "x-client-request-id",
]);

/**
 * Is this a value the runtime and a node will both accept as a header?
 *
 * Values are copied from caller input, so an `x-session-id` can contain
 * anything. Passing a non-Latin-1 value to `fetch` throws `TypeError: Cannot
 * convert argument to a ByteString`, and NUL/CR/LF throw "invalid header
 * value". Neither is a network error, so they would escape the failover path
 * and surface as a raw transport failure for a request that succeeded before
 * these headers were forwarded. Dropping the hint is the graceful outcome: the
 * request is valid without it, and the value is untrustworthy anyway.
 *
 * Exactly what the transport rejects — not a stricter charset — so a caller
 * hint that would have been sent is never silently discarded, and an empty
 * value is dropped because it carries no affinity. Header *names* need no
 * check: the allowlist above is all ASCII.
 */
const isForwardableHeaderValue = (value: string): boolean =>
  value.length > 0 &&
  /^[\u0000-\u00ff]*$/.test(value) &&
  !/[\u0000\u000a\u000d]/.test(value);

/**
 * Same-provider attempts allowed for safe HTTP methods after a transient
 * socket failure, before failing over to the next provider.
 *
 * One is enough for the failure mode this covers: a provider that closed an
 * idle keep-alive connection at the same moment we wrote to it answers the
 * re-sent request immediately when it arrives on a fresh connection. More than
 * one retry only lengthens the client-visible stall, so the budget is per
 * provider, not per request: after a failover the new provider starts with a
 * fresh budget (see `networkRetryCount` reset in `_handleErrorResponse`).
 */
const MAX_NETWORK_RETRIES_PER_PROVIDER = 1;

/**
 * Same-provider mint rotations allowed when the pre-dispatch balance probe
 * reports that a freshly funded bootstrap token's mint could not be redeemed
 * (rate-limited or unreachable). Each rotation restores the rejected token to
 * the wallet and excludes its mint, so a bounded budget only stops a wallet
 * with several failing mints from depositing forever.
 */
const MAX_BOOTSTRAP_MINT_ROTATIONS = 2;

/** Never put spendable credentials (including even a prefix) in SDK logs. */
const REDACTED_CREDENTIAL = "[REDACTED]";

/** This provider cannot be used without replacing its only refund credential. */
export class RefundPendingKeyError extends Error {
  constructor(baseUrl: string) {
    super(`API key for ${baseUrl} is unusable but its refund is unresolved; refusing to replace it`);
    this.name = "RefundPendingKeyError";
    markError(this, "RefundPendingKeyError");
  }
}

/** Entrypoint-safe identity check: the class is duplicated by tsup `splitting: false`. */
export function isRefundPendingKeyError(e: unknown): e is RefundPendingKeyError {
  return matchesError(e, "RefundPendingKeyError");
}

function isThrottledFunding(error: unknown): error is InsufficientBalanceError {
  return isInsufficientBalanceError(error) && error.fundingUnavailable === "rate-limited-mint";
}

/** A funding failure that a Lightning invoice can solve. */
function fundingUnavailableReason(error: unknown): FundingUnavailableReason | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const reason = (error as { fundingUnavailable?: unknown }).fundingUnavailable;
  return reason === "rate-limited-mint" || reason === "no-compatible-mint"
    ? reason
    : undefined;
}

/** A dispatched Lightning invoice is still open: failover would fund twice. */
function isLightningPendingFunding(error: unknown): error is InsufficientBalanceError & { lightningPending: true } {
  return isInsufficientBalanceError(error) && error.lightningPending === true;
}

/**
 * A throttled node whose Lightning fallback also failed with no open invoice.
 * Nothing was paid, so another provider may serve the request instead of
 * surfacing the node's funding error.
 */
function isLightningFailedFunding(error: unknown): error is InsufficientBalanceError & { lightningFailed: true } {
  return isInsufficientBalanceError(error) && error.lightningFailed === true;
}

type LightningCreateOutcome =
  | { state: "funded" }
  | { state: "pending"; message: string }
  | { state: "unavailable"; reason: string }
  | { state: "failed"; reason?: string; notAttempted?: true };

// Only the preflight funding block may hand these failures to its failover
// loop. A typed error from exhausted inference failover must not restart it.
class PreflightFundingError extends Error {
  constructor(readonly failure: ProviderPrewriteError | InsufficientBalanceError | RefundPendingKeyError | ProviderTopUpUnresolvedError) {
    super("Provider funding failed before inference", { cause: failure });
  }
}

/**
 * Rank an unresolved top-up by how much it can tell an operator. A dispatched
 * deposit with a node correlation id is strictly better evidence than a guard
 * refusal, which carries no deposit of its own.
 */
function unresolvedTopUpRank(error: ProviderTopUpUnresolvedError): number {
  if (error.stage === "dispatched") return error.requestId ? 3 : 2;
  return error.requestId ? 1 : 0;
}

/** Keep the most informative unresolved top-up across attempts. */
function keepUnresolvedTopUp(
  current: ProviderTopUpUnresolvedError | undefined,
  candidate: ProviderTopUpUnresolvedError | undefined,
): ProviderTopUpUnresolvedError | undefined {
  if (!candidate) return current;
  if (!current) return candidate;
  return unresolvedTopUpRank(candidate) > unresolvedTopUpRank(current) ? candidate : current;
}

function providerRequestUrl(baseUrl: string, path: string): string {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\") || path.includes("#")) {
    throw new ProviderPrewriteError("Expected an absolute path on the selected provider");
  }
  return `${baseUrl.replace(/\/$/, "")}${path}`;
}

interface RequestFailures {
  attemptedProviders: Set<string>;
  /** Nodes whose ingress rejected this body before choosing a model path. */
  providerWideExclusions: Set<string>;
  /**
   * The most informative unresolved top-up seen in this request. Money in doubt
   * outlives the attempt that discovered it: a later 503 or guard hit on another
   * node must not swallow the deposit's correlation id.
   */
  topUpUnresolved?: ProviderTopUpUnresolvedError;
  statuses: number[];
  /** Earliest valid Retry-After deadline across rate-limited attempts. */
  retryAfterAt?: number;
  errors: Array<{
    status: number;
    type?: string;
    code?: string | number;
    message: string;
    providers: string[];
  }>;
}

/** Response headers safe to hand to a caller forwarding an upstream error. */
const FORWARDABLE_ERROR_HEADERS = new Set([
  "content-type",
  "retry-after",
  "retry-after-ms",
  "x-routstr-request-id",
  "x-routstr-error-scope",
  "x-routstr-provider",
  "ratelimit-limit",
  "ratelimit-remaining",
  "ratelimit-reset",
]);

/**
 * Framing/hop-by-hop headers are tied to the body we consumed; never reuse
 * them for a body we re-wrap ourselves. Checked separately so they stay blocked
 * even if the allowlist above ever grows.
 */
const NEVER_FORWARDED_ERROR_HEADERS = new Set([
  "transfer-encoding",
  "content-length",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "upgrade",
]);

/** Pick the forwardable, non-framing subset of an upstream error's headers. */
function forwardableErrorHeaders(headers: Headers): Record<string, string> {
  const captured: Record<string, string> = {};
  headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (NEVER_FORWARDED_ERROR_HEADERS.has(lower)) return;
    if (!FORWARDABLE_ERROR_HEADERS.has(lower)) return;
    captured[lower] = value;
  });
  return captured;
}

function hasImageInput(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const { messages, input } = body as Record<string, unknown>;
  const isImage = (part: unknown): boolean => {
    if (!part || typeof part !== "object") return false;
    const { type } = part as Record<string, unknown>;
    return type === "image" || type === "image_url" || type === "input_image";
  };
  return [messages, input].some((items) =>
    Array.isArray(items) && items.some((item: unknown) => {
      if (isImage(item)) return true;
      if (!item || typeof item !== "object") return false;
      const { content } = item as Record<string, unknown>;
      return Array.isArray(content) && content.some(isImage);
    })
  );
}

/** Floor for proactive topup amounts as a fraction of the request price,
 *  mirroring the 402 handler's heuristic. */

/**
 * Smallest deposit, in sats, for a new API key or a top-up. A cheap request
 * can price well under 1 sat, and a 1-sat token is worth no more than the
 * fee to redeem it at a 100 ppk mint, so the node refuses it.
 */

// Module-level: `routeRequests` builds a new client per call. Reservations
// belong to a provider/key, even when callers use different wallet adapters.
const inFlightRequests = new Map<string, Set<Promise<void>>>();

function trackInFlight(key: string, signal?: AbortSignal): () => void {
  let settle!: () => void;
  const settled = new Promise<void>(resolve => { settle = resolve; });
  const requests = inFlightRequests.get(key) ?? new Set<Promise<void>>();
  inFlightRequests.set(key, requests);
  requests.add(settled);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    signal?.removeEventListener("abort", release);
    requests.delete(settled);
    if (requests.size === 0 && inFlightRequests.get(key) === requests) inFlightRequests.delete(key);
    settle();
  };
  signal?.addEventListener("abort", release, { once: true });
  if (signal?.aborted) release();
  return release;
}

interface ReservationWaitState { deadline?: number }
const DEFAULT_RESERVED_BALANCE_WAIT_MS = 120_000;
const API_KEY_RECOVERY_WAIT_MS = 10_000;

/** Bound the caller's wait without cancelling the underlying operation. */
async function awaitUntilDeadline<T>(
  operation: Promise<T>, deadline: number, signal?: AbortSignal
): Promise<{ value: T } | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await awaitWithAbort(Promise.race([
      operation.then(value => ({ value })),
      new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), Math.max(0, deadline - Date.now()));
      }),
    ]), signal);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * An SDK-pinned x-routstr-model-path selector and the per-route pricing and
 * limits the node advertised for it. Marks the request as auto-pinned
 * (failover may re-resolve a selector on the next model-path node);
 * caller-supplied selectors never fail over.
 */
export interface ModelPathPin {
  selector: string;
  satsPricing?: ModelPathSatsPricing;
  limits?: ModelPathLimits;
}

export interface RoutstrResponse extends Response {
  readonly attestation?: AttestationMetadata;
  requestId?: string;
  nodeRequestId?: string;
  upstreamResponseId?: string;
  /** Reported usage, including cache counts when available. Await `finalize()`
   *  when provided before reading the final usage. */
  usage?: UsageTrackingData;
  /** Settles accounting for this reply (provider balance read, usage row) and
   *  returns the sats spent. In API-key mode this is the provider-reported
   *  request cost (0 when unavailable), not a shared-wallet balance delta.
   *  Started when the response is handed out, so it never delays the body;
   *  await it before reading `satsSpent`/`usage`. */
  finalize?: () => Promise<number>;
}

// Image usage is reported in headers; never tee the binary body for accounting.
const isImageContentType = (contentType: string): boolean => /^image\//i.test(contentType);

/** Replace a response body while keeping everything else (status, headers,
 * SDK metadata) intact. Used to attach a progress-reading wrapper to a live
 * stream without changing the bytes the caller sees. */
function rewrapBody(response: Response, body: ReadableStream<Uint8Array>): Response {
  const target = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  for (const key of Object.keys(response)) {
    const value = (response as any)[key];
    if (key !== "attestation" && value !== undefined) (target as any)[key] = value;
  }
  const source = response as any;
  for (const key of [
    "lifecycleAttemptId", "baseUrl", "token", "selectedMintUrl",
    "requestResponseLogId", "releaseHold", "releaseDeadline", "deadlineExpired",
  ]) {
    if (source[key] !== undefined) (target as any)[key] = source[key];
  }
  copyAttestationMetadata(response, target);
  return target;
}

/** Rebuild only Fetch state through the constructor and forward SDK metadata.
 * Node 22 Response has enumerable internal symbols: Object.assign(target, source)
 * copies those too, replacing target headers/body with the source's locked body.
 * Never copy native Response properties or symbols across this boundary.
 */
function rewrapRoutstrResponse(
  source: RoutstrResponse,
  body: BodyInit | null,
  headers: Headers
): RoutstrResponse {
  const target = new Response(body, {
    status: source.status,
    statusText: source.statusText,
    headers,
  }) as RoutstrResponse;
  for (const key of [
    "requestId", "nodeRequestId", "upstreamResponseId", "satsSpent", "usage",
    "usageEntryId", "usagePromise", "baseUrl", "token", "selectedMintUrl",
    "requestResponseLogId", "lifecycleAttemptId", "passthrough", "streamError",
    // A confidential session's settlement (receipt check and charge).
    "confidentialSettled",
  ]) {
    Object.defineProperty(target, key, {
      configurable: true,
      enumerable: true,
      get: () => (source as any)[key],
      set: (value: unknown) => { (source as any)[key] = value; },
    });
  }
  // finalize is deliberately independent: the client-facing wrapper adds a
  // terminal-flush wait without replacing the inspector's accounting function.
  if (source.finalize) target.finalize = source.finalize;
  copyAttestationMetadata(source, target);
  return target;
}

// The confidential transport is Node/Bun-only (it spawns the prover and uses
// node:fs); the node/bun entrypoints register it, so the browser-safe bundle
// never imports it. The registry lives on globalThis because each entrypoint
// is a separate bundle with its own copy of this module.
type ConfidentialTransport = (params: ConfidentialFetchParams) => Promise<Response>;
/**
 * Checks, without a credential, that a node would run a confidential session
 * for a model (its signed offer verifies under the caller's policy and names
 * the model) and, given the request body, that the request can be pinned
 * under that offer; throws the error the session would raise.
 */
type ConfidentialQualifier = (
  baseUrl: string,
  model: string,
  options: ConfidentialRequestOptions,
  kind?: "chat" | "images",
  request?: unknown,
  qualify?: { probe?: boolean }
) => Promise<unknown>;
const CONFIDENTIAL_TRANSPORT = Symbol.for("@routstr/sdk/confidentialTransport");
const CONFIDENTIAL_QUALIFIER = Symbol.for("@routstr/sdk/confidentialQualifier");

export function setConfidentialTransport(
  transport: ConfidentialTransport,
  qualify?: ConfidentialQualifier
): void {
  (globalThis as Record<symbol, unknown>)[CONFIDENTIAL_TRANSPORT] = transport;
  if (qualify) (globalThis as Record<symbol, unknown>)[CONFIDENTIAL_QUALIFIER] = qualify;
}

/**
 * Qualify `baseUrl` for a confidential request before any token is spent on
 * it. Without a registered qualifier (an older entrypoint) the transport's
 * own check after the spend still fails closed.
 */
async function qualifyConfidentialNode(
  baseUrl: string,
  model: unknown,
  options: ConfidentialRequestOptions,
  kind: "chat" | "images" = "chat",
  request?: unknown,
  probe = false
): Promise<ConfidentialDepositOffer | undefined> {
  requireConfidentialTransport();
  const qualify = (globalThis as Record<symbol, unknown>)[CONFIDENTIAL_QUALIFIER] as
    | ConfidentialQualifier
    | undefined;
  if (!qualify) return undefined;
  const offer = await qualify(
    baseUrl,
    typeof model === "string" ? model : "",
    options,
    kind,
    request,
    probe ? { probe: true } : undefined
  );
  return offer && typeof offer === "object" && "price_list" in offer
    ? (offer as ConfidentialDepositOffer)
    : undefined;
}

/**
 * Errors raised while a node was being qualified for a confidential request
 * (nothing was spent on it), so the first pick can be replaced like a
 * failover candidate is.
 */
const confidentialQualifyFailures = new WeakSet<object>();

/**
 * Nodes one request skipped only because their offer is in its cooldown (no
 * fetch was made): when the cooldown ends, and when the node may be tried
 * again as the last candidate (the transport's `coolingUntil`, `probeAt`).
 */
type ConfidentialCooling = Map<string, { until: number; probeAt: number }>;

function noteConfidentialCooling(cooling: ConfidentialCooling, baseUrl: string, error: unknown): void {
  const e = error as { coolingUntil?: unknown; probeAt?: unknown } | null;
  if (e && typeof e.coolingUntil === "number" && typeof e.probeAt === "number") {
    cooling.set(baseUrl, { until: e.coolingUntil, probeAt: e.probeAt });
  }
}

/**
 * The cooldown orders nodes rather than excluding them: once no other
 * candidate is left, the skipped node whose cooldown ends first is tried
 * (`probe`), if its last failure is old enough. Taken from the map: one
 * request probes at most once.
 */
function takeConfidentialProbe(cooling: ConfidentialCooling): string | undefined {
  const now = Date.now();
  let best: [string, number] | undefined;
  for (const [baseUrl, c] of cooling) {
    if (c.probeAt <= now && (!best || c.until < best[1])) best = [baseUrl, c.until];
  }
  cooling.clear();
  return best?.[0];
}

/** A qualification failure that is this client's own: no other node would differ. */
function isLocalConfidentialFailure(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "prover_missing";
}

function requireConfidentialTransport(): ConfidentialTransport {
  const confidentialTransport = (globalThis as Record<symbol, unknown>)[
    CONFIDENTIAL_TRANSPORT
  ] as ConfidentialTransport | undefined;
  if (!confidentialTransport) {
    throw new Error(
      "confidential requests need the @routstr/sdk node or bun entrypoint"
    );
  }
  return confidentialTransport;
}

/** The endpoints a confidential session implements (see the transport). */
function isConfidentialEndpoint(method: string, path: string): boolean {
  return method.toUpperCase() === "POST" && confidentialKind(path) !== undefined;
}

/**
 * The deposit (sats) a confidential image request needs: the price of the
 * variant the request selects times the image count, plus the larger fee
 * (what the node reserves). Undefined when the offer does not price the
 * model; throws when the offer cannot serve the request.
 */
export function confidentialImageRequiredSats(
  offer: ConfidentialDepositOffer | undefined,
  model: string,
  body: Record<string, unknown>
): number | undefined {
  const images = offer?.images;
  const variants = images?.price_list?.[model];
  if (!images || !Array.isArray(variants) || variants.length === 0) return undefined;
  // The variant and count the request itself will ask for. A request the
  // offer cannot serve throws here, before a deposit is spent on it (the
  // session would refuse it after the spend, with the same error).
  const chosen = chooseImageVariant({ ...body, model }, images);
  const price = chosen.variant.msat_per_image;
  const count = chosen.count;
  const fee = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : 0);
  const msats = Math.ceil(price * count) + Math.max(fee(offer!.session_fee_msat), fee(offer!.abandon_fee_msat));
  // The connection deposit is held beside the reservation until the request settles.
  return Math.ceil((msats + confidentialDepositMsats(offer)) / 1000);
}

/** Reserve margin assumed when the node's signed offer is not at hand. */
export const CONFIDENTIAL_DEFAULT_RESERVE_MARGIN_TOKENS = 16;

/** The signed-offer fields the deposit depends on. */
type ConfidentialDepositOffer = Pick<
  ConfidentialOffer,
  | "price_list"
  | "max_tokens_cap"
  | "session_fee_msat"
  | "abandon_fee_msat"
  | "rate_surcharge_pct"
  | "reserve_margin_tokens"
  | "images"
  | "connection_deposit_msat"
  | "context_lengths"
>;

/**
 * The connection deposit (msats) of a node's signed offer: held from a
 * connection's setup until its first request settles, so the balance a
 * request needs before a connection is opened is the deposit plus the
 * request's reservation (PROTOCOL-V3 §8).
 */
export function confidentialDepositMsats(offer?: ConfidentialDepositOffer): number {
  const d = offer?.connection_deposit_msat;
  return typeof d === "number" && Number.isSafeInteger(d) && d > 0 ? d : 0;
}

/**
 * The reservation (msats) a confidential node holds for this request, by the
 * node's own formula. The prompt is opaque, so it reserves the model's full
 * context length (the one the signed offer names in `context_lengths`, else
 * the larger of the listing's and its `top_provider`'s, at the dearer of the input and cache-write rates) plus the pinned completion cap
 * and the offer's `reserve_margin_tokens` at the signed (surcharged) rates; without a known
 * context length, the model's undiscounted maximum cost scaled by
 * max(1, cache_write / in) (when both rates are positive: the prompt may be
 * all cache writes) and raised by the surcharge, plus the same margin at the
 * output rate. The larger of the session and abandon fees
 * comes on top. A model with long-prompt rates (`tiers`, in the listing
 * `sats_pricing_tiers`) is priced at the dearest ones such a prompt can
 * reach. With the signed offer every input is the node's; without it
 * the rates come from the model listing (sats per token, raised by the
 * listed surcharge), the fees from its `confidential_upstream` field, and the
 * margin is a conservative default.
 */
export function confidentialReservationMsats(
  model: Model,
  maxTokens: number | undefined,
  offer?: ConfidentialDepositOffer
): number | undefined {
  const sp = model.sats_pricing as
    | {
        max_cost?: number;
        max_completion_cost?: number;
        prompt?: number;
        completion?: number;
        input_cache_write?: number;
      }
    | undefined;
  const cu = model.confidential_upstream;
  const positive = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  const pct = positive(offer ? offer.rate_surcharge_pct : cu?.rate_surcharge_pct);
  const factor = 1 + pct / 100;
  const signed = offer?.price_list?.[model.id];
  // The prompt is opaque and may be all prompt-cache writes: the node prices
  // it at max(in, cache_write) (cache writes cost more than input on some
  // models, and every signed entry carries the rate).
  const entry = signed ?? listedPriceEntry(model, factor);
  const inRate = Math.max(Number(entry.in), positive(entry.cache_write));
  const outRate = Number(entry.out);
  // Integer offer fields as the offer helpers read them (kept local so the
  // browser bundle does not pull in the offer verifier).
  const count = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : 0);
  const margin = offer ? count(offer.reserve_margin_tokens) : CONFIDENTIAL_DEFAULT_RESERVE_MARGIN_TOKENS;
  const feeMsat = offer
    ? Math.max(count(offer.session_fee_msat), count(offer.abandon_fee_msat))
    : Math.max(positive(cu?.session_fee_msat), positive(cu?.abandon_fee_msat));
  // The completion cap the transport pins: the request's, clamped to the
  // offer's cap; the offer's cap when the request names none.
  const cap = offer && positive(offer.max_tokens_cap) ? Math.trunc(offer.max_tokens_cap) : undefined;
  let completion: number;
  if (maxTokens !== undefined && Number.isFinite(maxTokens) && maxTokens > 0) {
    const asked = Math.max(1, Math.trunc(maxTokens));
    completion = cap !== undefined ? Math.min(asked, cap) : asked;
  } else if (cap !== undefined) {
    completion = cap;
  } else if (positive(sp?.completion) && positive(sp?.max_completion_cost)) {
    completion = Math.ceil(sp!.max_completion_cost! / sp!.completion!);
  } else {
    completion = 4096;
  }
  // The node's own number when its offer signs one; the listing's row may be
  // another upstream's (another context length), or stale.
  const limit = signedContextLimit(offer, model.id) ?? confidentialContextLimit(model);
  let msats: number;
  if (limit !== undefined) {
    if (!inRate || !outRate) return undefined;
    // A long prompt may have higher rates (`tiers`): the dearest reachable ones count.
    msats = reservationUsageMsats(entry, limit, completion + margin);
  } else {
    if (!sp || !positive(sp.max_cost)) return undefined;
    // The node scales the undiscounted maximum by the cache-write premium of
    // the signed rates (the listing's without an offer), in the same order:
    // ceil(undiscounted × ratio × (1 + pct/100) + margin × out / 1000).
    const baseIn = signed ? positive(signed.in) : positive(sp.prompt);
    const write = signed ? positive(signed.cache_write) : positive(sp.input_cache_write);
    const ratio = baseIn && write ? Math.max(1, write / baseIn) : 1;
    msats = Math.ceil(Math.ceil(sp.max_cost! * 1000) * ratio * factor + (margin * outRate) / 1000);
  }
  return msats + feeMsat;
}

/**
 * The model listing's rates in the form of a signed offer's entry (msats per
 * 1000 tokens, raised by the surcharge), its long-prompt rates as `tiers`:
 * a listed tier starts where the one before it ends.
 */
function listedPriceEntry(model: Model, factor: number): ConfidentialPriceEntry {
  const rate = (v: unknown) =>
    (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0) * 1_000_000 * factor;
  const rates = (p: { prompt?: unknown; completion?: unknown; input_cache_read?: unknown; input_cache_write?: unknown } | undefined) => ({
    in: rate(p?.prompt),
    cached_in: rate(p?.input_cache_read ?? p?.prompt),
    cache_write: rate(p?.input_cache_write ?? p?.prompt),
    out: rate(p?.completion),
  });
  const listed = Array.isArray(model.sats_pricing_tiers) ? model.sats_pricing_tiers : [];
  const end = (t: { up_to_tokens?: number | null }) => t.up_to_tokens ?? Infinity;
  const ordered = [...listed].sort((a, b) => end(a) - end(b));
  const tiers = ordered.slice(1).map((t, i) => ({ above: end(ordered[i]!), ...rates(t) }));
  return { ...rates(model.sats_pricing), ...(tiers.length ? { tiers } : {}) };
}

/** The prompt limit the node's signed offer names for `id` (`context_lengths`), if any. */
function signedContextLimit(offer: ConfidentialDepositOffer | undefined, id: string): number | undefined {
  const m = offer?.context_lengths;
  const v = m && typeof m === "object" && Object.hasOwn(m, id) ? m[id] : undefined;
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined;
}

/**
 * The node's prompt limit for a model: the larger of the positive integer
 * context lengths (the catalogue's `top_provider` one may describe another
 * provider); undefined when none is known.
 */
function confidentialContextLimit(model: Model): number | undefined {
  const top = (model as { top_provider?: { context_length?: unknown } }).top_provider;
  const known = [top?.context_length, model.context_length].filter(
    (cl): cl is number => typeof cl === "number" && Number.isSafeInteger(cl) && cl > 0
  );
  return known.length ? Math.max(...known) : undefined;
}

/**
 * The ceiling (msats) a client may hold a node's announced reservation for a
 * confidential chat request to (`maxReservationMsat`): never below what an
 * honest node reserves. Only computed where the node's formula depends on
 * nothing but the signed offer: the offer prices the model, signs the prompt
 * limit it reserves for (`context_lengths`; the listing's row may be another
 * upstream's, and without a context length the node's fallback branch reads
 * the model's maximum cost in sats, which moves with the exchange rate) and
 * takes a connection deposit, whose amount the
 * node never sets below its minimum reservation (`min_request_msat`, the
 * floor of every reservation). Undefined: no ceiling.
 */
export function confidentialReservationCeilingMsats(
  model: Model,
  maxTokens: number | undefined,
  offer: ConfidentialDepositOffer | undefined
): number | undefined {
  if (!offer || !offer.price_list || !Object.hasOwn(offer.price_list, model.id)) return undefined;
  // Only with the prompt limit the node signed (`context_lengths`): the
  // listing's row is the node's best-ranked upstream for the id, which need
  // not be the provider the node reserves for.
  if (signedContextLimit(offer, model.id) === undefined) return undefined;
  const deposit = confidentialDepositMsats(offer);
  if (deposit <= 0) return undefined;
  const msats = confidentialReservationMsats(model, maxTokens, offer);
  if (msats === undefined || !Number.isFinite(msats)) return undefined;
  const count = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : 0);
  const fee = Math.max(count(offer.session_fee_msat), count(offer.abandon_fee_msat));
  // max(min_request_msat, formula) + fee, with min_request_msat ≤ deposit.
  return Math.max(msats, deposit + fee);
}

/**
 * The reservation ceiling a confidential chat request passes to the transport:
 * for the model the client selected on this node, by the offer the request is
 * priced by (`confidentialReservationCeilingMsats`). A request whose body
 * names another model gets none.
 */
function confidentialCeiling(
  model: Model | undefined
): ConfidentialFetchParams["maxReservationMsat"] {
  if (!model) return undefined;
  return (offer, request) =>
    request.model === model.id
      ? confidentialReservationCeilingMsats(model, request.maxTokens, offer)
      : undefined;
}

/**
 * The smallest output-token limit a request body sets, the cap a
 * confidential session pins before the node's cap applies.
 */
function callerMaxTokens(body: Record<string, unknown>): number | undefined {
  const limits = ["max_tokens", "max_completion_tokens", "max_output_tokens"]
    .map((k) => body[k])
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
  return limits.length ? Math.min(...limits) : undefined;
}

/**
 * The balance (sats) a confidential request needs before its connection is
 * opened: the node's reservation for it (see `confidentialReservationMsats`)
 * plus the offer's connection deposit, rounded up.
 */
export function confidentialRequiredSats(
  model: Model,
  maxTokens: number | undefined,
  offer?: ConfidentialDepositOffer
): number | undefined {
  const msats = confidentialReservationMsats(model, maxTokens, offer);
  return msats === undefined ? undefined : Math.ceil((msats + confidentialDepositMsats(offer)) / 1000);
}

export interface RouteRequestParams {
  sessionId?: string;
  logger?: SdkLogger;
  lifecycle?: RequestLifecycleContext;
  requestLifecycleDriver?: RequestLifecycleDriver;
  trackLifecycle?: boolean;
  /** @internal Request-local final transport correlation. */
  transportState?: { nodeRequestId?: string; baseUrl?: string; attemptId?: string; errorType?: string; errorCode?: string };
  /** @internal The node qualified even in its offer cooldown: the last candidate left. */
  confidentialOfferProbe?: string;
  path: string;
  method: string;
  body?: unknown;
  headers?: Record<string, string>;
  baseUrl: string;
  mintUrl: string;
  modelId?: string;
  clientApiKey?: string;
  /**
   * Optional per-request secret scoping Tinfoil's prompt cache. Prefer a
   * stable, opaque, per-end-user value in multi-user deployments so users
   * under the same Tinfoil API identity cannot observe each other's cache
   * timing. Falls back to the client-level option, then the
   * TINFOIL_USER_CACHE_SECRET environment variable, then a generated secret.
   */
  userCacheSecret?: string;
  /** Optional: abort the in-flight request and stream consumption. */
  signal?: AbortSignal;
  /**
   * Local budgets for THIS inference attempt. Defaults: 90 s for response
   * headers (time to first byte) and 180 s of silence between stream chunks.
   * A response body that is not a stream gets `bodyMs` (disabled by default)
   * instead of the inter-chunk budget. Set a value to 0 to disable that budget.
   *
   * Expiry aborts the attempt as an `InferenceTimeoutError`
   * (`name === "TimeoutError"`), which the network-error path already handles
   * by cooling the provider down and failing over to the next one.
   */
  deadlines?: InferenceDeadlines;
  /** Total reservation-wait budget after automatic funding fails. Defaults to 120s;
   *  0 disables waiting. Expiry uses the existing 402/failover path. */
  reservedBalanceWaitMs?: number;
  /**
   * Set by the SDK's automatic model-path pinning (see resolveRequestContext).
   */
  autoModelPath?: ModelPathPin;
  /**
   * True when the caller forced a provider (see `forcedProvider` in
   * resolveRequestContext). A forced provider is a pin: the request must
   * never fail over to a different node.
   */
  pinnedProvider?: boolean;
  /**
   * Run the request as a confidential-upstream session (the node relays TLS
   * to the provider and never sees the prompt or response) instead of a
   * plain HTTP request. Node-only (Bun/Node entrypoints). The options are
   * per request: `reuseScope` in them names what this request may share a
   * connection with (failover and retries keep it).
   */
  confidential?: ConfidentialRequestOptions;
  /**
   * @internal This request's scoped review re-admission, snapshotted from its
   * operation. Set by `routeRequest`; never set by a caller. Present only in
   * `auto` and `required`, where a missing positive review is not a refusal
   * for an enclave origin.
   */
  reAdmitProvider?: (baseUrl: string) => boolean;
}

export interface RequestResponseLogRequestInput {
  requestId?: string;
  attemptId?: string;
  ordinal?: number;
  method: string;
  url: string;
  path: string;
  baseUrl: string;
  headers: Record<string, string>;
  body?: unknown;
  rawBody?: string;
}

export interface RequestResponseLogSink {
  logRequest?(input: RequestResponseLogRequestInput): string | undefined | Promise<string | undefined>;
  logResponseStart?(id: string | undefined, response: Response): void | Promise<void>;
  logResponseChunk?(id: string | undefined, sequence: number, text: string): void | Promise<void>;
  logResponseEnd?(id: string | undefined): void | Promise<void>;
  logResponseError?(id: string | undefined, error: unknown): void | Promise<void>;
  logResponseBody?(id: string | undefined, response: Response): void | Promise<void>;
}

export interface RoutstrClientConfig {
  enclava?: EnclavaOptions;
  /**
   * Whether this URL may be re-admitted in `auto` or `required` because its
   * only disable is a missing positive review. Supplied by the discovery owner
   * (`ModelManager.enclavaReviewDisableIsOverridable`); without it nothing is
   * re-admitted, so a client that cannot ask fails closed.
   */
  enclavaReviewOverridable?: (baseUrl: string) => boolean;
  requestLifecycleDriver?: RequestLifecycleDriver;
  usageTrackingDriver?: UsageTrackingDriver;
  sdkStore?: SdkStore;
  /** Optional: shared ProviderManager instance for consistent failure tracking across requests */
  providerManager?: ProviderManager;
  /** Optional: injectable logger (defaults to consoleLogger) */
  logger?: SdkLogger;
  /** Optional: raw request/response logging callbacks supplied by the runtime/app. */
  requestResponseLogSink?: RequestResponseLogSink;
  /**
   * Optional client-level secret scoping Tinfoil's prompt cache. Individual
   * `routeRequest` calls can override this with their own `userCacheSecret`.
   */
  userCacheSecret?: string;
  /**
   * Optional file path for the persisted default `userCacheSecret`
   * (analogous to `options.dbPath` on the sqlite storage driver). When
   * omitted, the secret persists at `~/.tinfoil/user_cache_secret`, shared
   * with Tinfoil's own SDKs. Set this to keep the app's secret isolated
   * (e.g. inside a routstrd data directory).
   */
  tinfoilCacheSecretPath?: string;
  /**
   * Fee ceiling, in sats, reserved on the paying mint for each Lightning leg of
   * an automatic funding plan, and passed to `sendBolt11` as `maxFee`.
   *
   * Defaults to the SDK fee reserve calculated separately for each invoice.
   */
  lightningMaxFeeSats?: number;
}

// The private field cannot be copied (even by spreading a genuine handle).
const operationIssuer = Symbol("Enclava operation issuer");
class RoutingOperation {
  readonly #owner: RoutstrClient;
  constructor(
    issuer: typeof operationIssuer,
    owner: RoutstrClient,
    readonly mode: EnclavaMode,
    /**
     * Scoped re-admission carried by *this operation*, never by the client.
     *
     * A client is shared: the daemon routes concurrent requests, and the same
     * client survives a mode switch. Turning a review bypass on at the client
     * would therefore leak it into the next request and into the failover of a
     * request that started under different policy. It travels with the
     * operation instead, so initial selection, pre-write failover and dispatch
     * all answer from one snapshot.
     */
    readonly reAdmitProvider?: (baseUrl: string) => boolean,
  ) {
    if (issuer !== operationIssuer) throw new TypeError("Invalid operation issuer");
    this.#owner = owner;
    Object.freeze(this);
  }
  static modeFor(operation: RoutingOperation, owner: RoutstrClient): EnclavaMode {
    if (operation.#owner !== owner) throw new TypeError("Operation belongs to another client");
    return operation.mode;
  }
  static reAdmissionFor(
    operation: RoutingOperation | undefined, owner: RoutstrClient,
  ): ((baseUrl: string) => boolean) | undefined {
    if (operation === undefined) return undefined;
    if (operation.#owner !== owner) throw new TypeError("Operation belongs to another client");
    return operation.reAdmitProvider;
  }
  /**
   * Same operation, same snapshotted mode, with a scoped re-admission attached.
   *
   * Used when the policy is only known after the manager exists: the mode must
   * stay the one taken at entry, so this must not go through
   * `beginEnclavaOperation` (which reads the client's *current* mode).
   */
  static withReAdmission(
    operation: RoutingOperation, reAdmission: (baseUrl: string) => boolean,
  ): RoutingOperation {
    return new RoutingOperation(operationIssuer, operation.#owner, operation.mode, reAdmission);
  }
}
export type EnclavaOperation = RoutingOperation;

export class RoutstrClient {
  private enclavaMode: EnclavaMode = "off";
  private readonly transport?: EnclavaTransport;
  private readonly warnedModes = new Set<EnclavaMode>();
  private cashuSpender: CashuSpender;
  private balanceManager: BalanceManager;
  private providerManager: ProviderManager;
  private alertLevel: AlertLevel;
  private debugLevel: DebugLevel = "WARN";
  private usageTrackingDriver?: UsageTrackingDriver;
  private requestLifecycleDriver?: RequestLifecycleDriver;
  private sdkStore?: SdkStore;
  private logger: SdkLogger;
  private requestResponseLogSink?: RequestResponseLogSink;
  private userCacheSecret?: string;
  private tinfoilCacheSecretPath?: string;
  /** Per-melt fee ceiling used by automatic funding plans (`undefined`: adapter decides). */
  private readonly lightningMaxFeeSats?: number;
  /** Discovery-owned check for "is this URL's disable only a missing review". */
  private reviewPolicy?: (baseUrl: string) => boolean;

  /** In-flight topup promises keyed by `${baseUrl}:${apiKey}`. Concurrent
   *  callers — proactive spin-offs and 402 handlers alike — share a single
   *  topUp call instead of stacking multiple deposits. */
  private _inflightTopups = new Map<string, { promise: Promise<TopUpResult>; callers: FundingCallers }>();
  /** One Lightning coordinator per client so its in-flight map is shared. */
  private lightningFundingCoordinator?: LightningFunding;

  constructor(
    private walletAdapter: WalletAdapter,
    private storageAdapter: StorageAdapter,
    private discoveryAdapter: DiscoveryAdapter,
    alertLevel: AlertLevel,
    /** @deprecated Only `"apikeys"` is accepted; kept for signature compatibility. */
    _mode: RoutstrClientMode = "apikeys",
    options: RoutstrClientConfig = {}
  ) {
    const enclava = options.enclava;
    if (enclava !== undefined && (!enclava || typeof enclava !== "object" || Array.isArray(enclava))) {
      throw new TypeError("enclava must be a configuration object");
    }
    this.transport = enclava?.transport;
    this.logger = (options.logger ?? consoleLogger).child("RoutstrClient");
    this.setEnclavaMode(enclava?.mode === undefined ? (this.transport ? "auto" : "off") : enclava.mode);
    if (enclava && enclava.mode === undefined && !this.transport) this.logger.warn("Empty enclava configuration; attestation inactive");
    this.balanceManager = new BalanceManager(
      walletAdapter,
      storageAdapter,
      discoveryAdapter,
      undefined,
      this.logger,
      (baseUrl, mode) => this.providerFetch(baseUrl, mode),
      () => this.getEnclavaMode()
    );
    this.cashuSpender = new CashuSpender(
      walletAdapter,
      storageAdapter,
      discoveryAdapter,
      this.balanceManager,
      this.logger,
      () => this.getEnclavaMode(),
    );
    this.alertLevel = alertLevel;
    this.usageTrackingDriver = options.usageTrackingDriver;
    this.requestLifecycleDriver = options.requestLifecycleDriver;
    this.sdkStore = options.sdkStore;
    this.requestResponseLogSink = options.requestResponseLogSink;
    this.userCacheSecret = options.userCacheSecret;
    this.tinfoilCacheSecretPath = options.tinfoilCacheSecretPath;
    if (!validFeeCap(options.lightningMaxFeeSats)) throw new RangeError("lightningMaxFeeSats must be a non-negative integer");
    this.lightningMaxFeeSats = options.lightningMaxFeeSats;
    this.reviewPolicy = options.enclavaReviewOverridable;
    // Use provided ProviderManager or create a new one
    this.providerManager =
      options.providerManager ??
      new ProviderManager(discoveryAdapter, this.sdkStore, this.logger);
  }

  /** @internal Host-only snapshot; never derive from request data. */
  /**
   * Snapshot this client's routing policy for one request.
   *
   * `reAdmitProvider` is the scoped `auto`/`required` review bypass the caller
   * already decided on; storing it on the operation keeps it out of shared
   * client state. Omitted means "no bypass", which is the safe default.
   */
  beginEnclavaOperation(reAdmitProvider?: (baseUrl: string) => boolean): EnclavaOperation {
    return new RoutingOperation(operationIssuer, this, this.getEnclavaMode(), reAdmitProvider);
  }

  /** @internal Attach a scoped re-admission to an existing snapshot. */
  attachEnclavaReAdmission(
    operation: EnclavaOperation, reAdmission: (baseUrl: string) => boolean,
  ): EnclavaOperation {
    return RoutingOperation.withReAdmission(operation, reAdmission) as EnclavaOperation;
  }

  getEnclavaMode(): EnclavaMode { return this.enclavaMode; }

  setEnclavaMode(mode: EnclavaMode): void {
    if (!["off", "auto", "required"].includes(mode)) throw new TypeError("Invalid Enclava mode");
    if (mode === "required" && !this.transport) throw new TypeError("Required Enclava mode needs a transport");
    if (mode === "auto" && !this.transport && !this.warnedModes.has(mode)) {
      this.warnedModes.add(mode);
      this.logger.warn("no Enclava transport; attestation inactive");
    }
    this.enclavaMode = mode;
  }

  /**
   * Whether this origin is covered by the transport, i.e. may be appraised.
   * Not "is it configured": a node's identity is the claim it signs, so a
   * client with no pin list answers from discovery. The name predates the
   * removal of provider pins and is kept for compatibility; an origin can be
   * covered by an explicit pin as well as by the claim it publishes, so a
   * refusal under `required` reads `no-enclave-claim` rather than
   * `not-pinned` — there is no pin list left to check.
   */
  isEnclavaPinned(baseUrl: string): boolean {
    if (!this.transport) return false;
    let origin: string;
    try { origin = new URL(baseUrl).origin; } catch { return false; }
    return this.transport.isPinned(origin);
  }

  /**
   * Whether this origin's traffic goes over the attested dispatch in this mode.
   * This is the decision `providerFetch` makes, so grading an attempt's outcome
   * (was a paid request possibly written?) must ask the same question about the
   * same origin. Rediscovering coverage after a failure can answer differently
   * from what the attempt was dispatched under — a listing withdrawn mid-flight
   * would turn a submitted failure into a retry.
   */
  private dispatchedAttested(baseUrl: string, mode: EnclavaMode): boolean {
    if (mode === "off" || !this.transport) return false;
    let origin: string;
    try { origin = new URL(baseUrl).origin; } catch { return false; }
    const requires = this.transport.requiresAttestation;
    // A transport that cannot answer covers exactly its pinned origins; without
    // the method there is no narrower claim to make.
    return requires ? requires.call(this.transport, origin, mode) : this.transport.isPinned(origin);
  }

  async primeEnclavaProviders(force = false): Promise<Map<string, PromiseSettledResult<void>>> {
    return this.transport?.prime(force) ?? new Map();
  }

  protected providerFetch(baseUrl: string, mode: EnclavaMode): ProviderFetch {
    return mode === "off" || !this.transport ? ambientProviderFetch(baseUrl) : this.transport.fetch(new URL(baseUrl).origin, mode);
  }

  /**
   * Choose the dispatch for one provider operation and say what it is, from a
   * single reading of the policy.
   *
   * The two answers must come from one decision. Asking "may I dispatch this
   * attested?" and then separately "was that attested?" lets a claim change in
   * between, and the second answer is what decides whether an ambiguous failure
   * may be retried.
   *
   * Inference is the operation that may not degrade. Under `required`, an
   * inference request is refused rather than sent over plain HTTPS even when the
   * origin's claim has just disappeared (the node we selected as an enclave is
   * not one any more; the honest answer is failure, not a paid ambient write).
   * Wallet and refund traffic is deliberately different: recovering an existing
   * balance does not require the node to attest, and that exception is passed in
   * explicitly so it is never inherited by inference.
   */
  private selectProviderDispatch(
    baseUrl: string, mode: EnclavaMode, operation: { inference: boolean },
  ): { fetch: ProviderFetch; attested: boolean } {
    const transport = this.transport;
    if (mode === "off" || !transport) {
      return { fetch: ambientProviderFetch(baseUrl), attested: false };
    }
    let origin: string;
    try { origin = new URL(baseUrl).origin; } catch {
      return { fetch: ambientProviderFetch(baseUrl), attested: false };
    }
    const requires = transport.requiresAttestation;
    const attested = requires ? requires.call(transport, origin, mode) : transport.isPinned(origin);
    if (attested) return { fetch: transport.fetch(origin, mode), attested: true };
    if (operation.inference && mode === "required") {
      // No attested dispatch for a request `required` says must be attested.
      // Refuse before any byte is written, so the failure stays retryable
      // elsewhere without having paid this provider.
      return {
        attested: true,
        fetch: async () => {
          throw new ProviderPrewriteError(
            `No attested transport covers ${baseUrl} under required mode`,
          );
        },
      };
    }
    return { fetch: ambientProviderFetch(baseUrl), attested: false };
  }

  private treatAsTee(baseUrl: string, mode: EnclavaMode): boolean {
    return this.dispatchedAttested(baseUrl, mode);
  }

  private _assertModeAllowsProvider(baseUrl: string, mode: EnclavaMode): void {
    if (mode === "required" && !this.isEnclavaPinned(baseUrl)) throw new EnclavaNotEligibleError(mode, "no-enclave-claim", baseUrl);
  }

  protected async _assertFundingReady(baseUrl: string, mode: EnclavaMode, signal?: AbortSignal): Promise<void> {
    if (this.treatAsTee(baseUrl, mode)) await this.transport!.assertReady(new URL(baseUrl).origin, mode, signal);
    throwIfFundingAborted(signal);
  }

  /**
   * @deprecated The client has a single payment mode.
   */
  getMode(): RoutstrClientMode {
    return "apikeys";
  }

  /** The configured lifecycle driver, for wrappers creating an ingress context. */
  getRequestLifecycleDriver(): RequestLifecycleDriver | undefined {
    return this.requestLifecycleDriver;
  }

  getDebugLevel(): DebugLevel {
    return this.debugLevel;
  }

  setDebugLevel(level: DebugLevel): void {
    this.debugLevel = level;
  }

  private _log(callLogger: SdkLogger | undefined, level: "DEBUG" | "WARN" | "ERROR", ...args: unknown[]): void {
    const logger = callLogger ?? this.logger;
    const levelPriority: Record<DebugLevel, number> = {
      DEBUG: 0,
      WARN: 1,
      ERROR: 2,
    };

    if (levelPriority[level] >= levelPriority[this.debugLevel]) {
      switch (level) {
        case "DEBUG":
          logger.log(...args);
          break;
        case "WARN":
          logger.warn(...args);
          break;
        case "ERROR":
          logger.error(...args);
          break;
      }
    }
  }

  /**
   * Get the CashuSpender instance
   */
  getCashuSpender(): CashuSpender {
    return this.cashuSpender;
  }

  /**
   * Get the BalanceManager instance
   */
  getBalanceManager(): BalanceManager {
    return this.balanceManager;
  }

  /**
   * Get the ProviderManager instance
   */
  getProviderManager(): ProviderManager {
    return this.providerManager;
  }

  /**
   * Check if the client is currently busy (in critical section)
   */
  get isBusy(): boolean {
    return this.cashuSpender.isBusy;
  }

  /**
   * Route an API request to the upstream provider
   *
   * This is a simpler alternative to fetchAIResponse that just proxies
   * the request upstream without the streaming callback machinery.
   * Useful for daemon-style routing where you just need to forward
   * requests and get responses back.
   *
   * Accounting runs behind the response (`finalize()`), never in front of it.
   */
  async routeRequest(params: RouteRequestParams, operation?: EnclavaOperation): Promise<RoutstrResponse> {
    const mode = operation === undefined ? this.getEnclavaMode() : RoutingOperation.modeFor(operation, this);
    const eligible = shouldTrackRequestLifecycle(params.method, params.path);
    const lifecycle = params.lifecycle ?? (params.trackLifecycle !== false && eligible
      ? await beginRequestLifecycle({ driver: params.requestLifecycleDriver ?? this.requestLifecycleDriver,
          method: params.method, path: params.path, modelId: params.modelId,
          stream: Boolean((params.body as any)?.stream), mode: "apikeys", logger: params.logger ?? this.logger })
      : undefined);
    const controller = new AbortController();
    const abort = () => controller.abort(params.signal?.reason);
    if (lifecycle) params.signal?.addEventListener("abort", abort, { once: true });
    if (params.signal?.aborted) abort();
    const transportState: { nodeRequestId?: string; baseUrl?: string; attemptId?: string; errorType?: string; errorCode?: string } = {};
    // The scoped re-admission belongs to this request. Reading it off the
    // operation (not the client) is what lets a supplied client, and the
    // pre-write failover inside it, answer with the policy the caller chose.
    const reAdmitProvider = RoutingOperation.reAdmissionFor(operation, this);
    const local = { ...params, mode, lifecycle, signal: lifecycle ? controller.signal : params.signal, transportState,
      ...(reAdmitProvider ? { reAdmitProvider } : {}) };
    try {
      let response = await this._routeRequest(local) as RoutstrResponse;
      if (!lifecycle) { params.signal?.removeEventListener("abort", abort); return response; }
      response.requestId = lifecycle.requestId;
      response.nodeRequestId = response.headers.get("x-routstr-request-id") ?? undefined;
      // Fetch response headers may be immutable. Rewrap while retaining SDK metadata.
      const headers = new Headers(response.headers);
      headers.set("x-routstr-sdk-request-id", lifecycle.requestId);
      const original = response;
      response = rewrapRoutstrResponse(original, original.body, headers);
      const attemptId = ((original as any).lifecycleAttemptId ?? transportState.attemptId) as string | undefined;
      let terminal: Promise<void> | undefined;
      const finish = (outcome: "succeeded" | "failed" | "aborted", error?: unknown) => {
        if (terminal) return terminal;
        terminal = (async () => {
          params.signal?.removeEventListener("abort", onAbort);
          params.signal?.removeEventListener("abort", abort);
          if (attemptId) await lifecycle.updateAttempt(attemptId, {
            outcome: outcome === "failed" && original.ok ? "stream_error" : outcome,
            endedAt: Date.now(), ...(outcome === "failed" && original.ok ? { failurePhase: "stream" as const } : {}),
            upstreamResponseId: original.upstreamResponseId,
          });
          await lifecycle.event(isEventStreamContentType(original.headers.get("content-type"))
            ? outcome === "succeeded" ? "stream_completed" : outcome === "aborted" ? "stream_cancelled" : "stream_error"
            : "response_completed");
          await lifecycle.finish({ outcome, httpStatus: original.status,
            ...(((original as any).baseUrl ?? transportState.baseUrl) ? { finalBaseUrl: (original as any).baseUrl ?? transportState.baseUrl } : {}),
            ...(attemptId ? { finalAttemptId: attemptId } : {}),
            upstreamResponseId: original.upstreamResponseId,
            usageEntryId: (original as any).usageEntryId,
            errorType: outcome === "failed" ? transportState.errorType ?? (error instanceof Error ? error.name : undefined) : undefined,
            errorCode: outcome === "failed" ? transportState.errorCode : undefined });
        })();
        return terminal;
      };
      // Transport completion and accounting settlement are separate boundaries.
      let transportComplete = false;
      let accountingPromise: Promise<number> | undefined;
      const accounting = () => accountingPromise ??= Promise.resolve().then(() => original.finalize?.() ?? 0);
      let settlement: Promise<void> | undefined;
      const logSettlementError = (error: unknown) => this._log(params.logger, "ERROR", "[RoutstrClient] stream settlement failed:", error);
      let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
      let streamReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      const onAbort = () => {
        if (transportComplete) return;
        void finish("aborted").then(() => {
          try { streamController?.error(params.signal?.reason); } catch { /* already closed */ }
          void streamReader?.cancel().catch(() => {});
        });
      };
      if (!original.ok || !isEventStreamContentType(original.headers.get("content-type")) || !original.body) {
        await finish(params.signal?.aborted ? "aborted" : original.ok ? "succeeded" : "failed");
        // No stream to release it later, and no per-chunk re-arm to drive it.
        (original as any).releaseDeadline?.();
        return response;
      }
      const reader = response.body!.getReader();
      streamReader = reader;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) { streamController = controller; },
        async pull(controller) {
          try {
            const result = await reader.read();
            if (result.done) {
              transportComplete = true;
              params.signal?.removeEventListener("abort", onAbort);
              params.signal?.removeEventListener("abort", abort);
              // Deliver EOF before the wallet read / usage persistence. Keep the
              // settlement observable through finalize(), even if it is ignored.
              controller.close();
              // The stream ended: stop the idle clock so its timer cannot fire
              // while accounting settles behind the response.
              (original as any).releaseDeadline?.();
              settlement = accounting().then(
                () => finish((original as any).streamError ? "failed" : "succeeded"),
                async error => { await finish("failed", error); throw error; },
              );
              void settlement.catch(logSettlementError);
            } else controller.enqueue(result.value);
          } catch (error) {
            await finish(params.signal?.aborted ? "aborted" : "failed", error);
            (original as any).releaseDeadline?.();
            controller.error(error);
          }
        },
        async cancel(reason) {
          controller.abort(reason);
          (original as any).releaseDeadline?.();
          await finish("aborted");
          void reader.cancel(reason).catch(() => {});
        },
      }, { highWaterMark: 0 });
      response = rewrapRoutstrResponse(original, stream, headers);
      response.finalize = async () => {
        try {
          return await accounting();
        } finally {
          if (settlement) await settlement;
          if (terminal) await terminal;
        }
      };
      params.signal?.addEventListener("abort", onAbort, { once: true });
      if (params.signal?.aborted) onAbort();
      return response;
    } catch (error) {
      params.signal?.removeEventListener("abort", abort);
      await lifecycle?.finish({ outcome: params.signal?.aborted || (error as any)?.name === "AbortError" ? "aborted" : "failed",
        errorType: transportState.errorType ?? (error instanceof Error ? error.name : undefined),
        errorCode: transportState.errorCode,
        ...(transportState.baseUrl ? { finalBaseUrl: transportState.baseUrl } : {}),
        ...(transportState.attemptId ? { finalAttemptId: transportState.attemptId } : {}) });
      if (error && typeof error === "object" && lifecycle) {
        // SDK error classes historically use requestId for the node correlation.
        const e = error as any;
        e.nodeRequestId = transportState.nodeRequestId ?? e.nodeRequestId ?? e.requestId;
        e.requestId = lifecycle.requestId;
      }
      throw error;
    }
  }

  /**
   * The usage row and the key balance of an upstream error a confidential
   * session returned: the charge is the verified receipt's
   * (`confidentialSettled`, also in `x-routstr-cost-msats`).
   */
  private async _accountConfidentialUpstreamError(
    params: RouteRequestParams & { mode: EnclavaMode },
    prepared: Awaited<ReturnType<RoutstrClient["_prepareRoutedRequest"]>>
  ): Promise<number> {
    const source = prepared.response;
    const settlement = (await (source as any).confidentialSettled?.catch(() => undefined)) as
      | { costMsats?: unknown }
      | undefined;
    // Headers only: the body is the caller's to read.
    const headers = new Headers(source.headers);
    const cost = settlement?.costMsats;
    if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) {
      headers.set("x-routstr-cost-msats", String(cost));
    }
    const response = new Response(null, { status: source.status, headers });
    const satsSpent = await this._handlePostResponseBalanceUpdate({
      sessionId: params.sessionId,
      logger: params.logger,
      mode: params.mode,
      token: prepared.tokenUsed,
      baseUrl: prepared.baseUrlUsed,
      response,
      responseBody: null,
      modelId: prepared.modelId,
      lifecycleRequestId: params.lifecycle?.requestId,
      clientApiKey: prepared.clientApiKey,
    });
    (source as any).satsSpent = satsSpent;
    if ((response as any).usageEntryId !== undefined) (source as any).usageEntryId = (response as any).usageEntryId;
    return satsSpent;
  }

  private async _routeRequest(params: RouteRequestParams & { mode: EnclavaMode }): Promise<Response> {
    // Refuse before any credential or deposit: the confidential transport
    // only speaks chat completions and image generation, and must never
    // fall back to plaintext.
    if (params.confidential && !isConfidentialEndpoint(params.method, params.path)) {
      throw new Error(
        `confidential mode supports only POST /v1/chat/completions and /v1/images/generations, not ${params.method} ${params.path}`
      );
    }
    const preparing = this._prepareRoutedRequestWithMintFailover(params);
    let prepared: Awaited<typeof preparing>;
    try {
      prepared = await awaitWithAbort(preparing, params.signal);
    } catch (error) {
      // An abort can win the race even if a transport ignores cancellation.
      void preparing.then(result => { result.releaseHold?.(); result.releaseDeadline?.(); }, () => {});
      throw error;
    }
    try {
      const contentType =
        prepared.response.headers.get("content-type") || "";
      const isSSE = isEventStreamContentType(contentType);

      // Error payment recovery is handled in _handleErrorResponse. There is no
      // successful usage to account for; keep finalization off passthrough errors.
      if ((prepared.response as any).passthrough) {
        // Except an upstream error through a confidential session: the node
        // settled it (the session fee, the abandon fee, or for a 5xx up to the
        // reservation) and its receipt names the charge, so it is accounted
        // like any settled request.
        if (prepared.response.headers.has("x-routstr-confidential-sid")) {
          const accounting = this._accountConfidentialUpstreamError(params, prepared).catch((error) => {
            this._log(params.logger, "ERROR", "[RoutstrClient] accounting a confidential upstream error failed:", error);
            return 0;
          });
          (prepared.response as any).finalize = () => accounting;
        }
        return prepared.response;
      }

      // Accounting never runs in front of the answer. A balance read or a usage
      // write is bookkeeping for a reply the caller has already paid for, so it
      // settles behind `finalize()` instead of holding the response: a node that
      // answers the request and then stalls on `/v1/wallet/info` would otherwise
      // delay (or, with an abort, discard) a completed answer.
      //
      // For SSE the body is only readable as the client consumes it, so usage
      // arrives through the inspector. A non-SSE body is read from its own copy
      // before the response is handed out: the caller may start reading the
      // moment this returns (`clone()` throws after that), and the reply's own
      // provider ID is published as `requestId`, which callers read straight
      // away. Accounting reuses the parsed body, so nothing is parsed twice.
      let jsonBody: unknown;
      const isImage = isImageContentType(contentType);
      if (!isSSE && !isImage) {
        try {
          jsonBody = await prepared.response.clone().json();
          const bodyResponseId = extractResponseId(jsonBody);
          if (bodyResponseId) {
            (prepared.response as RoutstrResponse).upstreamResponseId =
              bodyResponseId;
          }
        } catch (error) {
          // An expired body budget must not be swallowed with the other
          // legitimate read failures (EHBP/encrypted payloads, non-JSON
          // bodies). Handing back a response whose body is already dead would
          // report success for a request that failed, and record no fault.
          if (prepared.deadlineExpired?.() || isProviderDeadlineError(error)) throw error;
          // Encrypted (EHBP/Tinfoil) or non-JSON body: usage then comes from the
          // response headers, exactly as when accounting read the body itself.
          jsonBody = undefined;
        }
      }
      const accountingResponse = isSSE || isImage
        ? prepared.response
        : prepared.response.clone();
      copyAttestationMetadata(prepared.response, accountingResponse);

      // `requestId` is documented as immediately available, so publish it before
      // the response leaves: the SDK UUID when the request is tracked, otherwise
      // the provider ID already read from a non-SSE body. SSE supplies it later,
      // when the inspector sees one.
      const immediateRequestId =
        params.lifecycle?.requestId ??
        (prepared.response as RoutstrResponse).upstreamResponseId;
      if (immediateRequestId !== undefined) {
        (prepared.response as RoutstrResponse).requestId = immediateRequestId;
      }

      const runFinalize = async (): Promise<number> => {
        // A confidential response settles on the node after its body ends
        // (usage proof + charge); balance accounting must read it afterwards.
        // A failed settlement check already errored the response stream; the
        // balance is still re-read, since the node may have charged.
        const settlement = (await (prepared.response as any).confidentialSettled?.catch((error: unknown) => {
          // The message only: never the error object, whose fields are the
          // transport's.
          this._log(
            params.logger,
            "ERROR",
            "[RoutstrClient] confidential settlement check failed:",
            error instanceof Error ? `${error.name}: ${error.message}` : String(error)
          );
          return undefined;
        })) as { costMsats?: unknown } | undefined;
        // The node's charge from the verified receipt. A confidential chat
        // response carries no cost of its own (the provider's usage event
        // has none, and a stream's headers left before the receipt existed):
        // without this the request is accounted at 0 sats.
        if (
          typeof settlement?.costMsats === "number" &&
          Number.isFinite(settlement.costMsats) &&
          settlement.costMsats >= 0
        ) {
          try {
            if (!accountingResponse.headers.has("x-routstr-cost-msats")) {
              accountingResponse.headers.set("x-routstr-cost-msats", String(settlement.costMsats));
            }
          } catch {
            // Immutable headers: accounting falls back to the usage event.
          }
        }
        const { capturedUsage, capturedResponseId } = await prepared.usagePromise;
        const usage = capturedUsage ?? prepared.capturedUsage ??
          (!isSSE ? extractUsageFromResponseBody(jsonBody) ?? undefined : undefined);
        const upstreamResponseId = capturedResponseId ?? prepared.capturedResponseId;
        if (upstreamResponseId !== undefined) {
          (prepared.response as any).upstreamResponseId = upstreamResponseId;
        }
        const requestId = params.lifecycle?.requestId ?? upstreamResponseId;
        const satsSpent = await this._handlePostResponseBalanceUpdate({
          sessionId: params.sessionId,
          logger: params.logger, mode: params.mode,
          token: prepared.tokenUsed,
          baseUrl: prepared.baseUrlUsed,
          response: accountingResponse,
          responseBody: jsonBody,
          modelId: prepared.modelId,
          usage,
          lifecycleRequestId: params.lifecycle?.requestId,
          clientApiKey: prepared.clientApiKey,
        });
        (prepared.response as any).satsSpent = satsSpent;
        (prepared.response as RoutstrResponse).usage = usage;
        (prepared.response as any).requestId =
          requestId ?? (prepared.response as RoutstrResponse).upstreamResponseId;
        return satsSpent;
      };

      // Exposed as `finalize()` so a proxy can await accounting once it has
      // forwarded the body, and started now so accounting still happens when the
      // caller ignores it. `satsSpent` and `usage` are filled in when it settles.
      const finalizePromise = runFinalize()
        .catch((error) => {
          this._log(params.logger, "ERROR", "[RoutstrClient] response finalize failed:", error);
          return 0;
        })
        .finally(() => {
          // Accounting settles behind the body, but the deadline must outlive the
          // stream: its idle timer is re-armed per read and released by the
          // consumer at stream end/cancel (see releaseDeadline in _makeRequest).
          prepared.releaseHold?.();
        });
      (prepared.response as any).finalize = () => finalizePromise;
      return prepared.response;
    } catch (error) {
      // Includes failures before the eager finalizer has taken ownership.
      prepared.releaseHold?.();
      prepared.releaseDeadline?.();
      throw error;
    }
  }

  /**
   * Try the next eligible provider when a mint shortfall or a dead key with
   * an unresolved refund prevents funding this one.
   */
  private async _prepareRoutedRequestWithMintFailover(
    params: RouteRequestParams & { mode: EnclavaMode }
  ): Promise<Awaited<ReturnType<RoutstrClient["_prepareRoutedRequest"]>>> {
    let current = params;
    let previousPreflightBaseUrl = params.baseUrl;
    const attempted = new Set<string>();
    const triedModelPaths = new Set<string>();
    let failoverReason = "preflight_funding";
    // The first node that did not qualify for a confidential session: its
    // error is the one reported when no other node qualifies either.
    let firstQualifyError: unknown;
    const cooling: ConfidentialCooling = new Map();
    // Survives later hops: the deposit pointer belongs to the request, not to
    // the candidate that happened to fail last.
    let unresolvedTopUp: ProviderTopUpUnresolvedError | undefined;
    for (;;) {
      if (current.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
      try {
        if (current !== params) await current.lifecycle?.event("preflight_provider_failover", { from: previousPreflightBaseUrl, to: current.baseUrl, reason: failoverReason });
        previousPreflightBaseUrl = current.baseUrl;
        return await this._prepareRoutedRequest(current, attempted, unresolvedTopUp);
      } catch (caught) {
        throwIfFundingAborted(current.signal);
        // A node whose signed offer does not qualify (unreachable, not signed
        // by a pinned key, another upstream host, the model not priced, the
        // request not one it can pin): nothing was spent on it, so the next
        // confidential node is tried, as the failover path does for its
        // candidates. Never for a caller-pinned provider or model path, and
        // never for a failure that is this client's own.
        if (
          caught !== null &&
          typeof caught === "object" &&
          confidentialQualifyFailures.has(caught) &&
          current.confidential
        ) {
          // A probe's own failure replaces the cooldown error that skipped
          // the node earlier: the probe did ask it.
          if (current.confidentialOfferProbe === current.baseUrl) firstQualifyError = caught;
          firstQualifyError ??= caught;
          if (isLocalConfidentialFailure(caught)) throw unresolvedTopUp ?? firstQualifyError;
          if (current.confidentialOfferProbe !== current.baseUrl) noteConfidentialCooling(cooling, current.baseUrl, caught);
          const pinnedSelector = this._findModelPathHeader(current.headers ?? {});
          let next: string | null = null;
          if (current.modelId && !current.pinnedProvider && !(pinnedSelector && !current.autoModelPath)) {
            attempted.add(current.baseUrl);
            next = this._findNextBestProvider(
              current.modelId,
              current.baseUrl,
              attempted,
              await this._fundedMintUrls(),
              current.mode,
              true,
              current.reAdmitProvider
            );
            if (next && attempted.has(next)) next = null;
          }
          // Every candidate left is cooling: the one whose cooldown ends first.
          const probe = next ? undefined : takeConfidentialProbe(cooling);
          if (probe === current.baseUrl) {
            current = { ...current, confidentialOfferProbe: probe };
            continue;
          }
          next ??= probe ?? null;
          if (!next) throw unresolvedTopUp ?? firstQualifyError;
          this._log(params.logger,
            "WARN",
            `[RoutstrClient] routeRequest: ${current.baseUrl} does not qualify for a confidential session; trying ${next}`,
            caught instanceof Error ? caught.message : String(caught)
          );
          failoverReason = "confidential_not_qualified";
          // An SDK-chosen model path belongs to the node it was chosen for.
          current = {
            ...current,
            baseUrl: next,
            headers: Object.fromEntries(
              Object.entries(current.headers ?? {}).filter(
                ([name]) => name.toLowerCase() !== MODEL_PATH_HEADER
              )
            ),
            autoModelPath: undefined,
            confidentialOfferProbe: probe,
          };
          continue;
        }
        if (!(caught instanceof PreflightFundingError)) throw caught;
        const error = caught.failure;
        failoverReason = "preflight_funding";
        // A throttled node gets funded over Lightning, not abandoned for
        // another provider; a pending Lightning invoice also must not fund a
        // second provider. A throttled node whose Lightning fallback already
        // failed with no invoice open is out of funding options, so let the
        // ordinary provider failover below run.
        if ((isThrottledFunding(error) && !isLightningFailedFunding(error)) ||
          isLightningPendingFunding(error)) throw error;
        if (isProviderTopUpUnresolvedError(error)) {
          unresolvedTopUp = keepUnresolvedTopUp(unresolvedTopUp, error);
        }
        // A blocked deposit does not establish that the node is down, but it
        // does rule it out for funding, so it earns a provider-wide strike and
        // a skip for the rest of this request.
        if (isProviderPrewriteError(error) || isProviderTopUpUnresolvedError(error)) {
          if (proofBackoffMs(error) === 0) {
            this.providerManager.markFailed(current.baseUrl, isEnclavaPrewriteError(error) ? error.code : error.name);
          }
        }
        const reason = isProviderPrewriteError(error) ? "provider_prewrite"
          : isProviderTopUpUnresolvedError(error) ? "provider_topup_unresolved"
          : isRefundPendingKeyError(error) ? "refund_pending" : "provider_mint_balance";
        await current.lifecycle?.event("preflight_funding_failed", { reason }, { baseUrl: current.baseUrl });
        const selector = this._findModelPathHeader(current.headers ?? {});
        // A caller pin fixes the origin. Otherwise rank alternatives in the caller's mode.
        if (current.pinnedProvider || (selector && !current.autoModelPath)) {
          throw unresolvedTopUp ?? error;
        }
        attempted.add(current.baseUrl);
        if (!current.modelId) throw unresolvedTopUp ?? error;
        // Prefer providers the funded mints can already pay. A provider that
        // needs a fresh bootstrap key is still a candidate: the deposit is
        // sized by this request, exactly as for any other provider.
        const fundedMints = await this._fundedMintUrls();
        if (current.autoModelPath) {
          triedModelPaths.add(modelPathCandidateKey(
            current.baseUrl, current.autoModelPath.selector
          ));
          const [next] = await this.providerManager.getModelPathProviderRanking(
            current.modelId,
            {
              excludeBaseUrls: attempted,
              excludeModelPaths: triedModelPaths,
              acceptableMintUrls: fundedMints,
              ...this._enclavaRankingOptions(current.mode, current.reAdmitProvider),
            }
          );
          const nextSelector = next?.selector;
          const headers = Object.fromEntries(
            Object.entries(current.headers ?? {}).filter(
              ([name]) => name.toLowerCase() !== MODEL_PATH_HEADER
            )
          );
          if (!next || !nextSelector) {
            // No fundable model-path route left: degrade to the ordinary
            // price ranking unpinned rather than failing the request.
            const fallback = this._findNextBestProvider(
              current.modelId,
              current.baseUrl,
              attempted,
              fundedMints,
              current.mode,
              Boolean(current.confidential),
              current.reAdmitProvider
            );
            if (!fallback || attempted.has(fallback)) throw unresolvedTopUp ?? error;
            this._log(params.logger,
              "WARN",
              `[RoutstrClient] routeRequest: ${reason} on ${current.baseUrl} and no model-path route left; failing over unpinned to ${fallback}`
            );
            current = {
              ...current,
              baseUrl: fallback,
              headers,
              autoModelPath: undefined,
            };
            continue;
          }
          current = {
            ...current,
            baseUrl: next.baseUrl,
            headers: { ...headers, [MODEL_PATH_HEADER]: nextSelector },
            autoModelPath: {
              selector: nextSelector,
              satsPricing: next.satsPricing ?? undefined,
              limits: next.limits,
            },
          };
          continue;
        }
        const nextProvider = this._findNextBestProvider(
          current.modelId,
          current.baseUrl,
          attempted,
          fundedMints,
          current.mode,
          Boolean(current.confidential),
          current.reAdmitProvider
        );
        if (!nextProvider || attempted.has(nextProvider)) throw unresolvedTopUp ?? error;
        this._log(params.logger,
          "WARN",
          `[RoutstrClient] routeRequest: ${reason} on ${current.baseUrl}; failing over to ${nextProvider}`
        );
        current = { ...current, baseUrl: nextProvider };
      }
    }
  }

  /** The mints the wallet holds a balance on (no trailing slash). */
  private async _fundedMintUrls(): Promise<string[]> {
    return Object.entries(await this.walletAdapter.getBalances())
      .filter(([, balance]) => typeof balance === "number" && balance > 0)
      .map(([mintUrl]) => (mintUrl.endsWith("/") ? mintUrl.slice(0, -1) : mintUrl));
  }

  private async _prepareRoutedRequest(
    params: RouteRequestParams & { mode: EnclavaMode },
    priorExclusions?: ReadonlySet<string>,
    priorUnresolvedTopUp?: ProviderTopUpUnresolvedError,
  ): Promise<{
    response: Response;
    tokenUsed: string;
    baseUrlUsed: string;
    modelId?: string;
    capturedUsage?: UsageTrackingData;
    capturedResponseId?: string;
    clientApiKey?: string;
    usagePromise: Promise<{
      capturedUsage?: UsageTrackingData;
      capturedResponseId?: string;
    }>;
    releaseHold?: () => void;
    /** Stops the per-attempt inference deadline. Must outlive the stream. */
    releaseDeadline?: () => void;
    /** True when a local budget (not the caller) ended this attempt. */
    deadlineExpired?: () => boolean;
  }> {
    const {
      path: requestPath,
      method,
      body,
      headers = {},
      baseUrl,
      mintUrl,
      modelId,
      clientApiKey: providedClientApiKey,
      userCacheSecret: providedUserCacheSecret,
    } = params;

    this._assertModeAllowsProvider(baseUrl, params.mode);
    providerRequestUrl(baseUrl, requestPath);
    const userCacheSecret = providedUserCacheSecret ?? this.userCacheSecret;

    // Extract clientApiKey for tracking. Only explicitly allowed routing headers
    // may be forwarded; client credentials must never replace SDK payment auth.
    const clientApiKey =
      providedClientApiKey ?? this._extractClientApiKey(headers);

    let requiredSats = 1;
    let selectedModel: Model | undefined;
    let requestMaxTokens: number | undefined;
    if (modelId) {
      const providerModel = await this.providerManager.getModelForProvider(
        baseUrl,
        modelId
      );
      selectedModel = providerModel ?? undefined;
    }

    // A confidential request: the node must hold a valid offer for the model
    // before a token is spent on it, and the request must be one the session
    // can pin under that offer; the offer also sizes the deposit. The model
    // is the id the body will carry to this node (its own spelling of the
    // caller's id, see the body rewrite below), which is what its offer prices.
    const confidentialImages =
      params.confidential !== undefined && confidentialKind(requestPath) === "images";
    const confidentialModelId = params.confidential
      ? this._confidentialBodyModelId(body, headers, selectedModel)
      : undefined;
    const confidentialOffer = params.confidential
      ? await qualifyConfidentialNode(
          baseUrl,
          confidentialModelId,
          params.confidential,
          confidentialImages ? "images" : "chat",
          body,
          params.confidentialOfferProbe === baseUrl
        ).catch((error: unknown) => {
          // Nothing was spent on this node: the caller may try another one.
          if (error !== null && typeof error === "object") confidentialQualifyFailures.add(error);
          throw error;
        })
      : undefined;

    if (modelId) {
      if (selectedModel) {
        const requestMessages = Array.isArray(
          (body as { messages?: unknown })?.messages
        )
          ? ((body as { messages?: unknown }).messages as any[])
          : [];
        const requestBodyForPricing = (body ?? {}) as Record<string, unknown>;
        // The completion budget the node will price against: the largest cap
        // the request declares across `max_tokens`, `max_completion_tokens`
        // (the OpenAI-standard chat field routstrd injects as its default
        // cap) and `max_output_tokens` (Responses API). Undefined prices at
        // the provider's worst-case max_completion_cost.
        // A confidential session pins the smallest limit the caller set.
        requestMaxTokens = params.confidential
          ? callerMaxTokens(requestBodyForPricing)
          : completionCapFromBody(requestBodyForPricing);

        this._log(params.logger,
          "DEBUG",
          "[RoutstrClient] generic request pricing input",
          {
            modelId: selectedModel.id,
            messageCount: requestMessages.length,
            maxTokens: requestMaxTokens,
          }
        );

        requiredSats = params.confidential
          ? confidentialRequiredSats(selectedModel, requestMaxTokens, confidentialOffer) ??
            this.providerManager.getRequiredSatsForModel(
              selectedModel,
              [],
              requestMaxTokens,
              { model: selectedModel.id, max_tokens: requestMaxTokens },
              params.autoModelPath?.satsPricing
            )
          : this.providerManager.getRequiredSatsForModel(
          selectedModel,
          requestMessages,
          requestMaxTokens,
          requestBodyForPricing,
          params.autoModelPath?.satsPricing,
          params.autoModelPath?.limits
        );
      }
    }

    if (params.mode === "required" && modelId && !selectedModel) {
      throw new EnclavaNotEligibleError(params.mode, "no-eligible-provider");
    }
    // A confidential image request: the deposit is the signed per-image price.
    if (confidentialImages) {
      const imageSats = confidentialImageRequiredSats(
        confidentialOffer,
        String(confidentialModelId ?? ""),
        (body ?? {}) as Record<string, unknown>
      );
      if (imageSats !== undefined) requiredSats = imageSats;
    }

    let requestBody = body;
    if (body && typeof body === "object") {
      const bodyObj = body as Record<string, unknown>;
      // `stream` is OpenAI request vocabulary. Only normalize it on endpoints
      // that define it: strict non-chat endpoints (e.g. /v1/systemone) reject
      // unknown fields with a 400, so adding it there breaks the request.
      if (isOpenAiJsonBodyPath(requestPath) && !bodyObj.stream) {
        requestBody = { ...bodyObj, stream: false };
      }
    }

    // Keep the opaque selector in baseHeaders so request retries preserve it.
    // A caller-supplied selector is never forwarded to a different provider:
    // failover is disabled for caller-pinned requests in _handleErrorResponse.
    // An SDK auto-pin (params.autoModelPath) may fail over, with the selector
    // swapped for one the next node advertised.
    // Never spread incoming headers: Authorization, cookies, etc. belong
    // to the caller, not the upstream payment connection.
    const baseHeaders = this._buildBaseHeaders();
    const modelPathSelector = this._findModelPathHeader(headers);
    if (modelPathSelector) {
      baseHeaders[MODEL_PATH_HEADER] = modelPathSelector;
    }
    // anthropic-beta describes the body, not the caller: without it a node's
    // native Anthropic upstream rejects beta fields (context_management,
    // safeguards, thinking.display "updates", ...) with a 400.
    // Session hints also belong in baseHeaders (not just final headers) so the
    // same values survive a retry or failover that rebuilds payment auth.
    for (const [name, value] of Object.entries(headers)) {
      const lower = name.toLowerCase();
      if (!FORWARDED_INFERENCE_HEADERS.has(lower)) continue;
      const text = String(value);
      if (!isForwardableHeaderValue(text)) {
        this._log(params.logger,
          "WARN",
          `[RoutstrClient] dropping ${lower}: not a forwardable header value`
        );
        continue;
      }
      baseHeaders[lower] = text;
    }

    // Forward the provider-native model id when selection resolved through a
    // static mapping: mapped providers only know their own id, so the
    // caller-facing canonical id would 400/404 upstream. Only touches JSON
    // bodies that already carry a string `model` field.
    // A pinned model path outranks the mapping: the node validates the body's
    // model against the selector's model-id byte for byte, and a route may be
    // advertised under a different spelling than the catalog entry selection
    // resolved to — the direct Venice route is filed only as
    // deepseek-v4-1-flash while the catalog lists deepseek-v4.1-flash
    // (observed live: 400 "x-routstr-model-path selects model
    // 'deepseek-v4-1-flash' but the request asks for 'deepseek-v4.1-flash'").
    const pinnedSelectorModelId = modelPathSelector
      ? selectorModelId(modelPathSelector)
      : null;
    const targetBodyModelId = pinnedSelectorModelId ?? selectedModel?.id;
    if (
      targetBodyModelId &&
      requestBody &&
      typeof requestBody === "object"
    ) {
      const bodyObj = requestBody as Record<string, unknown>;
      if (
        typeof bodyObj.model === "string" &&
        bodyObj.model !== targetBodyModelId
      ) {
        requestBody = { ...bodyObj, model: targetBodyModelId };
      }
    }

    // ─── Tinfoil EHBP: attest BEFORE spending tokens ──────
    const tinfoilEnabled = Boolean(modelId && isTinfoilModel(modelId));

    if (tinfoilEnabled) {
      this._log(params.logger,
        "DEBUG",
        `[RoutstrClient] Attesting Tinfoil model ${modelId} before spend`
      );

      const { verification } = await prepareTinfoilClient({ baseUrl });

      this._log(params.logger,
        "DEBUG",
        `[RoutstrClient] Tinfoil attestation passed, enclave=${verification.enclaveHost}, codeFingerprint=${verification.codeFingerprint.slice(0, 16)}...`
      );

      // The attested enclave expects the bare model id (e.g. "kimi-k2-6"),
      // not the caller-facing routstr id (e.g. "tinfoil-kimi-k2-6").
      // The full id is sent in the X-Routstr-Model header for proxy-side lookup.
      if (requestBody && typeof requestBody === "object" && modelId) {
        requestBody = {
          ...(requestBody as Record<string, unknown>),
          model: this._upstreamBodyModelId(modelId, tinfoilEnabled),
        };
      }
    }

    throwIfFundingAborted(params.signal);

    const { token, selectedMintUrl, excludeMints, cashuExcludeMints } = await (async () => {
      try {
        await this._assertFundingReady(baseUrl, params.mode, params.signal);
        // Surface an unresolved TEE top-up before an empty local wallet masks
        // it and prevents fallback to a provider that already holds credit.
        if (this.treatAsTee(baseUrl, params.mode) && !this.storageAdapter.getApiKey(baseUrl)) {
          this.balanceManager.assertNoUnresolvedTopUp(baseUrl);
        }
        await this._checkBalance(baseUrl, params.signal);
        const spendResult = await this._spendToken({
          logger: params.logger, mode: params.mode,
          mintUrl, amount: requiredSats, baseUrl, signal: params.signal,
        });

        // Wait for a necessary top-up; ordinary providers may refill the
        // margin in the background when the key can cover the request.
        await this._topUpIfNeeded({
          logger: params.logger, mode: params.mode,
          ...spendResult, baseUrl, mintUrl, requiredSats, signal: params.signal,
        });
        return spendResult;
      } catch (error) {
        if (isProviderPrewriteError(error) || isProviderMintBalanceError(error) || isThrottledFunding(error) || isLightningPendingFunding(error) || isRefundPendingKeyError(error) || isProviderTopUpUnresolvedError(error)) {
          throw new PreflightFundingError(error);
        }
        throw error;
      }
    })();

    // Build final request headers (auth + Tinfoil model hint)
    const finalHeaders = this._withAuthAndTinfoilHeaders(
      baseHeaders,
      token,
      tinfoilEnabled,
      modelId
    );

    const response = await this._makeRequest({
      path: requestPath,
      method,
      body: method === "GET" ? undefined : requestBody,
      baseUrl,
      mintUrl,
      token,
      requiredSats,
      headers: finalHeaders,
      baseHeaders,
      selectedModel,
      selectedMintUrl,
      excludeMints, cashuExcludeMints,
      maxTokens: requestMaxTokens,
      tinfoilEnabled,
      userCacheSecret,
      tinfoilCacheSecretPath: this.tinfoilCacheSecretPath,
      signal: params.signal,
      reservedBalanceWaitMs: params.reservedBalanceWaitMs,
      deadlines: params.deadlines,
      lifecycle: params.lifecycle,
      transportState: params.transportState,
      // The SDK auto-pin marker must reach _handleErrorResponse to
      // distinguish an SDK-pinned selector (may fail over) from a
      // caller-pinned one (never does). Retry call sites inside
      // _handleErrorResponse spread ...params, so this is the single place
      // it can get lost.
      autoModelPath: params.autoModelPath,
      pinnedProvider: params.pinnedProvider,
      // Carried into every attempt and every retry so pre-write failover asks
      // the same admission question initial selection did.
      reAdmitProvider: params.reAdmitProvider,
      logger: params.logger, mode: params.mode,
      requestedModelId: modelId,
      confidential: params.confidential,
      ...(priorExclusions?.size || priorUnresolvedTopUp ? { failures: {
        attemptedProviders: new Set(priorExclusions ?? []),
        providerWideExclusions: new Set(priorExclusions ?? []),
        ...(priorUnresolvedTopUp ? { topUpUnresolved: priorUnresolvedTopUp } : {}),
        statuses: [], errors: [],
      } } : {}),
    });

    try {
      const baseUrlUsed = (response as any).baseUrl || baseUrl;
      const tokenUsed = (response as any).token || token;

      const contentType = response.headers.get("content-type") || "";
      let processedResponse = response;
      let capturedUsage: UsageTrackingData | undefined;
      let capturedResponseId: string | undefined;
      let usagePromise: Promise<{
        capturedUsage?: UsageTrackingData;
        capturedResponseId?: string;
      }> = Promise.resolve({});

      if (
        !(response as any).passthrough &&
        isEventStreamContentType(contentType) &&
        response.body
      ) {
        // Tee the upstream Web stream: one branch goes untouched to the client,
        // the other is consumed by an inspector that extracts usage / responseId.
        const [clientStream, inspectStream] = response.body.tee();
        const requestResponseLogId = (response as any).requestResponseLogId as
          | string
          | undefined;
        // Raw logging is off for confidential responses unless the request
        // opted in (see `_makeRequest`).
        const logSink: RequestResponseLogSink | undefined = (response as any)
          .requestResponseLogSuppressed
          ? undefined
          : this.requestResponseLogSink;

        const stopInspection = new AbortController();
        const reader = clientStream.getReader();
        const finishStream = () => (response as any).releaseDeadline?.();
        const callerStream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { done, value } = await reader.read();
              if (done) { finishStream(); controller.close(); }
              else controller.enqueue(value);
            } catch (error) {
              finishStream();
              controller.error(error);
            }
          },
          cancel(reason) {
            // A tee only cancels its source once both branches stop. Cancel
            // accounting too, even without request lifecycle tracking.
            stopInspection.abort(reason);
            finishStream();
            return reader.cancel(reason);
          },
        }, { highWaterMark: 0 });
        processedResponse = new Response(callerStream, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
        copyAttestationMetadata(response, processedResponse);

        (processedResponse as any).lifecycleAttemptId = (response as any).lifecycleAttemptId;
        (processedResponse as any).baseUrl = (response as any).baseUrl;
        (processedResponse as any).token = (response as any).token;
        (processedResponse as any).releaseDeadline = (response as any).releaseDeadline;
        (processedResponse as any).deadlineExpired = (response as any).deadlineExpired;
        (processedResponse as any).selectedMintUrl =
          (response as any).selectedMintUrl;
        (processedResponse as any).requestResponseLogId = requestResponseLogId;
        (processedResponse as any).requestResponseLogSuppressed = (
          response as any
        ).requestResponseLogSuppressed;
        // finalize() awaits a confidential response's settlement through this.
        (processedResponse as any).confidentialSettled = (
          response as any
        ).confidentialSettled;

        usagePromise = inspectSSEWebStream(
          inspectStream,
          (usage) => {
            capturedUsage = usage;
            (processedResponse as RoutstrResponse).usage = usage;
          },
          (responseId) => {
            capturedResponseId = responseId;
            (processedResponse as any).upstreamResponseId = responseId;
          },
          {
            signal: stopInspection.signal,
            onErrorEnvelope: () => { (processedResponse as any).streamError = true; },
            onRawChunk: (_chunk, sequence, text) => {
              void logSink?.logResponseChunk?.(
                requestResponseLogId,
                sequence,
                text
              );
            },
          }
        ).then(async (result) => {
          await logSink?.logResponseEnd?.(requestResponseLogId);
          return result;
        }).catch(async (error) => {
          await logSink?.logResponseError?.(requestResponseLogId, error);
          throw error;
        });

        (processedResponse as any).usagePromise = usagePromise;
      }

      return {
        response: processedResponse,
        tokenUsed,
        baseUrlUsed,
        modelId,
        capturedUsage,
        capturedResponseId,
        clientApiKey,
        usagePromise,
        releaseHold: (response as any).releaseHold,
        releaseDeadline: (response as any).releaseDeadline,
        deadlineExpired: (response as any).deadlineExpired,
      };
    } catch (error) {
      (response as any).releaseHold?.();
      throw error;
    }
  }

  /**
   * Extract clientApiKey from the inbound request headers if present.
   *
   * The key identifies which configured client made the call (usage
   * attribution); it is never forwarded as payment auth. Transports disagree
   * about where a key belongs: OpenAI-style clients send
   * `Authorization: Bearer <key>`, while Anthropic-style ones send
   * `x-api-key: <key>` — the Anthropic SDKs put `apiKey` there and reserve
   * `Authorization` for an OAuth `authToken`. Accept both spellings, so a
   * request routed over the Anthropic transport is attributed to its client
   * instead of being recorded as `unknown`.
   */
  private _extractClientApiKey(
    headers: Record<string, string>
  ): string | undefined {
    const authHeader = headers["Authorization"] || headers["authorization"];
    if (authHeader?.startsWith("Bearer ")) {
      const extractedKey = authHeader.slice(7);
      if (extractedKey) return extractedKey;
    }
    // Header names arrive lower-cased from Node's IncomingMessage; scan
    // case-insensitively anyway so callers passing their own map work too.
    for (const [name, value] of Object.entries(headers)) {
      if (name.toLowerCase() !== "x-api-key") continue;
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return undefined;
  }

  /**
   * Make the API request with failover support
   */
  private async _makeRequest(params: {
    path: string;
    method: string;
    body?: unknown;
    selectedModel?: Model;
    baseUrl: string;
    mintUrl: string;
    /** Actual mint used for this token; mintUrl is only the preference. */
    selectedMintUrl?: string;
    /** Mints excluded on every rail while handling this request (hard rejection). */
    excludeMints?: string[];
    /** Mints excluded from Cashu only for this request; they may still pay a Lightning melt. */
    cashuExcludeMints?: string[];
    token: string;
    requiredSats: number;
    maxTokens?: number;
    headers: Record<string, string>;
    baseHeaders: Record<string, string>;
    retryCount?: number;
    reservedBalanceWaitMs?: number;
    reservationWait?: ReservationWaitState;
    /**
     * Same-provider retries already spent for `baseUrl` after transient socket
     * failures. Reset to 0 whenever the request moves to another provider.
     */
    networkRetryCount?: number;
    /** Route the request body through Tinfoil SecureClient.fetch (EHBP). */
    tinfoilEnabled?: boolean;
    /** Run the request as a confidential-upstream session. */
    confidential?: ConfidentialRequestOptions;
    /** Secret scoping Tinfoil's prompt cache for this request. */
    userCacheSecret?: string;
    /** File path for the persisted default secret (client-level). */
    tinfoilCacheSecretPath?: string;
    /** Optional: abort the in-flight request. */
    signal?: AbortSignal;
    /** Local per-attempt budgets; see RouteRequestParams.deadlines. */
    deadlines?: InferenceDeadlines;
    /** SDK-pinned model path for this request, if any. */
    autoModelPath?: ModelPathPin;
    /** Caller forced a provider: never fail over to another node. */
    pinnedProvider?: boolean;
    mode: EnclavaMode;
    /**
     * This request's scoped review re-admission, snapshotted from the
     * operation. Present only in `auto` and `required`; absent means no
     * bypass.
     */
    reAdmitProvider?: (baseUrl: string) => boolean;
    logger?: SdkLogger;
    /**
     * The model id the caller originally requested. Cooldown keys, failover
     * candidate search and per-provider model lookup are all keyed by this
     * id (canonicalized) rather than selectedModel.id, which is just the
     * current provider's native spelling and differs between nodes.
     */
    requestedModelId?: string;
    /** (node, canonical path) candidates already attempted in this request. */
    triedModelPaths?: string[];
    failures?: RequestFailures;
    lifecycle?: RequestLifecycleContext;
    transportState?: { nodeRequestId?: string; baseUrl?: string; attemptId?: string; errorType?: string; errorCode?: string };
    attemptKind?: "mint_retry";
  }): Promise<Response> {
    const { path, method, body, baseUrl, token, headers, tinfoilEnabled, signal } = params;
    this._assertModeAllowsProvider(baseUrl, params.mode);

    // Bail out early if already aborted.
    if (signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }

    // Local budgets for this attempt. `signal` from here on is the composed
    // one, so the fetch AND the body read are both bounded: a provider that
    // accepts the connection and then goes quiet no longer holds the request
    // until the runtime's ~300 s network timeout.
    //
    // Not for a confidential attempt: its transport has its own limits for
    // every phase and takes the caller's signal, and a local timeout would
    // send the request down the network-failure path, which fails over. Once
    // the body was released to the provider, a failover would run (and pay
    // for) the request a second time on another node.
    const deadline = createDeadlineHandle({
      signal,
      deadlines: params.confidential
        ? { ttfbMs: 0, idleMs: 0, bodyMs: 0 }
        : params.deadlines,
      baseUrl,
      // Only a streaming request has a meaningful "first byte" of its own: for
      // `stream: false` the headers do not arrive until generation finishes, so
      // the short headers budget would kill a legitimately slow answer. Those
      // get the (disabled by default) body budget instead.
      streaming: (body as { stream?: unknown } | undefined)?.stream === true,
    });
    const attemptSignal = deadline.signal;

    // Wire-only transforms belong here: params.body stays intact for retries.
    // EHBP attempts use their enclave's advertised effort map. Ordinary chat
    // attempts adapt replay only for an explicitly identified upstream.
    const attemptBody = tinfoilEnabled
      ? applyTinfoilReasoningEffort(body, params.selectedModel?.reasoning)
      : method === "POST"
        ? applyAttemptReasoningReplay(body, path, this._findModelPathHeader(params.baseHeaders))
        : body;
    const requestBodyText =
      attemptBody === undefined || method === "GET"
        ? undefined
        : JSON.stringify(attemptBody);
    const previousUrl = params.transportState?.baseUrl;
    if (previousUrl) await params.lifecycle?.event(previousUrl !== baseUrl ? "provider_failover" : "retry_decision", {
      from: previousUrl, to: baseUrl, reason: params.attemptKind ?? (previousUrl !== baseUrl ? "provider_error" : "same_provider_retry"),
    });
    else await params.lifecycle?.event("provider_selected", undefined, { baseUrl });
    if (params.transportState) {
      params.transportState.baseUrl = baseUrl;
      params.transportState.nodeRequestId = undefined;
      params.transportState.errorType = undefined;
      params.transportState.errorCode = undefined;
    }
    const attempt = await params.lifecycle?.beginAttempt({ baseUrl,
      modelId: params.selectedModel?.id, modelPath: this._findModelPathHeader(params.baseHeaders),
      kind: params.attemptKind });
    if (params.transportState) params.transportState.attemptId = attempt?.attemptId;
    params = { ...params, attemptKind: undefined, reservationWait: params.reservationWait ?? {} };
    let headersReceived = false;
    // Chosen synchronously just before the network call, so the error handler
    // grades the dispatch that actually ran. Undefined means the attempt failed
    // before any dispatch was selected: nothing was written, so ordinary
    // retry/failover is correct.
    let dispatchDecision: { fetch: ProviderFetch; attested: boolean } | undefined;
    const releaseHold = trackInFlight(providerKey(baseUrl, token), signal);
    try {
      const url = providerRequestUrl(baseUrl, path);
      if (this.getDebugLevel() === "DEBUG") {
        let lastModelFetchAt: number | null | undefined;
        try {
          lastModelFetchAt = this.discoveryAdapter?.getProviderLastUpdate?.(baseUrl);
        } catch {
          // A diagnostic lookup must not prevent the attempt.
        }
        const modelId = params.requestedModelId ?? params.selectedModel?.id;
        const label = modelId ? ` for ${modelId}` : "";
        // safeUrl drops userinfo, query and fragment; never log auth headers.
        this._log(params.logger, "DEBUG", redactCredentials(
          `Attempting provider${label}: ${safeUrl(url)} (${describeProviderReachability(lastModelFetchAt)})`,
          [token, params.userCacheSecret],
        ));
      }
      // A confidential request exists so that its prompt and response stay
      // on this machine and out of every log: the raw request/response sink
      // is skipped for it unless the caller opted in (`logPlaintext`).
      const logSink: RequestResponseLogSink | undefined =
        params.confidential && params.confidential.logPlaintext !== true
          ? undefined
          : this.requestResponseLogSink;
      let requestLogId: string | undefined;
      try { requestLogId = await logSink?.logRequest?.({
        requestId: params.lifecycle?.requestId,
        attemptId: attempt?.attemptId,
        ordinal: attempt?.ordinal,
        method,
        url,
        path,
        baseUrl,
        headers,
        body: attemptBody,
        rawBody: requestBodyText,
      }); } catch { this._log(params.logger, "ERROR", "Request response log sink failed"); }

      if (attempt) await params.lifecycle?.updateAttempt(attempt.attemptId, { requestLogId });

      // Request headers contain bearer payment credentials. The
      // request-response sink has its own header redaction; do not log raw headers.

      // Select the dispatch and its classification *together*, synchronously,
      // after the last await and immediately before the network call. Two
      // reasons:
      //
      // - Selecting earlier lets a listing be withdrawn (or a claim appear) in
      //   between, so the fetch actually used and the class later used to grade
      //   its failure would disagree.
      // - The classification must describe the fetch that really ran. Deriving
      //   it separately is how a submitted attested failure could be read as
      //   "nothing was sent" and retried elsewhere.
      //
      // `required` additionally refuses an ambient inference dispatch outright,
      // including for a would-be enclave whose claim vanished after readiness:
      // re-checking "does it claim?" at this point would answer false and send
      // paid bytes over plain HTTPS.
      // A confidential request has no provider dispatch: its transport is
      // the TLS relay below.
      dispatchDecision = params.confidential
        ? undefined
        : this.selectProviderDispatch(baseUrl, params.mode, { inference: true });
      let response: Response;
      try {
        // A confidential request never goes through `providerFetch` (plain
        // or Enclava-attested): its transport is the TLS relay, and there is
        // no plaintext fallback.
        const dispatch = params.confidential
          ? undefined
          : guardedProviderFetch(baseUrl, dispatchDecision!.fetch);
        response = params.confidential
          ? await requireConfidentialTransport()({
              baseUrl,
              body,
              bearer: token,
              options: params.confidential,
              // Requests of different scopes never share a connection to the provider.
              reuseScope: params.confidential.reuseScope,
              // Chat: the node's announced reservation may not exceed what its
              // own formula gives for this model on this node (none when the
              // client cannot compute that bound).
              maxReservationMsat: confidentialCeiling(params.selectedModel),
              method,
              path,
              signal,
            })
          : tinfoilEnabled
          ? await fetchTinfoilPreservingPlaintextErrors(
              {
                baseUrl,
                providerFetch: dispatch!,
                userCacheSecret: params.userCacheSecret,
                tinfoilCacheSecretPath: params.tinfoilCacheSecretPath,
              },
              url,
              {
                method,
                headers,
                body: requestBodyText,
                signal: attemptSignal,
              }
            )
          : await dispatch!(url, {
              method,
              headers,
              body: requestBodyText,
              signal: attemptSignal,
            });
      } catch (error) {
        // A local deadline that expires before headers must not be mistaken
        // for a caller abort: the caller did not cancel, the provider stalled.
        if (deadline.timedOut() && !isProviderPrewriteError(error)) throw deadline.reason();
        throw error;
      }
      headersReceived = true;

      // Headers are in, so the bytes are moving. Switch to the budget that fits
      // the response: bounded silence for a stream (re-armed per chunk below),
      // or an optional overall budget for a non-streaming body, where silence
      // until the complete body is expected.
      if (deadline.timedOut()) throw deadline.reason();
      const isEventStream = isEventStreamContentType(response.headers.get("content-type"));

      // Bound only the window in which the upstream is actually being waited on
      // (see withProgress): a consumer that stops reading is backpressure, not a
      // stall, and must not trip the budget.
      //
      // A stall here is past the point of failover: headers and possibly some
      // tokens already reached the caller, so re-sending would duplicate the
      // answer. It is still a provider fault, so it cools the same scope a
      // network failure would, protecting the NEXT request.
      if (response.body && isEventStream && deadline.hasBudget("idle")) {
        // A stall after headers proves the node host is reachable and serving
        // (it answered), so the fault is scoped to this model/path rather than
        // cooling the whole provider and hiding its other working models.
        const scope = this._failureCooldownScope(params);
        response = rewrapBody(
          response,
          withProgress(response.body, {
            onWaitStart: () => deadline.armIdle(),
            onWaitEnd: () => deadline.suspend(),
            onStalled: () => {
              // `withProgress` classifies by error name, but only OUR deadline
              // is a provider fault. A caller's own timeout (e.g.
              // `AbortSignal.timeout`) surfaces as a `TimeoutError` too, and
              // must never cool a healthy provider down.
              if (!deadline.timedOut()) return;
              const reason = deadline.reason();
              this._log(params.logger, "ERROR", "[RoutstrClient] Stream stalled after headers; cooling down provider", {
                baseUrl,
                path,
                timeoutMs: (reason as { timeoutMs?: number })?.timeoutMs,
              });
              this.providerManager.markFailed(
                baseUrl,
                "Inference stream stalled",
                scope.modelId,
                scope.modelPath
              );
              if (attempt) {
                void params.lifecycle?.updateAttempt(attempt.attemptId, {
                  endedAt: Date.now(),
                  outcome: "failed",
                  failurePhase: "stream",
                  errorType: "TimeoutError",
                });
              }
            },
          })
        );
      } else if (response.body && !isEventStream) {
        deadline.armBody();
      } else {
        deadline.suspend();
      }
      if (!response.ok) releaseHold();
      if (params.transportState) params.transportState.nodeRequestId = response.headers.get("x-routstr-request-id") ?? undefined;
      if (attempt) {
        (response as any).lifecycleAttemptId = attempt.attemptId;
        await params.lifecycle?.updateAttempt(attempt.attemptId, {
          headersReceivedAt: Date.now(), httpStatus: response.status,
          nodeRequestId: response.headers.get("x-routstr-request-id") ?? undefined,
          ...(response.ok ? {} : { outcome: "failed" as const, endedAt: Date.now(), failurePhase: "response" as const }),
        });
        await params.lifecycle?.event("response_received", { httpStatus: response.status }, { attemptId: attempt.attemptId, baseUrl });
      }
      (response as any).baseUrl = baseUrl;
      (response as any).token = token;
      (response as any).selectedMintUrl = params.selectedMintUrl;
      (response as any).requestResponseLogId = requestLogId;
      if (!logSink) (response as any).requestResponseLogSuppressed = true;
      await logSink?.logResponseStart?.(requestLogId, response);

      const contentType = response.headers.get("content-type") || "";

      if (!response.ok) {
        void logSink?.logResponseBody?.(requestLogId, response.clone());
        // An HTTP error the *upstream* returned through a confidential session
        // (the transport marks those with the session id; a node-side refusal
        // carries no sid). The node has settled it: a 4xx/503 at the session
        // fee, another 5xx at the full reservation. Failing over would run the
        // same request again on another node and pay for it twice, and the
        // refund/cooldown logic below was written for node-originated errors.
        if (params.confidential && response.headers.has("x-routstr-confidential-sid")) {
          this._log(params.logger, "WARN", "[RoutstrClient] confidential upstream error; returned as is (no failover)", {
            baseUrl,
            status: response.status,
          });
          (response as any).passthrough = true;
          return response;
        }
        const requestId =
          response.headers.get("x-routstr-request-id") || undefined;
        // Capture the wire-level envelope before the body read consumes the response.
        const upstream: UpstreamEnvelope = {
          status: response.status,
          statusText: response.statusText,
          headers: forwardableErrorHeaders(response.headers),
          ...usageAttestationMetadata(response),
        };
        let bodyText: string | undefined;
        try {
          bodyText = await response.text();
        } catch (e) {
          bodyText = undefined;
        }

        const diagnostic = parseCoreError(bodyText, response.status, requestId);
        if (params.transportState) {
          params.transportState.errorType = diagnostic.type;
          params.transportState.errorCode = diagnostic.code === undefined ? undefined : String(diagnostic.code);
        }
        if (attempt) await params.lifecycle?.updateAttempt(attempt.attemptId, {
          errorType: diagnostic.type, errorCode: diagnostic.code === undefined ? undefined : String(diagnostic.code),
        });
        this._log(params.logger, "ERROR", "[RoutstrClient] Upstream error response", {
          baseUrl,
          url,
          path,
          status: response.status,
          statusText: response.statusText,
          requestId,
          body: bodyText ?? "<unable to read response body>",
        });

        // The response body has been read; this attempt's deadline has nothing
        // left to bound. Dispose before handing off, otherwise a failover chain
        // that outlasts `bodyMs` would fire this attempt's timer mid-handoff and
        // be misread in the outer catch as a fresh provider stall.
        deadline.dispose();
        const handled = await this._handleErrorResponse(
          params,
          token,
          response.status,
          requestId,
          bodyText,
          params.retryCount ?? 0,
          upstream
        );
        (handled as any).lifecycleAttemptId ??= attempt?.attemptId;
        (handled as any).baseUrl ??= baseUrl;
        return handled;
      }

      // Only a successful model invocation proves this exact scope recovered.
      // Metadata/payment requests must not reset inference failure history.
      // HTTP success counts immediately, including SSE headers; stream errors
      // after this point are outside request-level cooldown tracking.
      if (
        params.selectedModel &&
        method.toUpperCase() === "POST" &&
        body &&
        typeof body === "object" &&
        typeof (body as Record<string, unknown>).model === "string"
      ) {
        const modelId = this._canonicalRequestModelId(
          params.selectedModel,
          params.requestedModelId
        );
        const pinnedModelPath = this._findModelPathHeader(params.baseHeaders);
        const modelPath = pinnedModelPath
          ? canonicalModelPath(pinnedModelPath) ?? undefined
          : undefined;
        this.providerManager.recordSuccess(baseUrl, modelId, modelPath);
      }

      if (!isEventStreamContentType(contentType)) {
        void logSink?.logResponseBody?.(requestLogId, response.clone());
      }

      (response as any).releaseHold = releaseHold;
      // The response may still be streaming, so the deadline handle (and its
      // composed signal) must outlive this call: the per-chunk re-arm and the
      // abort that stops an idle body depend on it. Released with the response.
      (response as any).releaseDeadline = () => deadline.dispose();
      // Lets a caller that reads (or clones) the body distinguish an expired
      // local budget from an ordinary body read failure after the fact.
      (response as any).deadlineExpired = () => deadline.timedOut();
      return response;
    } catch (error: any) {
      releaseHold();
      if (attempt && !headersReceived) await params.lifecycle?.updateAttempt(attempt.attemptId, {
        endedAt: Date.now(), outcome: signal?.aborted || error?.name === "AbortError" ? "aborted" : "failed",
        ...(isEnclavaPrewriteError(error)
          ? { failurePhase: "attestation" as const, errorType: error.name, errorCode: error.code }
          : { failurePhase: "network" as const, errorType: error?.name }),
      });
      if (params.confidential) {
        // The body was released: the provider may have run the request. No
        // retry, top-up or failover may send it again, whatever the error says.
        if (mayHaveReachedProvider(error)) throw error;
        // A confidential error's message may carry the node's own text (a
        // close reason): its type decides, never `isNetworkErrorMessage`.
        if (confidentialErrorCode(error) !== undefined) {
          if (!headersReceived && !signal?.aborted && confidentialFailoverError(error)) {
            const code = confidentialErrorCode(error);
            this._log(params.logger, "ERROR", "[RoutstrClient] confidential connection failed before release", {
              baseUrl,
              code,
              error: error instanceof Error ? error.message : String(error),
            });
            return await this._handleErrorResponse(
              params,
              token,
              -1, // a connection failure: no status
              undefined,
              // A fixed text: nothing of the node's reaches the error parser.
              `confidential connection failed before release (${code})`,
              params.retryCount ?? 0
            );
          }
          throw error;
        }
      }
      // Handle network errors with failover. Classified by message *and* by
      // the system error code the runtime attaches (Bun: `error.code`, undici:
      // `error.cause.code`) so a reworded runtime message cannot silently send
      // a transport failure back to the caller as-is.
      const transportMessage = typeof error?.message === "string" ? error.message : String(error);
      const transportCode =
        (error as { code?: unknown })?.code ??
        (error as { cause?: { code?: unknown } })?.cause?.code;
      // A local deadline is a provider stall, not a caller abort: it must reach
      // the failover path even though the composed signal is now aborted.
      const localTimeout = deadline.timedOut();
      const networkFailure = isNetworkErrorMessage(transportMessage) || isNetworkErrorCode(transportCode);
      if (!headersReceived && !signal?.aborted && isProviderPrewriteError(error)) {
        deadline.dispose();
        return await this._handleErrorResponse(params, token, -1, undefined, undefined,
          params.retryCount ?? 0, undefined, error);
      }
      // Even a request using GET can be financially stateful when it carries
      // a bootstrap token. No ambiguous TEE failure can authorize replay or
      // bootstrap-token recovery (only the typed no-write error above can fail over).
      // Graded by the dispatch this attempt actually used, not by current
      // discovery: a withdrawal during the request must not unlock a retry.
      if (dispatchDecision?.attested) {
        // Keep future routing healthy without reusing this paid attempt.
        // Once headers have arrived, a transport rejection can belong to a
        // nested failover attempt, which records its own failure.
        const providerTimeout = localTimeout || isProviderDeadlineError(error);
        if (!headersReceived && !signal?.aborted && error?.name !== "AbortError" && (providerTimeout || networkFailure)) {
          // A node that accepted the TEE channel but never produced headers is
          // slow for this model/path; only a real transport fault is evidence
          // about the whole provider.
          const timeoutScope = providerTimeout ? this._failureCooldownScope(params) : undefined;
          this.providerManager.markFailed(
            baseUrl,
            providerTimeout ? "Inference deadline expired" : "Inference transport failed",
            timeoutScope?.modelId,
            timeoutScope?.modelPath,
            true
          );
        }
        deadline.dispose();
        throw error;
      }
      if (localTimeout) {
        const timedOutPhase = deadline.timedOutPhase();
        this._log(params.logger, "ERROR", "[RoutstrClient] Inference deadline expired", {
          baseUrl,
          url: `${baseUrl.replace(/\/$/, "")}${path}`,
          path,
          phase: timedOutPhase,
          timeoutMs: (deadline.reason() as { timeoutMs?: number })?.timeoutMs,
          headersReceived,
        });
        if (attempt) await params.lifecycle?.updateAttempt(attempt.attemptId, {
          endedAt: Date.now(), outcome: "failed",
          failurePhase: headersReceived ? "stream" : "network",
          errorType: "TimeoutError",
        });
        deadline.dispose();
        // A node that never returned headers within the TTFB budget is slow
        // for THIS model (or pinned route), not down: scope the cooldown the
        // way a stream stall is scoped, so the node's other models stay usable
        // and this scope gets the exponential model-scoped cooldown that keeps
        // the retry off it. Other timeout phases carry no such scope.
        const timeoutScope =
          !headersReceived && timedOutPhase === "ttfb"
            ? this._failureCooldownScope(params)
            : undefined;
        // Deliberately the same status -1 path as a network failure, so the
        // existing recovery semantics apply unchanged, including trying to
        // reclaim a bootstrap token, exactly as a socket reset already did.
        // A local deadline is a transport failure, not a new failure class,
        // so it must not invent new financial handling.
        return await this._handleErrorResponse(
          params,
          token,
          -1, // same as a network failure: no HTTP status was produced
          undefined,
          transportMessage,
          params.retryCount ?? 0,
          undefined,
          undefined,
          timeoutScope
        );
      }
      if (
        !headersReceived &&
        !signal?.aborted &&
        networkFailure
      ) {
        const fetchUrl = `${baseUrl.replace(/\/$/, "")}${path}`;
        this._log(params.logger, "ERROR", "[RoutstrClient] Network error fetching from provider", {
          baseUrl,
          url: fetchUrl,
          path,
          code: transportCode,
          error: transportMessage,
        });

        // A reset before response headers does not prove the provider has
        // not processed and charged the request. Reusing credentials/body is
        // not idempotency, so do not automatically replay inference POSTs.
        // Unsafe methods retain the existing error/failover handling below.
        const canReplayAutomatically = ["GET", "HEAD", "OPTIONS"].includes(
          method.toUpperCase()
        );
        const networkRetryCount = params.networkRetryCount ?? 0;
        if (
          canReplayAutomatically &&
          networkRetryCount < MAX_NETWORK_RETRIES_PER_PROVIDER &&
          (isTransientSocketErrorMessage(transportMessage) ||
            isTransientSocketErrorCode(transportCode))
        ) {
          this._log(params.logger, "WARN", "[RoutstrClient] Retrying same provider after transient socket failure", {
            baseUrl,
            url: fetchUrl,
            path,
            code: transportCode,
            attempt: networkRetryCount + 1,
            maxAttempts: MAX_NETWORK_RETRIES_PER_PROVIDER,
            error: transportMessage,
          });
          return await this._makeRequest({
            ...params,
            networkRetryCount: networkRetryCount + 1,
            attemptKind: undefined,
          });
        }

        return await this._handleErrorResponse(
          params,
          token,
          -1, // just for Network Error to skip all statuses
          undefined,
          transportMessage,
          params.retryCount ?? 0
        );
        // return await this._handleNetworkError(error, params);
      }
      throw error;
    }
  }

  /**
   * The model/path scope an inference fault belongs to: the canonical id of
   * the requested model and the canonical pinned model path, matching the
   * scope `recordSuccess` clears. A node that answered its connection but not
   * this model (or this route) must not hide its other working models.
   */
  private _failureCooldownScope(params: {
    selectedModel?: Model;
    requestedModelId?: string;
    baseHeaders: Record<string, string>;
  }): { modelId?: string; modelPath?: string } {
    const modelId = params.selectedModel
      ? this._canonicalRequestModelId(params.selectedModel, params.requestedModelId)
      : undefined;
    const pinned = this._findModelPathHeader(params.baseHeaders);
    const modelPath = pinned ? canonicalModelPath(pinned) ?? undefined : undefined;
    return { modelId, modelPath };
  }

  /**
   * Decide the cooldown scope for a failure.
   *
   * - Network errors (status -1) and `mint_unreachable` are model-independent:
   *   the provider host or its mint/wallet infrastructure is down, so the
   *   whole provider is cooled down (empty scope).
   * - `mint_rate_limited` retains model/path scope when mint rotation fails:
   *   an alternative mint that cannot fund this request may still fund a
   *   cheaper model, so the failure does not establish host unavailability.
   * - A pinned x-routstr-model-path request attributes the failure to that
   *   upstream route: only the canonical path is cooled on the provider, so
   *   the provider's other routes for the same model stay usable.
   * - Otherwise the failure is attributed to the selected model only.
   */
  private _getCooldownScope(
    status: number,
    parsedError: ParsedCoreError,
    selectedModel?: Model,
    pinnedModelPath?: string,
    requestedModelId?: string
  ): { modelId?: string; modelPath?: string } {
    if (!selectedModel) return {};
    if (status === -1) return {};
    if (parsedError.type === CoreErrorType.MINT_UNREACHABLE) return {};
    const modelId = this._canonicalRequestModelId(
      selectedModel,
      requestedModelId
    );
    if (pinnedModelPath) {
      const modelPath = canonicalModelPath(pinnedModelPath);
      if (modelPath) return { modelId, modelPath };
    }
    return { modelId };
  }

  /**
   * The model identity used for cooldowns and failover: the canonical form
   * of the id the caller requested. A provider's native id for the model
   * (selectedModel.id) can differ per node — e.g. "claude-opus-5-5" on a
   * node that aliases the requested "claude-opus-5.5" — and keying state by
   * it makes cooldown writes miss the checks the ranking performs with the
   * requested id, and makes failover skip nodes that list only the
   * requested spelling. Falls back to the selected model's own canonical id
   * when the request carries no requested id.
   */
  private _canonicalRequestModelId(
    selectedModel: Model,
    requestedModelId?: string
  ): string {
    return requestedModelId !== undefined
      ? canonicalizeModelId(requestedModelId, this.discoveryAdapter.getModelIdMappings?.() ?? undefined)
      : canonicalIdForModel(selectedModel, this.discoveryAdapter.getModelIdMappings?.() ?? undefined);
  }

  /**
   * The `model` a confidential request's body carries to a node: the id the
   * body rewrite in `_prepareRoutedRequest` puts there (a pinned model path's
   * model id, else the node's own id for the requested model), or the
   * caller's own when nothing rewrites it.
   */
  private _confidentialBodyModelId(
    body: unknown,
    headers: Record<string, string>,
    selectedModel: Model | undefined
  ): unknown {
    const bodyModel = (body as { model?: unknown } | undefined)?.model;
    if (typeof bodyModel !== "string") return bodyModel;
    const selector = this._findModelPathHeader(headers);
    return (selector ? selectorModelId(selector) : null) ?? selectedModel?.id ?? bodyModel;
  }

  /**
   * Admission options for provider ranking in this mode.
   *
   * `providerEligible` only ever removes candidates, and only `required`
   * removes them: an origin without an enclave claim cannot serve there. In
   * `auto` and `required` the additional `reAdmitProvider` restores a node
   * whose *only* problem is a missing positive review, because an enclave
   * origin is admitted by its proof rather than by a review label. Everything
   * else — a negative review, a manual disable, a discovery exclusion — stays
   * excluded, and a plain provider in `auto` is still held to the review gate.
   */
  private _enclavaRankingOptions(mode: EnclavaMode, reAdmit?: (baseUrl: string) => boolean) {
    if (mode !== "auto" && mode !== "required") return {};
    // Both sources answer the same question; the operation's snapshot wins so
    // failover cannot see a different policy than selection did.
    const reAdmitProvider = (baseUrl: string) =>
      this.isEnclavaPinned(baseUrl) && (reAdmit ?? this.reviewPolicy)?.(baseUrl) === true;
    if (mode === "auto") return { reAdmitProvider };
    return {
      providerEligible: (baseUrl: string) =>
        eligibleForMode(mode, this.isEnclavaPinned(baseUrl)),
      reAdmitProvider,
    };
  }

  /**
   * Mint-aware failover candidate search. Omits the mint option entirely
   * when the wallet has no funded mints and no filter applies, so providers
   * are never filtered on an empty set (and callers/tests observe the plain
   * three-argument call).
   *
   * The filters intersect: the Enclava mode's eligibility (`required`:
   * pinned nodes only, `exclude`: no pinned node) and, for a confidential
   * request, a node that advertises confidential sessions for the model. A
   * confidential request never falls back to a plaintext node.
   */
  private _findNextBestProvider(
    modelId: string,
    currentBaseUrl: string,
    attempted: ReadonlySet<string>,
    fundedMints: string[],
    mode: EnclavaMode,
    requireConfidential = false,
    reAdmit?: (baseUrl: string) => boolean,
  ): string | null {
    const eligibility = this._enclavaRankingOptions(mode, reAdmit);
    if (fundedMints.length === 0 && Object.keys(eligibility).length === 0 && !requireConfidential) {
      return this.providerManager.findNextBestProvider(
        modelId,
        currentBaseUrl,
        attempted
      );
    }
    const candidate = this.providerManager.findNextBestProvider(
      modelId,
      currentBaseUrl,
      attempted,
      {
        acceptableMintUrls: fundedMints,
        ...eligibility,
        ...(requireConfidential ? { requireConfidential: true } : {}),
      }
    );
    return candidate && eligibility.providerEligible?.(candidate) === false ? null : candidate;
  }

  /** Inference reservations belong to the provider/key, regardless of funding wallet.
   *  Gross balance is only eligibility: settlement may charge rather than refund it. */
  private async _waitForReservedBalance(params: {
    mode: EnclavaMode;
    logger?: SdkLogger;
    baseUrl: string; token: string; requiredSats: number; signal?: AbortSignal;
    reservedBalanceWaitMs?: number; reservationWait?: ReservationWaitState;
  }, priorRequests: Promise<void>[] = []): Promise<"settled" | "sufficient" | false> {
    const budget = params.reservedBalanceWaitMs ?? DEFAULT_RESERVED_BALANCE_WAIT_MS;
    if (!Number.isFinite(budget) || budget <= 0) return false;
    const key = providerKey(params.baseUrl, params.token);
    if (!priorRequests.length && !inFlightRequests.get(key)?.size) return false;
    const state = params.reservationWait ??= {};
    const deadline = state.deadline ??= Date.now() + budget;
    // A request may finish while the failed funding attempt is settling.
    let settled = priorRequests.some(request => !inFlightRequests.get(key)?.has(request));
    try {
      while (Date.now() < deadline) {
        throwIfFundingAborted(params.signal);
        // Snapshot BEFORE reading: a hold settling during the read must still wake us.
        const requests = [...(inFlightRequests.get(key) ?? [])];
        const result = await awaitUntilDeadline(
          this.balanceManager.getTokenBalance(params.token, params.baseUrl, params.mode), deadline, params.signal
        );
        if (!result || Date.now() >= deadline) return false;
        settled ||= requests.some(request => !inFlightRequests.get(key)?.has(request));
        const balance = result.value;
        const available = getAvailableBalanceInSats(balance.amount, balance.unit);
        const reserved = getBalanceInSats(balance.reserved ?? 0, balance.unit);
        if (balance.balanceUnknown || balance.isInvalidApiKey || !Number.isFinite(available) ||
            !Number.isFinite(reserved)) return false;
        if (available >= params.requiredSats) return settled ? "settled" : "sufficient";
        if (!requests.length || reserved <= 0 || available + reserved < params.requiredSats) return false;
        if (!await awaitUntilDeadline(Promise.race(requests), deadline, params.signal)) return false;
        settled = true;
      }
    } catch (error) {
      if (isProviderPrewriteError(error) || params.signal?.aborted || (error as any)?.name === "AbortError") throw error;
      this._log(params.logger, "WARN", "[RoutstrClient] Could not revalidate reserved balance", error);
    }
    return false;
  }

  /**
   * Handle error responses with failover
   */
  private async _handleErrorResponse(
    params: {
      path: string;
      method: string;
      body?: unknown;
      selectedModel?: Model;
      baseUrl: string;
      mintUrl: string;
      selectedMintUrl?: string;
      /** Mints excluded on every rail for this request (hard rejection). */
      excludeMints?: string[];
      /** Mints excluded from Cashu only for this request; they may still pay a Lightning melt. */
      cashuExcludeMints?: string[];
      token: string;
      requiredSats: number;
      maxTokens?: number;
      headers: Record<string, string>;
      baseHeaders: Record<string, string>;
      tinfoilEnabled?: boolean;
      signal?: AbortSignal;
      reservedBalanceWaitMs?: number;
      reservationWait?: ReservationWaitState;
      /** Same-provider transient-socket retries spent for this provider. */
      networkRetryCount?: number;
      /** SDK-pinned model path for this request, if any. */
      autoModelPath?: ModelPathPin;
      /** Caller forced a provider: never fail over to another node. */
      pinnedProvider?: boolean;
      mode: EnclavaMode;
      /** This request's scoped review re-admission (see RouteRequestParams). */
      reAdmitProvider?: (baseUrl: string) => boolean;
      logger?: SdkLogger;
      /** The originally requested model id (see _makeRequest). */
      requestedModelId?: string;
      /** (node, canonical path) candidates already attempted in this request. */
      triedModelPaths?: string[];
      failures?: RequestFailures;
      lifecycle?: RequestLifecycleContext;
      transportState?: { nodeRequestId?: string; baseUrl?: string; attemptId?: string; errorType?: string; errorCode?: string };
      attemptKind?: "mint_retry";
      /** Run as a confidential-upstream session (failover keeps it). */
      confidential?: ConfidentialRequestOptions;
    },
    token: string,
    status: number,
    requestId?: string,
    responseBody?: string,
    retryCount: number = 0,
    upstream?: UpstreamEnvelope,
    prewriteError?: ProviderPrewriteError,
    /**
     * Model/path scope for a status -1 failure that is NOT a transport fault
     * (today: a local no-headers TTFB timeout). A genuine network failure
     * leaves this unset and keeps the provider-wide transport hold.
     */
    failureScope?: { modelId?: string; modelPath?: string }
  ): Promise<Response> {
    const recoveryCredential: RecoveryCredential = {
      mode: "apikeys",
      baseUrl: params.baseUrl,
      token: params.token,
    };
    throwIfFundingAborted(params.signal);
    const MAX_RETRIES_PER_PROVIDER = 2;
    const { path, method, body, selectedModel, baseUrl, mintUrl } = params;
    let tryNextProvider: boolean = false;

    // Request-local history is shared by retries, never by concurrent requests.
    const failures: RequestFailures = params.failures ?? {
      attemptedProviders: new Set<string>(),
      providerWideExclusions: new Set<string>(),
      statuses: [],
      errors: [],
    };
    params = { ...params, failures };
    failures.attemptedProviders.add(baseUrl);
    // A pre-write failure is not the node's fault, and a transport failure
    // says nothing about which of its routes broke. Neither may be revisited
    // later in this request: one strike does not hold the node any more, so
    // only this request-local set keeps the failover chain off its remaining
    // routes.
    if (prewriteError || status === -1) failures.providerWideExclusions.add(baseUrl);
    failures.statuses.push(status);
    if (status === 429) {
      const retryAfterAt = retryAfterDeadline(upstream?.headers["retry-after"]);
      if (retryAfterAt !== undefined) {
        failures.retryAfterAt = Math.min(failures.retryAfterAt ?? Infinity, retryAfterAt);
      }
    }

    const enclave = isEnclavaPrewriteError(prewriteError) ? prewriteError : undefined;
    const errorMessage = responseBody;

    // ── Parse structured error from routstr-core ────────────────────────
    const parsedError = parseCoreError(responseBody, status, requestId);
    const resolvedRequestId = parsedError.requestId ?? requestId;
    const handledRedemptionError = isHandledRedemptionError(parsedError);
    let recoveryAttempted = false;
    let recoverySucceeded = false;
    // Thrown only once no other provider is left to try.
    let insufficientBalance: InsufficientBalanceError | undefined;
    // A throttled node must be funded over Lightning instead of failed over.
    let throttledFunding = false;
    // A provider-mint shortfall is retryable: another provider may accept a
    // mint this one does not. Deferred so it surfaces (as a 402) only when
    // every provider is exhausted, never mid-failover.
    let providerMintBalance: ProviderMintBalanceError | undefined;
    // A top-up whose outcome is unknown blocks deposits to that provider, not
    // the request: another node can still serve it. It lives in the request's
    // shared history so a later failure on another node cannot swallow this
    // deposit's correlation id.
    // routstr-core's own API-key balance error authorizes a top-up. It is a
    // local wallet condition, so the provider must not be cooled down for it.
    const localWalletShortfall =
      status === 402 &&
      parsedError.type === CoreErrorType.INSUFFICIENT_QUOTA &&
      parsedError.code === CoreErrorCode.INSUFFICIENT_BALANCE;

    this._log(params.logger,
      "DEBUG",
      `[RoutstrClient] _handleErrorResponse: status=${status}, baseUrl=${baseUrl}, token=${REDACTED_CREDENTIAL}, requestId=${resolvedRequestId}, errorType=${enclave?.name ?? parsedError.type ?? "unknown"}, errorCode=${enclave?.code ?? parsedError.code ?? "unknown"}, errorMessage=${enclave?.code.startsWith("ENCLAVA_PROOF_") ? enclave.message : errorMessage}`
    );

    // Missing metadata also takes this protective fallback. This is a heuristic:
    // unrelated 404s can match, while advertised image support keeps normal handling.
    const upstreamRequestError =
      isUpstreamRequestError(status, parsedError) ||
      (status === 404 &&
        hasImageInput(body) &&
        !selectedModel?.architecture?.input_modalities?.includes("image"));
    // Balance shortfalls use 402. Retrying a 413 on the same route cannot
    // shrink the request. Core's ingress cap applies to all paths on a node;
    // a 413 from an upstream can be specific to just one path.
    const requestPayloadTooLarge = status === 413;
    if (
      requestPayloadTooLarge &&
      upstream?.headers["x-routstr-error-scope"] !== "upstream" &&
      parsedError.type === "invalid_request" &&
      /^Request body exceeds the \d+ byte limit$/.test(parsedError.message ?? "")
    ) {
      failures.providerWideExclusions.add(baseUrl);
    }
    const unknownPathError = isUnknownPathError(status, parsedError);
    const aggregateFailure = upstreamRequestError || requestPayloadTooLarge ||
      status >= 500 ||
      status === 424 || status === 429 || status === -1 ||
      ([401, 402, 403].includes(status) &&
        !isNodeAccountError(parsedError, upstream?.headers["x-routstr-error-scope"]));
    // Keep only diagnostic fields, never raw envelopes containing refund proofs.
    if (aggregateFailure) {
      const message = redactCredentials(
        parsedError.message ?? (status === -1 ? "Network request failed" : `Upstream returned HTTP ${status}`),
        [params.token]
      );
      // Machine-readable labels are part of the upstream error contract.
      const type = parsedError.type;
      let code: string | number | undefined = parsedError.code;
      // Provider envelopes also use numeric codes; the wallet parser only
      // recognizes strings, but diagnostics should preserve either format.
      if (code === undefined && responseBody) {
        try {
          const body = JSON.parse(responseBody);
          const numericCode = body?.error?.code ?? body?.detail?.error?.code;
          if (typeof numericCode === "number") code = numericCode;
        } catch { /* Plain-text upstream errors have no structured code. */ }
      }
      const existing = failures.errors.find((error) =>
        error.status === status && error.type === type && error.code === code && error.message === message
      );
      if (existing) {
        if (!existing.providers.includes(baseUrl)) existing.providers.push(baseUrl);
      } else {
        failures.errors.push({ status, type, code, message, providers: [baseUrl] });
      }
    }

    // ── Handle token_already_spent ────────────────────────────────────
    // The token is permanently spent. Don't attempt refund/receive (the
    // token is gone), just clean up storage and failover.
    if (parsedError.type === CoreErrorType.TOKEN_ALREADY_SPENT) {
      this._log(params.logger,
        "WARN",
        `[RoutstrClient] _handleErrorResponse: token_already_spent detected for ${baseUrl}, cleaning up and failing over`
      );
      // Only remove the key that actually failed. Another concurrent request
      // may already have replaced the bootstrap Cashu token with the
      // provider's canonical API key while this response was in flight.
      const storedApiKey = this.storageAdapter.getApiKey(baseUrl);
      if (storedApiKey?.key === params.token) {
        this._removeApiKeyUnlessRefundPending(baseUrl, params.logger);
      } else if (storedApiKey) {
        this._log(params.logger,
          "DEBUG",
          `[RoutstrClient] _handleErrorResponse: preserving replacement API key for ${baseUrl}; spent response belongs to an older key`
        );
      }
      tryNextProvider = true;
    }

    // ── Reclaim sats from a bootstrap Cashu credential ─────────────────
    // API-key mode stores the provider's bootstrap token until its canonical
    // key is swapped in. If the request failed, receive those proofs back
    // before failing over. Skipped for token_already_spent above.
    let recoveryPending = false;

    if (!prewriteError && !tryNextProvider && params.token.startsWith("cashu")) {
      recoveryAttempted = true;
      const receiveResult = await this.cashuSpender.receiveTokenForRecovery(params.token, params.signal, recoveryCredential);
      if (receiveResult.pending) {
        recoveryPending = true;
        tryNextProvider = true;
      }
      if (receiveResult.success) {
        this._log(params.logger,
          "DEBUG",
          `[RoutstrClient] _handleErrorResponse: Token restored successfully, amount=${receiveResult.amount}`
        );
        tryNextProvider = true;
        recoverySucceeded = true;
      } else {
        this._log(params.logger,
          "DEBUG",
          `[RoutstrClient] _handleErrorResponse: Failed to receive token: ${receiveResult.message}`
        );
      }
    }

    throwIfFundingAborted(params.signal);

    // A foreign-mint swap failure (mint_error) and an unreachable mint
    // (mint_unreachable) both identify the mint, not the provider. Once the
    // rejected token has been reclaimed, retry this same provider first with
    // that mint excluded. Candidate selection will still enforce the
    // provider's advertised mint list and available wallet balance.
    if (
      params.token.startsWith("cashu") &&
      tryNextProvider &&
      !recoveryPending &&
      shouldFailoverToAnotherMint(parsedError) &&
      retryCount < MAX_RETRIES_PER_PROVIDER
    ) {
      // Attribute the failure to the token's actual issuing mint when this is
      // a reused bootstrap credential (selectedMintUrl is unset); mintUrl is
      // only the preferred mint and may be a different one.
      const failedMintUrl =
        params.selectedMintUrl ??
        this._mintOfCashuToken(params.token) ??
        mintUrl;
      const providerMintUnavailable = isProviderMintUnavailable(parsedError);
      if (providerMintUnavailable) {
        this.balanceManager.recordMintRateLimit(
          baseUrl, failedMintUrl, retryAfterDeadline(upstream?.headers["retry-after"])
        );
      }
      const exclusions = mintExclusions(params);
      excludeRejectedMint(exclusions, failedMintUrl, parsedError);

      this._log(params.logger,
        "WARN",
        `[RoutstrClient] _handleErrorResponse: ${parsedError.type ?? "mint_error"} from ${failedMintUrl}; retrying provider ${baseUrl} with another supported mint`
      );

      let spendResult:
        | Awaited<ReturnType<RoutstrClient["_spendToken"]>>
        | undefined;
      try {
        await this._assertFundingReady(baseUrl, params.mode, params.signal);
        spendResult = await this._spendToken({
          logger: params.logger, mode: params.mode,
          mintUrl,
          amount: params.requiredSats,
          baseUrl,
          ...exclusions,
          signal: params.signal,
        });
      } catch (error) {
        if (isThrottledFunding(error) || isLightningPendingFunding(error)) {
          insufficientBalance = error;
          if (isLightningFailedFunding(error)) {
            // Lightning fallback tried and failed with no invoice open, so
            // this node cannot fund the request; fail over instead of stopping.
            tryNextProvider = true;
          } else {
            throttledFunding = true;
          }
        }
        const lightningFailed = isLightningFailedFunding(error);
        this._log(params.logger,
          "WARN",
          `[RoutstrClient] _handleErrorResponse: no compatible alternative mint for ${baseUrl}; ${
            lightningFailed
              ? "failing over after Lightning fallback failed"
              : isThrottledFunding(error) || isLightningPendingFunding(error)
                ? "not failing over a funding-blocked node"
                : "trying provider failover"
          }`,
          error
        );
      }

      if (spendResult) {
        const retryResponse = await this._makeRequest({
          ...params,
          attemptKind: "mint_retry",
          token: spendResult.token,
          selectedMintUrl: spendResult.selectedMintUrl,
          ...exclusions,
          headers: this._withAuthAndTinfoilHeaders(
            params.baseHeaders,
            spendResult.token,
            params.tinfoilEnabled,
            params.selectedModel?.id
          ),
          retryCount: retryCount + 1,
        });
        return retryResponse;
      }
    }

    // A body rejection may be specific to this route. Try another candidate
    // after attempting token recovery above.
    if (requestPayloadTooLarge && !tryNextProvider) {
      this._log(params.logger,
        "WARN",
        `[RoutstrClient] _handleErrorResponse: ${baseUrl} rejected the request body as too large; failing over without cooling the provider down`
      );
      tryNextProvider = true;
    }

    // ── Handle mint_error (HTTP 422) ───────────────────────────────────
    // The token was not consumed. API-key balances remain intact, and
    // non-retryable mint codes (such as fee-exceeds-amount) must not cycle
    // through unrelated mints. Skip refund and proceed to provider failover.
    if (parsedError.type === CoreErrorType.MINT_ERROR && !tryNextProvider) {
      this._log(params.logger,
        "WARN",
        `[RoutstrClient] _handleErrorResponse: mint_error detected for ${baseUrl}, code=${parsedError.code ?? "unknown"}; skipping refund and trying provider failover`
      );
      tryNextProvider = true;
    }

    if (status === 402 && !tryNextProvider) {
      // Only routstr-core's own API-key balance error authorizes a top-up.
      // Upstream providers can also return 402 (for example when the router's
      // OpenRouter account is empty); minting more user funds cannot fix that.
      // A confidential setup refused for its connection deposit carries the
      // node's usual balance 402 under its own type.
      const depositUnfunded =
        Boolean(params.confidential) && parsedError.type === "connection_deposit_unfunded";
      const isLocalInsufficientBalance =
        (parsedError.type === CoreErrorType.INSUFFICIENT_QUOTA || depositUnfunded) &&
        parsedError.code === CoreErrorCode.INSUFFICIENT_BALANCE;

      if (!isLocalInsufficientBalance) {
        this._log(params.logger,
          "WARN",
          `[RoutstrClient] _handleErrorResponse: Skipping topup for unrecognized/provider 402 from ${baseUrl} (type=${parsedError.type ?? "unknown"}, code=${parsedError.code ?? "unknown"})`
        );
        tryNextProvider = true;
      } else {
        // The node's current admission price supersedes a cached model estimate.
        // Only structured msat amounts authorize this override (not legacy prose).
        const nodeSats = parsedError.details && parsedError.unit === "msat" &&
          parsedError.requiredMsats !== undefined
          ? parsedError.requiredMsats / 1000 : undefined;
        // A confidential setup is refused in steps, each naming its own part only
        // (the smallest balance for a setup, then the deposit): those never lower
        // the request's own price, which counts the deposit and the reservation.
        const requiredSats = params.confidential
          ? Math.max(nodeSats ?? 0, params.requiredSats)
          : nodeSats ?? params.requiredSats;
        params = { ...params, requiredSats };
        let balanceValidated = false;
        let balanceSufficient = false;
        let reservationRetry = false;
        let reservationWaitResult: "settled" | "sufficient" | false;
        let availableBalance = 0;
        let reservedBalance = 0;

        try {
          const currentBalanceInfo = await this.balanceManager.getTokenBalance(
            params.token,
            baseUrl, params.mode
          );
          if (currentBalanceInfo.balanceUnknown) {
            this._log(params.logger,
              "WARN",
              `[RoutstrClient] _handleErrorResponse: Skipping topup for ${baseUrl}; current API-key balance is unknown`
            );
          } else {
            // `amount` is routstr-core's `total_balance`, which is already
            // net of reservations and is the exact figure its admission check
            // compares the request price against. Do not subtract `reserved`
            // again: that understates available funds by the held amount and
            // inflates the resulting topup by the same margin.
            availableBalance = getAvailableBalanceInSats(
              currentBalanceInfo.amount,
              currentBalanceInfo.unit
            );
            reservedBalance = getBalanceInSats(
              currentBalanceInfo.reserved ?? 0,
              currentBalanceInfo.unit
            );
            const shortfall = Math.max(
              0,
              params.requiredSats - availableBalance
            );

            if (shortfall <= 0) {
              this._log(params.logger,
                "WARN",
                `[RoutstrClient] _handleErrorResponse: Skipping topup for ${baseUrl}; API-key balance is sufficient (required=${params.requiredSats}, available=${availableBalance})`
              );
              balanceSufficient = true;
            } else {
              balanceValidated = true;
              this._log(params.logger,
                "DEBUG",
                `The shortfall is: ${shortfall}. requiredSats: ${params.requiredSats}. Reserved Balance: ${reservedBalance}. Available Balance: ${availableBalance}`
              );
            }
          }
        } catch (e) {
          if (isProviderPrewriteError(e)) return this._handleErrorResponse(params, token, -1, undefined, undefined, retryCount, undefined, e);
          this._log(params.logger,
            "WARN",
            `[RoutstrClient] _handleErrorResponse: Skipping topup for ${baseUrl}; could not validate current API-key balance`,
            e
          );
        }

        if (!balanceValidated) {
          // Parallel requests holding the key's balance can make the node
          // refuse a request the key covers a moment later: retry here. The
          // retry limit below still fails over if the node keeps refusing.
          tryNextProvider = !balanceSufficient;
        } else {
          // A proactive (pre-request) topup may already be in flight for
          // this key — join it instead of stacking a second deposit.
          const pendingReservations = [...(inFlightRequests.get(providerKey(baseUrl, params.token)) ?? [])];
          await params.lifecycle?.event("topup_started", undefined, { baseUrl });
          // A deposit to this provider may already be in flight. That makes the
          // provider unfit for this request, but it must not cost the caller the
          // response: another provider may still serve it, and the unresolved
          // row belongs to this node alone.
          let unresolvedTopUp: ProviderTopUpUnresolvedError | undefined;
          let topupResult: TopUpResult | ProviderPrewriteError | undefined;
          try {
            topupResult = await this._topUpOnce(
              JSON.stringify([params.mode, baseUrl, params.token]),
              (signal) =>
                this._ensureProviderBalance({
                  mode: params.mode, signal, mintUrl, baseUrl, token: params.token,
                  mintExclusions: mintExclusions(params),
                  requiredSats: params.requiredSats,
                  targetSats: params.requiredSats,
                  minimumFraction: 0.21 * TOPUP_MARGIN,
                  minimumDeposit: MIN_DEPOSIT_SATS,
                  sizingPolicy: REACTIVE_TOPUP_POLICY,
                  lightningMaxFeeSats: this.lightningMaxFeeSats,
                }),
              params.signal
            );
          } catch (error) {
            if (isProviderPrewriteError(error)) topupResult = error;
            else if (isProviderTopUpUnresolvedError(error)) unresolvedTopUp = error;
            else throw error;
          }
          if (isProviderPrewriteError(topupResult)) {
            return this._handleErrorResponse(params, token, -1, undefined, undefined, retryCount, undefined, topupResult);
          }
          if (topupResult === undefined) {
            // Stop planning against this node's balance, skip it for the rest
            // of this request, and let funding move to a node we can fund. The
            // unresolved row stays put; recovery clears it out of band.
            const unresolved = unresolvedTopUp!;
            this.providerManager.markFailed(baseUrl, unresolved.name);
            failures.providerWideExclusions.add(baseUrl);
            failures.topUpUnresolved = keepUnresolvedTopUp(failures.topUpUnresolved, unresolved);
            await params.lifecycle?.event(
              "topup_unresolved",
              { stage: unresolved.stage },
              { baseUrl }
            );
            this._log(params.logger,
              unresolved.isPreDispatch ? "WARN" : "ERROR",
              `[RoutstrClient] _handleErrorResponse: ${unresolved.isPreDispatch
                ? "provider funding is blocked by an earlier unresolved top-up"
                : "top-up outcome unresolved; a deposit may be in flight"} on ${baseUrl}; failing over`
            );
            tryNextProvider = true;
          } else {
            this._log(params.logger,
              "DEBUG",
              `[RoutstrClient] _handleErrorResponse: Topup result for ${baseUrl}: success=${topupResult.success}, message=${topupResult.message}`
            );

            await params.lifecycle?.event(topupResult.success ? "topup_succeeded" : "topup_failed", undefined, { baseUrl });
          }
          if (topupResult !== undefined && !topupResult.success) {
            const message = topupResult.message || "";
            const nodeBalanceError = topupResult.parsedError
              ? toInsufficientBalanceError(topupResult.parsedError) : undefined;
            // BalanceManager marks its own shortfall results; prose matching
            // stays only for older adapters that returned an untyped message.
            const legacyInsufficient = !topupResult.parsedError?.details &&
              (topupResult.insufficientBalance === true || message.includes("Insufficient balance"));
            if (topupResult.fundingUnavailable === "rate-limited-mint") {
              insufficientBalance = new InsufficientBalanceError(
                topupResult.required ?? params.requiredSats,
                topupResult.available ?? 0,
                topupResult.maxMintBalance,
                topupResult.maxMintUrl,
                message
              );
              insufficientBalance.fundingUnavailable = topupResult.fundingUnavailable;
              insufficientBalance.parsedError = parsedError;
              if (topupResult.lightningPending) insufficientBalance.lightningPending = true;
              if (topupResult.lightningFailed && !topupResult.lightningPending) {
                // Lightning fallback also failed without leaving an invoice
                // open: this node cannot fund the request on either rail, so
                // fail over to a provider that can.
                insufficientBalance.lightningFailed = true;
                tryNextProvider = true;
              } else {
                // A throttled node is funded over Lightning; never fail over
                // to another provider while Lightning may still settle it.
                // `throttledFunding` also skips the same-provider 402 retry
                // below when Lightning did not settle it.
                throttledFunding = true;
              }
            } else if (topupResult.lightningPending) {
              // A Lightning top-up invoice is open; keep the funding reason
              // and do not fail over or retry into a second payment.
              insufficientBalance = new InsufficientBalanceError(
                topupResult.required ?? params.requiredSats,
                topupResult.available ?? 0,
                topupResult.maxMintBalance,
                topupResult.maxMintUrl,
                message
              );
              insufficientBalance.fundingUnavailable = topupResult.fundingUnavailable;
              insufficientBalance.parsedError = parsedError;
              insufficientBalance.lightningPending = true;
              throttledFunding = true;
            } else if (topupResult.providerMintsShort) {
              // The wallet is funded, but not on a mint this provider
              // accepts. Fail over to a provider that does; only surface
              // this (as a 402) if every provider is exhausted.
              this._log(params.logger,
                "DEBUG",
                `[RoutstrClient] _handleErrorResponse: provider-mint shortfall for ${baseUrl}; trying next provider`
              );
              providerMintBalance = new ProviderMintBalanceError(
                topupResult.required ?? params.requiredSats,
                topupResult.available ?? 0,
                topupResult.providerBaseUrl ?? baseUrl,
                topupResult.acceptedMints ?? [],
                topupResult.maxMintBalance ?? 0,
                topupResult.maxMintUrl ?? "",
                message || undefined
              );
              tryNextProvider = true;
            } else if (
              (nodeBalanceError || legacyInsufficient) &&
              reservedBalance > 0 &&
              availableBalance + reservedBalance >= params.requiredSats &&
              (reservationWaitResult = await this._waitForReservedBalance(params, pendingReservations).catch(error => {
                if (isProviderPrewriteError(error)) {
                  prewriteError = error;
                  return false as const;
                }
                throw error;
              }))
            ) {
              // Only observed settlement earns a retry outside the ordinary cap.
              reservationRetry = reservationWaitResult === "settled";
              this._log(params.logger, "DEBUG", `[RoutstrClient] Reserved balance became available on ${baseUrl}; retrying`);
            } else if (nodeBalanceError) {
              insufficientBalance = nodeBalanceError;
              tryNextProvider = true;
            } else if (legacyInsufficient) {
              // Local-wallet shortfall, not the node's structured 402 amounts.
              // Prefer BalanceManager's typed numbers; fall back to parsing
              // legacy prose so the final 402 JSON still reports real amounts.
              const needMatch = message.match(/need ([\d.]+)/);
              const haveMatch = message.match(/have ([\d.]+)/);
              const maxMintMatch = message.match(
                /Largest mint balance: ([\d.]+) sats from (\S+)/
              );
              const required = topupResult.required ??
                (needMatch ? parseFloat(needMatch[1]) : params.requiredSats);
              const available = topupResult.available ??
                (haveMatch ? parseFloat(haveMatch[1]) : 0);
              const maxMintBalance = topupResult.maxMintBalance ??
                (maxMintMatch ? parseFloat(maxMintMatch[1]) : 0);
              const maxMintUrl = topupResult.maxMintUrl ??
                (maxMintMatch ? maxMintMatch[2] : "");
              this._log(params.logger,
                "DEBUG",
                `[RoutstrClient] _handleErrorResponse: Insufficient balance, need=${required}, have=${available}; trying next provider`
              );
              // Another provider may accept a mint this one does not.
              insufficientBalance = new InsufficientBalanceError(
                required,
                available,
                maxMintBalance,
                maxMintUrl,
                message
              );
              // Keep node pricing/request context without confusing API-key
              // available funds with the wallet funds needed for this top-up.
              insufficientBalance.parsedError = parsedError;
              tryNextProvider = true;
            } else {
              this._log(params.logger,
                "DEBUG",
                `[RoutstrClient] _handleErrorResponse: Topup failed with non-insufficient-balance error, will try next provider`
              );
              tryNextProvider = true;
            }
          } else if (topupResult !== undefined) {
            this._log(params.logger,
              "DEBUG",
              `[RoutstrClient] _handleErrorResponse: Topup successful, will retry with new token`
            );
          }
        }
        if (prewriteError) return this._handleErrorResponse(params, token, -1, undefined, undefined, retryCount, undefined, prewriteError);
        if (!tryNextProvider && !throttledFunding) {
          if (reservationRetry || retryCount < MAX_RETRIES_PER_PROVIDER) {
            this._log(params.logger,
              "DEBUG",
              `[RoutstrClient] _handleErrorResponse: Retrying 402 (attempt ${retryCount + 1}/${MAX_RETRIES_PER_PROVIDER})`
            );
            return this._makeRequest({
              ...params,
              token: params.token,
              headers: this._withAuthAndTinfoilHeaders(
                params.baseHeaders,
                params.token,
                params.tinfoilEnabled,
                params.selectedModel?.id
              ),
              retryCount: reservationRetry ? retryCount : retryCount + 1,
            });
          } else {
            this._log(params.logger,
              "DEBUG",
              `[RoutstrClient] _handleErrorResponse: 402 retry limit reached (${retryCount}/${MAX_RETRIES_PER_PROVIDER}), failing over to next provider`
            );
            tryNextProvider = true;
          }
        }
      }
    }

    let apiKeyRecoveryDeadline: number | undefined;
    let checkedApiKeyBalance: Awaited<ReturnType<BalanceManager["getTokenBalance"]>> | undefined;
    if (status === 401) {
      this._log(params.logger,
        "DEBUG",
        `[RoutstrClient] _handleErrorResponse: Checking balance for ${baseUrl}, key=${REDACTED_CREDENTIAL}`
      );
      apiKeyRecoveryDeadline = Date.now() + API_KEY_RECOVERY_WAIT_MS;
      const balance = await awaitUntilDeadline(
        this.balanceManager.getTokenBalance(token, baseUrl, params.mode), apiKeyRecoveryDeadline, params.signal
      ).catch(error => {
        if (isProviderPrewriteError(error)) return error;
        throw error;
      });
      if (isProviderPrewriteError(balance)) {
        return this._handleErrorResponse(params, token, -1, undefined, undefined, retryCount, undefined, balance);
      }
      throwIfFundingAborted(params.signal);
      checkedApiKeyBalance = balance?.value;
      if (!balance || Date.now() >= apiKeyRecoveryDeadline) {
        this._log(params.logger, "WARN", `[RoutstrClient] API key recovery balance check timed out for ${baseUrl}; continuing failover`);
        tryNextProvider = true;
      } else if (balance.value.isInvalidApiKey) {
        if (this.storageAdapter.getApiKey(baseUrl)?.key === token) {
          this._removeApiKeyUnlessRefundPending(baseUrl, params.logger);
        }
        tryNextProvider = true;
      }
    }

    if (
      (status === 401 ||
        status === 403 ||
        status === 404 ||
        status === 400 ||
        status === 422 ||
        status === 429 ||
        status === 500 ||
        status === 502 ||
        status === 503 ||
        status === 504 ||
        status === 521) &&
      !tryNextProvider &&
      // The node rejected the path before charging: the key is untouched
      // and still serves the paths this node allows, so keep it.
      !unknownPathError &&
      // An upstream error rejects the request, not the API key: nothing was
      // charged, so the key keeps its balance for the next request.
      !(upstreamRequestError ||
        upstream?.headers["x-routstr-error-scope"] === "upstream")
    ) {
      this._log(params.logger,
        "DEBUG",
        `[RoutstrClient] _handleErrorResponse: Status ${status} (${status === 429 ? "rate limited" : "auth/server error"}), attempting refund for ${baseUrl}`
      );
      this._log(params.logger,
        "DEBUG",
        `[RoutstrClient] _handleErrorResponse: Attempting API key refund for ${baseUrl}, key=${REDACTED_CREDENTIAL}`
      );
      throwIfFundingAborted(params.signal);
      const deadline = apiKeyRecoveryDeadline ?? Date.now() + API_KEY_RECOVERY_WAIT_MS;
      const latestBalanceInfo = checkedApiKeyBalance ?? (await awaitUntilDeadline(
        this.balanceManager.getTokenBalance(token, baseUrl, params.mode), deadline, params.signal
      ).then(result => result?.value).catch(error => {
        if (isProviderPrewriteError(error)) return error;
        throw error;
      }));
      if (isProviderPrewriteError(latestBalanceInfo)) {
        return this._handleErrorResponse(params, token, -1, undefined, undefined, retryCount, undefined, latestBalanceInfo);
      }
      throwIfFundingAborted(params.signal);
      let refundResult: Awaited<ReturnType<BalanceManager["refundApiKey"]>> | undefined;
      if (latestBalanceInfo && Date.now() < deadline) {
        this._log(params.logger,
          "DEBUG",
          `[RoutstrClient] _handleErrorResponse: Initial API key balance: ${latestBalanceInfo.amount}`
        );
        recoveryAttempted = true;
        params.lifecycle?.observe?.("refund_started", undefined, { baseUrl });
        // Once started, BalanceManager owns redemption and identity-guarded
        // cleanup. The deadline and abort only stop the caller from awaiting it.
        const refund = this.balanceManager.refundApiKey({
          mode: params.mode,
          mintUrl,
          baseUrl,
          apiKey: token,
          forceRefund: true,
        }).then(result => {
          params.lifecycle?.observe?.(result.success ? "refund_succeeded" : "refund_failed", undefined, { baseUrl });
          return result;
        });
        const refunded = await awaitUntilDeadline(refund, deadline, params.signal).catch(error => {
          if (isProviderPrewriteError(error)) return error;
          throw error;
        });
        if (isProviderPrewriteError(refunded)) {
          return this._handleErrorResponse(params, token, -1, undefined, undefined, retryCount, undefined, refunded);
        }
        refundResult = refunded?.value;
        throwIfFundingAborted(params.signal);
      }
      if (!refundResult) {
        tryNextProvider = true;
        this._log(params.logger, "WARN", `[RoutstrClient] API key recovery wait timed out for ${baseUrl}; continuing failover`);
      } else {
        if (refundResult.success) recoverySucceeded = true;
        this._log(params.logger,
          "DEBUG",
          `[RoutstrClient] _handleErrorResponse: API key refund result: success=${refundResult.success}, message=${refundResult.message}`
        );
      }
      if (
        latestBalanceInfo &&
        refundResult &&
        !refundResult.success &&
        latestBalanceInfo.amount > 0 &&
        !latestBalanceInfo.balanceUnknown
      ) {
        if (this._isTransientRefundError(refundResult.message)) {
          // A provider-wallet guard (recent/in-progress topup), or a
          // provider refusing to refund a key with ongoing requests, is a
          // transient refund skip. Preserve the key for a later sweep and
          // continue provider failover instead of aborting this request.
          this._log(params.logger,
            "WARN",
            `[RoutstrClient] _handleErrorResponse: Refund skipped for ${baseUrl} (transient: ${refundResult.message}); failing over to next provider`
          );
          tryNextProvider = true;
        } else if (
          this.balanceManager.isApiKeyRefundPending(baseUrl, token)
        ) {
          // The refund may have paid out even though this attempt failed
          // (a timeout or a lost response). The key is quarantined from
          // funding and a later sweep can reclaim the payout, so fail over
          // instead of turning a recoverable refund into a hard error.
          this._log(params.logger,
            "WARN",
            `[RoutstrClient] _handleErrorResponse: Refund outcome for ${baseUrl} is unresolved (${refundResult.message ?? "unknown"}); preserving key for sweep and failing over`
          );
          tryNextProvider = true;
        } else if (this._isRefundEndpointServerError(refundResult.status)) {
          // The upstream /v1/wallet/refund endpoint itself returned a server
          // error. The sats are still on the key and will be reclaimed by a
          // later refund sweep, so fail over instead of aborting.
          this._log(params.logger,
            "WARN",
            `[RoutstrClient] _handleErrorResponse: Refund endpoint returned ${refundResult.status} for ${baseUrl}; leaving key for sweep and failing over to next provider`
          );
          tryNextProvider = true;
        } else if (handledRedemptionError) {
          this._log(params.logger,
            "WARN",
            `[RoutstrClient] _handleErrorResponse: API key recovery failed for structured redemption error; preserving key and trying provider failover`
          );
          tryNextProvider = true;
        } else {
          throw new ProviderError(
            baseUrl,
            status,
            refundResult.message ?? "Unknown error"
          );
        }
      }
    }

    // ── Purge permanently-unusable stored credentials ──────────────────
    // For a redemption error that proves the stored credential can never work
    // again (consumed, redeemed-to-zero, or a malformed/undecodable token),
    // remove it so a later request doesn't blindly reuse the same bad
    // credential and re-fail. Ambiguous failures (cashu_token_redemption_failed,
    // api_error/internal_error) are preserved so a refund sweep can still try.
    // Only when recovery failed — success already removed the credential above.
    if (
      handledRedemptionError &&
      shouldPurgeStoredCredential(parsedError) &&
      !recoverySucceeded
    ) {
      // Same concurrency guard as token_already_spent: only remove the exact
      // key that failed, never a replacement key swapped in meanwhile.
      const storedApiKey = this.storageAdapter.getApiKey(baseUrl);
      if (storedApiKey?.key === params.token) {
        if (this._removeApiKeyUnlessRefundPending(baseUrl, params.logger)) {
          this._log(params.logger,
            "WARN",
            `[RoutstrClient] _handleErrorResponse: Removed unusable API key for ${baseUrl} (type=${parsedError.type} code=${parsedError.code})`
          );
        }
      } else if (storedApiKey) {
        this._log(params.logger,
          "DEBUG",
          `[RoutstrClient] _handleErrorResponse: preserving replacement API key for ${baseUrl}; unusable response belongs to an older key`
        );
      }
    }

    const failReason = [
      `status=${status}`,
      enclave ? `code=${enclave.code}` : null,
      resolvedRequestId ? `requestId=${resolvedRequestId}` : null,
      parsedError.type ? `type=${parsedError.type}` : null,
      parsedError.code ? `code=${parsedError.code}` : null,
      errorMessage ? `body=${errorMessage.slice(0, 200)}` : null,
    ]
      .filter(Boolean)
      .join(" ");
    // The pinned model-path selector (if any) decides both the cooldown
    // scope below and the failover behavior further down.
    const pinnedModelPath = this._findModelPathHeader(params.baseHeaders);

    // Scope the cooldown: a pinned request cools only its upstream route on
    // the provider, an unpinned model-specific failure cools only that
    // model, and network/mint failures cool the whole provider.
    const cooldownScope = this._getCooldownScope(
      status,
      parsedError,
      selectedModel,
      pinnedModelPath,
      params.requestedModelId
    );
    if (
      !upstreamRequestError &&
      !requestPayloadTooLarge &&
      !unknownPathError &&
      proofBackoffMs(prewriteError) === 0 &&
      !localWalletShortfall &&
      !throttledFunding
    ) {
      if (status === -1 && !prewriteError) {
        // A no-headers timeout carries this model/path scope; a transport
        // failure does not and keeps the provider-wide hold. ProviderManager
        // gives a scoped strike its own exponential cooldown.
        this.providerManager.markFailed(
          baseUrl,
          failReason,
          failureScope?.modelId,
          failureScope?.modelPath,
          true
        );
      } else {
        // A mint outage or a pre-write policy failure does not establish that
        // the provider's HTTP transport is down. Keep the existing cooldown.
        this.providerManager.markFailed(baseUrl, failReason, cooldownScope.modelId, cooldownScope.modelPath);
      }
      const markedScope = status === -1 && !prewriteError ? (failureScope ?? {}) : cooldownScope;
      this._log(params.logger,
        "DEBUG",
        `[RoutstrClient] _handleErrorResponse: Marked ${
          markedScope.modelPath
            ? `path ${markedScope.modelPath} on provider ${baseUrl}`
            : markedScope.modelId
              ? `model ${markedScope.modelId} on provider ${baseUrl}`
              : `provider ${baseUrl}`
        } as failed (${failReason})`
      );
    }

    // A throttled node's typed funding error propagates instead of failing
    // over (the node, not another provider, is what Lightning funds).
    if (throttledFunding && insufficientBalance) throw insufficientBalance;

    // Unknown-path 404 with no model to fail over on: return it verbatim.
    if (unknownPathError && !selectedModel) {
      const response = this._upstreamErrorResponse(upstream, responseBody, baseUrl);
      if (response) {
        this._log(params.logger,
          "WARN",
          `[RoutstrClient] _handleErrorResponse: unknown path 404 from ${baseUrl} (${parsedError.message}); not cooling down or failing over`
        );
        (response as any).passthrough = true;
        return response;
      }
    }

    if (!selectedModel) {
      // Same precedence as exhaustion: a deposit in doubt is the one failure a
      // caller cannot work around.
      if (failures.topUpUnresolved) throw failures.topUpUnresolved;
      if (prewriteError) throw prewriteError;
      if (handledRedemptionError) {
        throw this._createRedemptionError({
          parsedError,
          baseUrl,
          status,
          mintUrl: params.selectedMintUrl || mintUrl,
          requestId: resolvedRequestId,
          recoveryAttempted,
          recoverySucceeded,
        });
      }
      throw new ProviderError(
        baseUrl,
        status,
        "Funny, no selected model. HMM. "
      );
    }

    // A pinned x-routstr-model-path selector is only guaranteed valid on
    // the node that advertised it. A caller-pinned request must never fail
    // over to a different node: the selector may be rejected there (404
    // invalid_model_path) and the caller explicitly asked for that one
    // upstream. An SDK auto-pinned request walks the route-major model-path
    // chain: candidates are ranked by each route's own cost, so the walk can
    // interleave nodes (node1:deepseek -> node2:deepseek -> node1:fireworks
    // when node2's route is cheaper than node1's second route). Each hop takes
    // a fresh selector from the next candidate's own node.
    // Failover is keyed by the requested (canonical) model id, never by the
    // failed provider's native id.
    const failoverModelId = this._canonicalRequestModelId(
      selectedModel,
      params.requestedModelId
    );
    // Funded mints the wallet can spend from. Used to prefer a failover
    // target that accepts one, so we do not bounce off a node whose mints
    // the wallet cannot fund.
    const fundedMintUrlsForFailover = Object.entries(
      await this.walletAdapter.getBalances()
    )
      .filter(([, balance]) => typeof balance === "number" && balance > 0)
      .map(([mintUrl]) =>
        mintUrl.endsWith("/") ? mintUrl.slice(0, -1) : mintUrl
      );

    let nextProvider: string | null;
    let nextModelPathSelector: string | undefined;
    let nextModelPathPricing: ModelPathSatsPricing | undefined;
    let nextModelPathLimits: ModelPathLimits | undefined;
    let nextTriedModelPaths: string[] | undefined;
    // Set when an auto-pinned request fails over to a provider outside the
    // model-path ranking: the retry must carry no selector, since a node
    // only accepts selectors it advertised itself.
    let dropModelPathPin = false;
    if (params.pinnedProvider) {
      // A caller-forced provider is a pin. Re-sending the same prompt to
      // another node is exactly what the caller asked us not to do, so a
      // failed request stays put regardless of the error type. (Retries
      // against the same provider — topups, mint fallback — still happen.)
      this._log(params.logger,
        "DEBUG",
        `[RoutstrClient] _handleErrorResponse: not failing over, request is pinned to provider ${baseUrl}`
      );
      nextProvider = null;
    } else if (pinnedModelPath) {
      if (!params.autoModelPath) {
        this._log(params.logger,
          "DEBUG",
          `[RoutstrClient] _handleErrorResponse: not failing over, request is pinned to a model path (${pinnedModelPath})`
        );
        nextProvider = null;
      } else {
        // The failed candidate joins the request's attempted set: one
        // strike does not cool a route down, so without this the chain
        // could burn paid retries revisiting a route that already failed
        // within this request.
        const triedModelPaths = new Set(params.triedModelPaths ?? []);
        triedModelPaths.add(modelPathCandidateKey(baseUrl, pinnedModelPath));
        nextTriedModelPaths = [...triedModelPaths];
        // A provider-wide failure (network error / mint unreachable — the
        // empty cooldown scope) rules out the node's remaining routes too:
        // they share the host, so the ranking is asked to skip the whole
        // baseUrl. A route-scoped failure only removes that one candidate
        // (they are per-route now), leaving the node's other routes ranked
        // where their own cost puts them.
        const providerWideFailure = cooldownScope.modelId === undefined;
        const ranking =
          await this.providerManager.getModelPathProviderRanking(
            failoverModelId,
            {
              excludeModelPaths: triedModelPaths,
              excludeBaseUrls: failures.providerWideExclusions,
              ...((providerWideFailure || providerMintBalance)
                ? { excludeBaseUrl: baseUrl } : {}),
              acceptableMintUrls: fundedMintUrlsForFailover,
              ...this._enclavaRankingOptions(params.mode, params.reAdmitProvider),
            }
          );
        const next = ranking[0];
        nextProvider = next?.baseUrl ?? null;
        nextModelPathSelector = next?.selector;
        nextModelPathPricing = next?.satsPricing ?? undefined;
        nextModelPathLimits = next?.limits;
        if (nextProvider) {
          this._log(params.logger,
            "DEBUG",
            `[RoutstrClient] _handleErrorResponse: auto-pinned request failing over to next model-path route: ${nextProvider} (${nextModelPathSelector})`
          );
        } else {
          // The auto-pin is an SDK preference, not a caller constraint. With
          // no model-path route left (the node's only route failed, the
          // other nodes are unreachable or cooled down), degrade to the
          // ordinary price ranking UNPINNED — the same fallback initial
          // selection uses. Without this, one failed route on a node with a
          // single whitelisted route surfaced as "All providers failed"
          // while several healthy providers served the model.
          nextProvider = this._findNextBestProvider(
            failoverModelId,
            baseUrl,
            failures.attemptedProviders,
            fundedMintUrlsForFailover,
            params.mode,
            Boolean(params.confidential),
            params.reAdmitProvider
          );
          if (nextProvider && failures.attemptedProviders.has(nextProvider)) {
            nextProvider = null;
          }
          nextModelPathSelector = undefined;
          nextModelPathPricing = undefined;
          nextModelPathLimits = undefined;
          if (nextProvider) {
            dropModelPathPin = true;
            this._log(params.logger,
              "WARN",
              `[RoutstrClient] _handleErrorResponse: no model-path route left for ${failoverModelId}; failing over unpinned to ${nextProvider}`
            );
          }
        }
      }
    } else {
      nextProvider = this._findNextBestProvider(
        failoverModelId,
        baseUrl,
        failures.attemptedProviders,
        fundedMintUrlsForFailover,
        params.mode,
        Boolean(params.confidential),
        params.reAdmitProvider
      );
    }

    if (nextProvider && !pinnedModelPath && failures.attemptedProviders.has(nextProvider)) {
      nextProvider = null;
    }

    if (nextProvider) {
      // Candidate mints the wallet can fund; a provider that accepts none of
      // them cannot be funded even though it serves the model.
      const attemptedForSpend = new Set(failures.attemptedProviders);
      let spendResult:
        | Awaited<ReturnType<RoutstrClient["_spendToken"]>>
        | undefined;
      let newModel: Model = selectedModel;
      let newRequiredSats = params.requiredSats;
      // Confidential candidates skipped for their offer cooldown, and the one
      // the next qualification probes (the last candidate left).
      const cooling: ConfidentialCooling = new Map();
      let probeProvider: string | undefined;

      while (nextProvider) {
        this._assertModeAllowsProvider(nextProvider, params.mode);
        throwIfFundingAborted(params.signal);
        this._log(params.logger,
          "DEBUG",
          `[RoutstrClient] _handleErrorResponse: Failing over to next provider: ${nextProvider}, model: ${failoverModelId}`
        );
        // Get new model for this provider. When the target does not advertise
        // the model it publishes no effort map of its own, so drop the failed
        // node's instead of inheriting it: `reasoning.effort_map` describes the
        // vocabulary *that* node's enclave serves, and the retry is sealed
        // against a different enclave. Translating with the old map would send
        // node B an effort spelled for node A. Everything else about the model
        // (pricing, per-request limits) still falls back as before.
        const failoverModel = await this.providerManager.getModelForProvider(
          nextProvider,
          failoverModelId
        );
        newModel =
          failoverModel ??
          (params.tinfoilEnabled
            ? { ...selectedModel, reasoning: undefined }
            : selectedModel);

        const messagesForPricing = Array.isArray(
          (body as { messages?: unknown })?.messages
        )
          ? ((body as { messages?: unknown }).messages as any[])
          : [];

        const plainRequiredSats = () =>
          this.providerManager.getRequiredSatsForModel(
            newModel,
            messagesForPricing,
            params.maxTokens,
            body && typeof body === "object"
              ? (body as Record<string, unknown>)
              : undefined,
            nextModelPathPricing,
            nextModelPathLimits
          );
        let failoverOffer: ConfidentialDepositOffer | undefined;
        // An image request's deposit is the signed per-image price on this
        // node, as for the first node; the chat formula would fall back to
        // the model's listed maximum, far below what the node reserves.
        let failoverImageSats: number | undefined;
        if (params.confidential) {
          // Never spend on a node that would refuse the session: qualify its
          // signed offer first, and move on to the next node if it fails.
          try {
            const failoverKind = confidentialKind(params.path) === "images" ? "images" : "chat";
            failoverOffer = await qualifyConfidentialNode(
              nextProvider,
              newModel.id,
              params.confidential,
              failoverKind,
              body,
              probeProvider === nextProvider
            );
            if (failoverKind === "images") {
              failoverImageSats = confidentialImageRequiredSats(
                failoverOffer,
                newModel.id,
                (body ?? {}) as Record<string, unknown>
              );
            }
          } catch (error) {
            this._log(params.logger,
              "WARN",
              `[RoutstrClient] _handleErrorResponse: ${nextProvider} does not qualify for a confidential session; trying another provider`,
              error instanceof Error ? error.message : String(error)
            );
            if (probeProvider !== nextProvider) noteConfidentialCooling(cooling, nextProvider, error);
            attemptedForSpend.add(nextProvider);
            nextProvider = this._findNextBestProvider(
              failoverModelId,
              baseUrl,
              attemptedForSpend,
              fundedMintUrlsForFailover,
              params.mode,
              true,
              params.reAdmitProvider
            );
            if (nextProvider && attemptedForSpend.has(nextProvider)) {
              nextProvider = null;
            }
            // Every candidate left is cooling: the one whose cooldown ends first.
            if (!nextProvider) {
              probeProvider = takeConfidentialProbe(cooling);
              nextProvider = probeProvider ?? null;
            }
            continue;
          }
        }
        newRequiredSats = params.confidential
          ? failoverImageSats ??
            confidentialRequiredSats(newModel, params.maxTokens, failoverOffer) ??
            plainRequiredSats()
          : plainRequiredSats();

        if (params.tinfoilEnabled) {
          this._log(params.logger,
            "DEBUG",
            `[RoutstrClient] _handleErrorResponse: Attesting Tinfoil failover provider ${nextProvider} before spend`
          );
          await prepareTinfoilClient({ baseUrl: nextProvider });
        }

        this._log(params.logger,
          "DEBUG",
          `[RoutstrClient] _handleErrorResponse: Creating new token for failover provider ${nextProvider}, required sats: ${newRequiredSats}`
        );
        // Mint exclusions are scoped to a provider attempt. A different
        // provider may successfully handle the same mint, so do not carry the
        // previous provider's rejection into cross-provider failover.
        try {
          await this._assertFundingReady(nextProvider, params.mode, params.signal);
          spendResult = await this._spendToken({
            logger: params.logger, mode: params.mode,
            mintUrl,
            signal: params.signal,
            amount: newRequiredSats,
            baseUrl: nextProvider,
            ...(nextProvider === baseUrl ? mintExclusions(params) : {}),
          });
          break;
        } catch (error) {
          throwIfFundingAborted(params.signal);
          // A throttled node is funded over Lightning, not abandoned for
          // another provider; a pending Lightning invoice also must not fund
          // a second provider. A throttled node whose Lightning fallback
          // already failed with no invoice open can fail over like any other
          // unfundable provider.
          if ((isThrottledFunding(error) && !isLightningFailedFunding(error)) ||
            isLightningPendingFunding(error)) throw error;
          if (isLightningFailedFunding(error) || isProviderMintBalanceError(error) || isRefundPendingKeyError(error) || isProviderPrewriteError(error) || isProviderTopUpUnresolvedError(error)) {
            if (isProviderPrewriteError(error) || isProviderTopUpUnresolvedError(error)) {
              if (isProviderPrewriteError(error)) prewriteError ??= error;
              // A funded but blocked node is not a transport failure; strike it
              // provider-wide so routing stops offering it while it is stuck.
              if (proofBackoffMs(error) === 0) {
                this.providerManager.markFailed(nextProvider, isEnclavaPrewriteError(error) ? error.code : error.name);
              }
            }
            if (isProviderTopUpUnresolvedError(error)) {
              failures.topUpUnresolved = keepUnresolvedTopUp(failures.topUpUnresolved, error);
            }
            // Neither another route on this provider nor a fresh deposit can
            // resolve a quarantined key or a possibly-dispatched deposit.
            if (params.pinnedProvider || (pinnedModelPath && !params.autoModelPath)) {
              // This is an exhaustion for the request even though the chain had
              // candidates left, so the same precedence applies: a deposit
              // pointer already recorded outranks this candidate's failure.
              throw failures.topUpUnresolved ?? error;
            }
            this._log(params.logger,
              "WARN",
              `[RoutstrClient] _handleErrorResponse: ${error.name} on ${nextProvider}; trying another provider`
            );
            if (isProviderMintBalanceError(error)) providerMintBalance ??= error;
            if (isThrottledFunding(error)) insufficientBalance ??= error;
            attemptedForSpend.add(nextProvider);
            failures.attemptedProviders.add(nextProvider);
            failures.providerWideExclusions.add(nextProvider);
            if (params.autoModelPath) {
              const tried = new Set(nextTriedModelPaths ?? []);
              if (nextModelPathSelector) {
                tried.add(modelPathCandidateKey(nextProvider, nextModelPathSelector));
              }
              const [next] = await this.providerManager.getModelPathProviderRanking(
                failoverModelId,
                {
                  excludeBaseUrls: attemptedForSpend,
                  excludeModelPaths: tried,
                  acceptableMintUrls: fundedMintUrlsForFailover,
                  ...this._enclavaRankingOptions(params.mode, params.reAdmitProvider),
                }
              );
              nextProvider = next?.baseUrl ?? null;
              nextModelPathSelector = next?.selector;
              nextModelPathPricing = next?.satsPricing ?? undefined;
              nextModelPathLimits = next?.limits;
              nextTriedModelPaths = [...tried];
              if (!nextProvider) {
                // Same degradation as above: no fundable model-path route
                // left, so try the ordinary ranking unpinned.
                nextProvider = this._findNextBestProvider(
                  failoverModelId,
                  baseUrl,
                  attemptedForSpend,
                  fundedMintUrlsForFailover,
                  params.mode,
                  // CashuSpender fallback: the third selection in this request.
                  // It must ask the same admission question as the first, or a
                  // review-disabled node is reachable on hop one and lost here.
                  Boolean(params.confidential),
                  params.reAdmitProvider
                );
                if (nextProvider && attemptedForSpend.has(nextProvider)) {
                  nextProvider = null;
                }
                nextModelPathSelector = undefined;
                nextModelPathPricing = undefined;
                nextModelPathLimits = undefined;
                dropModelPathPin = nextProvider !== null;
              } else {
                dropModelPathPin = false;
              }
              continue;
            }
            nextProvider = this._findNextBestProvider(
              failoverModelId,
              baseUrl,
              attemptedForSpend,
              fundedMintUrlsForFailover,
              params.mode,
              // Same third-hop selection as above (non-model-path branch).
              Boolean(params.confidential),
              params.reAdmitProvider
            );
            if (nextProvider && attemptedForSpend.has(nextProvider)) {
              nextProvider = null;
            }
            continue;
          }
          if (parsedError.type === CoreErrorType.MINT_ERROR) {
            throw new MintError({
              baseUrl,
              statusCode: status,
              mintUrl: params.selectedMintUrl || mintUrl,
              code: parsedError.code,
              parsedError,
              requestId: resolvedRequestId,
            });
          }
          if (handledRedemptionError) {
            throw this._createRedemptionError({
              parsedError,
              baseUrl,
              status,
              mintUrl: params.selectedMintUrl || mintUrl,
              requestId: resolvedRequestId,
              recoveryAttempted,
              recoverySucceeded,
            });
          }
          throw error;
        }
      }

      if (spendResult?.token) {
        // Retry with new provider (reset retry count). Attach the balance that
        // was observed before the retry request so callers do not have to query
        // after the provider may already have charged the request.
        // The failover target may serve the model under a different native id
        // (static mapping), so forward newModel.id, not the original body model.
        // A model-path pin outranks it: the body must name the model exactly
        // as the next node's pinned selector does — a node advertises a route
        // under its own spelling (e.g. deepseek-v4-1-flash), and the node
        // rejects a pair that disagrees with 400 invalid_request.
        // Whichever id wins, a Tinfoil request still needs the enclave's bare
        // model: the failover target's native id is the caller-facing
        // "tinfoil-*" routstr id, so forwarding it verbatim gets 404
        // model_not_found from the enclave and hides the error that triggered
        // the failover (typically a 429).
        const bodyObj =
          body && typeof body === "object"
            ? (body as Record<string, unknown>)
            : undefined;
        const retryModelId = this._upstreamBodyModelId(
          nextModelPathSelector
            ? selectorModelId(nextModelPathSelector) ?? newModel.id
            : newModel.id,
          params.tinfoilEnabled
        );
        const retryBody =
          bodyObj && typeof bodyObj.model === "string"
            ? { ...bodyObj, model: retryModelId }
            : body;
        // An auto-pinned request swaps its selector for one the new node
        // advertised; the failed node's selector is never forwarded.
        const retryBaseHeaders = { ...params.baseHeaders };
        if (nextModelPathSelector !== undefined) {
          retryBaseHeaders[MODEL_PATH_HEADER] = nextModelPathSelector;
        } else if (dropModelPathPin) {
          for (const name of Object.keys(retryBaseHeaders)) {
            if (name.toLowerCase() === MODEL_PATH_HEADER) {
              delete retryBaseHeaders[name];
            }
          }
        }
        const retryResponse = await this._makeRequest({
          ...params,
          path,
          method,
          body: retryBody,
          baseUrl: nextProvider!,
          baseHeaders: retryBaseHeaders,
          selectedModel: newModel,
          token: spendResult.token!,
          selectedMintUrl: spendResult.selectedMintUrl,
          ...mintExclusions(spendResult),
          triedModelPaths: nextTriedModelPaths ?? params.triedModelPaths,
          requiredSats: newRequiredSats,
          autoModelPath:
            nextModelPathSelector !== undefined
              ? {
                  selector: nextModelPathSelector,
                  satsPricing: nextModelPathPricing,
                  limits: nextModelPathLimits,
                }
              : undefined,
          headers: this._withAuthAndTinfoilHeaders(
            retryBaseHeaders,
            spendResult.token!,
            params.tinfoilEnabled,
            newModel.id
          ),
          retryCount: 0,
          // Each provider gets its own transient-socket retry budget; the
          // failed node's must not be charged to the node we just moved to.
          networkRetryCount: 0,
          attemptKind: undefined,
        });
        return retryResponse;
      }
      // No provider left that the wallet can fund. Fall through to the
      // exhaustion handling below, which surfaces the deferred
      // provider-mint / insufficient-balance error.
    }

    // No more providers to try. If the root cause was a specific core error
    // type (e.g. token_already_spent), surface that instead of a generic
    // FailoverError so callers can branch on the specific failure.
    // A provider-mint shortfall that survived every provider is genuine
    // exhaustion from this request's perspective: surface the honest 402.
    // Money in doubt outranks every other deferred failure, including a
    // pre-write refusal from a later candidate: it is the only one an operator
    // must act on, and the only one carrying a deposit pointer.
    if (failures.topUpUnresolved) throw failures.topUpUnresolved;

    if (prewriteError) throw prewriteError;

    if (providerMintBalance) throw providerMintBalance;

    if (insufficientBalance) throw insufficientBalance;

    if (parsedError.type === CoreErrorType.TOKEN_ALREADY_SPENT) {
      throw new TokenAlreadySpentError({
        baseUrl,
        statusCode: status,
        mintUrl,
        parsedError,
        requestId: resolvedRequestId,
      });
    }

    if (parsedError.type === CoreErrorType.MINT_ERROR) {
      throw new MintError({
        baseUrl,
        statusCode: status,
        mintUrl: params.selectedMintUrl || mintUrl,
        code: parsedError.code,
        parsedError,
        requestId: resolvedRequestId,
      });
    }

    if (handledRedemptionError) {
      throw this._createRedemptionError({
        parsedError,
        baseUrl,
        status,
        mintUrl: params.selectedMintUrl || mintUrl,
        requestId: resolvedRequestId,
        recoveryAttempted,
        recoverySucceeded,
      });
    }

    // Financial and pinned-path failures above retain their typed semantics.
    // Ordinary upstream failures return a deduplicated diagnostic envelope.
    if (aggregateFailure) {
      // A final validation rejection cannot explain earlier infrastructure,
      // authentication, or provider-quota failures. Never classify the caller
      // by the arbitrary order in which eligible providers were attempted.
      const statuses = failures.statuses;
      const validationOnly = statuses.every(value => value === 400 || value === 422);
      const uniform = statuses.every(value => value === statuses[0]);
      const responseStatus = validationOnly
        ? (statuses.includes(400) ? 400 : 422)
        : uniform && statuses[0] === 404
          ? 404
        : uniform && statuses[0] >= 500 && statuses[0] <= 599
          ? statuses[0]
          : uniform && (statuses[0] === 429 || statuses[0] === 424)
            ? statuses[0]
          // Every candidate rejected the body itself: the caller can act on a
          // 413 (compact the prompt), but not on a generic 502.
          : uniform && statuses[0] === 413
            ? 413
            : 502;
      // Correlation is useful, but auth, cookies, URLs and per-node rate budgets
      // do not describe the chain. Only a uniform 429 gets a retry deadline.
      const headers: Record<string, string> = {};
      if (upstream?.headers["x-routstr-request-id"]) {
        headers["x-routstr-request-id"] = upstream.headers["x-routstr-request-id"];
      }
      if (responseStatus === 429 && failures.retryAfterAt !== undefined) {
        headers["retry-after"] = String(Math.max(0, Math.ceil((failures.retryAfterAt - Date.now()) / 1000)));
      }
      const response = this._upstreamErrorResponse(
        { status: responseStatus, statusText: upstream?.status === responseStatus ? upstream.statusText : "",
          headers },
        JSON.stringify({ error: {
          type: "all_providers_failed",
          message: failures.errors.map((error) => error.message).join("; "),
          errors: failures.errors,
        } }),
        baseUrl
      )!;
      response.headers.set("content-type", "application/json");
      response.headers.delete("x-routstr-error-scope");
      response.headers.delete("x-routstr-provider");
      (response as any).passthrough = true;
      return response;
    }

    // Unknown-path 404 from the last node tried. The path allowlist differs
    // per node (core version, PROXY_EXTRA_ALLOWED_PATHS), so failover ran
    // first; when no node serves the path, return its 404 verbatim.
    if (unknownPathError) {
      const response = this._upstreamErrorResponse(upstream, responseBody, baseUrl);
      if (response) {
        (response as any).passthrough = true;
        return response;
      }
    }

    throw new FailoverError(
      baseUrl,
      Array.from(this.providerManager.getFailedProviders())
    );
  }

  /**
   * Rebuild the provider's own error response from the captured envelope so a
   * proxy caller can forward it verbatim (status + headers + body).
   *
   * Returns `undefined` when there is no status to forward — notably a network
   * failure (status -1), where `new Response` would also reject any status
   * below 200.
   */
  private _upstreamErrorResponse(
    upstream: UpstreamEnvelope | undefined,
    bodyText: string | undefined,
    baseUrl: string
  ): Response | undefined {
    if (!upstream || upstream.status < 400) return undefined;
    const headers = new Headers(upstream.headers);
    headers.set(
      "content-type",
      upstream.headers["content-type"] ?? "application/json"
    );
    if (!headers.has("x-routstr-provider")) {
      headers.set("x-routstr-provider", baseUrl);
    }
    const response = new Response(bodyText ?? "", {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    });
    if (upstream.attestation) setAttestationMetadata(response, upstream.attestation);
    return response;
  }

  private _createRedemptionError(opts: {
    parsedError: ParsedCoreError;
    baseUrl: string;
    status: number;
    mintUrl?: string;
    requestId?: string;
    recoveryAttempted: boolean;
    recoverySucceeded: boolean;
  }):
    | InvalidTokenError
    | UntrustedMintError
    | CashuRedemptionError
    | TokenConsumedError
    | CoreInternalError {
    const shared = {
      baseUrl: opts.baseUrl,
      statusCode: opts.status,
      mintUrl: opts.mintUrl,
      code: opts.parsedError.code,
      parsedError: opts.parsedError,
      requestId: opts.requestId,
      recoveryAttempted: opts.recoveryAttempted,
      recoverySucceeded: opts.recoverySucceeded,
    };

    if (isInvalidTokenError(opts.parsedError)) {
      return new InvalidTokenError(shared);
    }
    if (isUntrustedMintError(opts.parsedError)) {
      return new UntrustedMintError(shared);
    }
    if (isCashuRedemptionError(opts.parsedError)) {
      return new CashuRedemptionError(shared);
    }
    if (isTokenConsumedError(opts.parsedError)) {
      return new TokenConsumedError(shared);
    }
    if (isCoreInternalError(opts.parsedError)) {
      return new CoreInternalError(shared);
    }

    // Callers guard this helper with isHandledRedemptionError(). Keep a hard
    // failure here so future taxonomy additions cannot silently become generic.
    throw new Error(
      `Unsupported routstr-core redemption error: ${opts.parsedError.type ?? "unknown"}/${opts.parsedError.code ?? "unknown"}`
    );
  }

  /**
   * Classify a refund failure as transient (i.e. safe to ignore and fall
   * through to provider failover) rather than terminal.
   *
   * This race is message-based because its HTTP status (400) is shared with
   * terminal refund failures. The upstream /v1/wallet/refund endpoint returns
   * HTTP 400 with detail "Cannot refund key. There are ongoing requests for
   * this api key." whenever a shared API key still has in-flight requests —
   * an inherent race in apikeys mode where one key is reused across concurrent
   * requests. The balance is still on the key and will be reclaimed by a
   * later refund sweep, so this must not abort the request.
   */
  private _isTransientRefundError(message?: string): boolean {
    if (!message) return false;
    const lower = message.toLowerCase();
    return (
      lower.startsWith("provider wallet operation locked;") ||
      lower.includes("ongoing requests for this api key") ||
      lower.includes("cannot refund key")
    );
  }

  /**
   * Whether the provider's own refund endpoint failed with an upstream server
   * error. In that case the sats are still on the API key and a later refund
   * sweep can reclaim them, so this must fail over rather than abort the
   * request.
   */
  private _isRefundEndpointServerError(status?: number): boolean {
    return (
      status === 500 ||
      status === 502 ||
      status === 503 ||
      status === 504 ||
      status === 521
    );
  }

  /**
   * Handle post-response balance update for API-key settlement.
   */
  private async _handlePostResponseBalanceUpdate(params: {
    sessionId?: string;
    mode: EnclavaMode;
    logger?: SdkLogger;
    token: string;
    baseUrl: string;
    response?: Response;
    /** Body already read from `response` (non-SSE). Saves a second read and
     *  keeps accounting off a body the caller may already have consumed. */
    responseBody?: unknown;
    modelId?: string;
    usage?: UsageTrackingData;
    lifecycleRequestId?: string;
    clientApiKey?: string;
  }): Promise<number> {
    const {
      token,
      baseUrl,
      response,
      responseBody,
      modelId,
      usage,
      lifecycleRequestId,
      clientApiKey,
    } = params;

    // A shared wallet's delta may include other requests, reservations or
    // topups. EOF must not wait for reconciliation, and neither should the
    // next request: attribute only this reply's explicit provider cost.
    // Missing cost remains unavailable (0 under the numeric API), not an
    // invented charge. Headers override body/SSE, including an explicit 0.
    const headerCost = response
      ? extractUsageFromResponseHeaders(response.headers)?.reportedSatsCost
      : undefined;
    let satsSpent = headerCost ?? usage?.reportedSatsCost ?? 0;
    try {
      const latestBalanceInfo = await this.balanceManager.getTokenBalance(
        token,
        baseUrl, params.mode
      );
      this._log(params.logger,
        "DEBUG",
        "LATEST Balance",
        latestBalanceInfo.amount,
        latestBalanceInfo.reserved,
        REDACTED_CREDENTIAL,
        baseUrl
      );
      const storedApiKeyEntry = this.storageAdapter.getApiKey(baseUrl);
      // Only promote the bootstrap credential this read belongs to. A
      // refund/removal and recreation may have installed a different key
      // while wallet-info was pending; its credential and balance are newer.
      if (
        storedApiKeyEntry?.key === token &&
        storedApiKeyEntry.key.startsWith("cashu") &&
        latestBalanceInfo.apiKey
      ) {
        this._replaceApiKey(baseUrl, latestBalanceInfo.apiKey);
      }
      const latestBalance = persistApiKeyBalance(
        this.storageAdapter,
        baseUrl,
        latestBalanceInfo.apiKey ?? token,
        latestBalanceInfo
      );
      if (latestBalance) {
        this.storageAdapter.touchApiKeyLastUsed(baseUrl);
      }
    } catch (e) {
      this._log(params.logger, "WARN", "Could not get updated API key balance:", e);
    }

    await this._trackResponseUsage({
      sessionId: params.sessionId,
      token,
      baseUrl,
      response,
      responseBody,
      modelId,
      satsSpent,
      usage,
      lifecycleRequestId,
      clientApiKey,
    });

    return satsSpent;
  }

  private async _trackResponseUsage(params: {
    sessionId?: string;
    token: string;
    baseUrl: string;
    response?: Response;
    /** Body already read from `response`; only non-SSE callers set it. */
    responseBody?: unknown;
    modelId?: string;
    satsSpent: number;
    usage?: UsageTrackingData;
    lifecycleRequestId?: string;
    clientApiKey?: string;
  }): Promise<void> {
    const {
      token,
      baseUrl,
      response,
      responseBody,
      modelId,
      satsSpent,
      usage: providedUsage,
      lifecycleRequestId,
      clientApiKey,
    } = params;

    if (!response || !modelId) {
      return;
    }

    try {
      let usage = providedUsage;
      let upstreamResponseId = (response as RoutstrResponse).upstreamResponseId;
      let requestId = lifecycleRequestId ?? upstreamResponseId;

      if (!usage || !upstreamResponseId) {
        const contentType = response.headers.get("content-type") || "";

        if (isEventStreamContentType(contentType)) {
          usage = usage ?? (response as any).usage;
          requestId =
            requestId ??
            (response as any).requestId ??
            response.headers.get("x-routstr-request-id") ??
            undefined;

          if (!usage) {
            return;
          }
        } else {
          // Reuse the body the router already read when it has one: the caller
          // may have consumed `response` by now, and a second read would throw.
          let body = responseBody;
          if (body === undefined && !isImageContentType(contentType)) {
            // An encrypted or otherwise non-JSON reply can still report usage in headers.
            body = await response.clone().json().catch(() => undefined);
          }
          usage =
            usage ??
            extractUsageFromResponseBody(body, satsSpent) ??
            undefined;
          upstreamResponseId = upstreamResponseId ?? extractResponseId(body);
          (response as RoutstrResponse).upstreamResponseId = upstreamResponseId;
        }
      }

      if (!usage) {
        // No usage from SSE/body — try response headers (EHBP/Tinfoil path
        // where cost is only in headers because the body is encrypted).
        const headerUsage = extractUsageFromResponseHeaders(response.headers);
        if (headerUsage) {
          usage = headerUsage;
        } else {
          return;
        }
      } else {
        // Merge header-based costs into SSE/body-extracted usage. For EHBP
        // requests, the SSE body may have token counts but no cost breakdown;
        // the headers carry the authoritative cost. Header values take
        // priority when explicitly reported, including zero.
        const headerUsage = extractUsageFromResponseHeaders(response.headers);
        if (headerUsage) {
          // Only override cost fields that headers actually have
          if (headerUsage.reportedSatsCost !== undefined) {
            usage.totalMsats = headerUsage.totalMsats;
            usage.satsCost = headerUsage.reportedSatsCost;
            usage.reportedSatsCost = headerUsage.reportedSatsCost;
          }
          if (headerUsage.cost) usage.cost = headerUsage.cost;
          if (headerUsage.inputMsats) usage.inputMsats = headerUsage.inputMsats;
          if (headerUsage.outputMsats) usage.outputMsats = headerUsage.outputMsats;
          if (headerUsage.totalUsd) usage.totalUsd = headerUsage.totalUsd;
          if (headerUsage.outputImages !== undefined) {
            usage.outputImages = headerUsage.outputImages;
          }
        }
      }

      const finalRequestId = requestId || upstreamResponseId || "unknown";

      const store = this.sdkStore ?? (await getDefaultSdkStore());
      const state = store.getState();

      // Use clientApiKey for matching if provided, otherwise fall back to token
      const matchKey = clientApiKey ?? token;
      const matchingClient = state.clientIds.find(
        (client) => client.apiKey === matchKey
      );

      // Provider IDs are correlation data, not unique keys for local usage.
      const entryId = lifecycleRequestId ?? globalThis.crypto.randomUUID();

      const usageTracking =
        this.usageTrackingDriver ?? getDefaultUsageTrackingDriver();

      const entry = {
        id: entryId,
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
        timestamp: Date.now(),
        modelId,
        baseUrl,
        requestId: finalRequestId,
        nodeRequestId: response.headers.get("x-routstr-request-id") ?? undefined,
        ...usageAttestationMetadata(response),
        upstreamResponseId,
        client: matchingClient?.clientId,
        ...usage,
        // Anthropic responses may omit the body provider; the node can
        // still identify the route in a response header (including SSE).
        provider:
          usage.provider ||
          response.headers.get("x-routstr-provider")?.trim() ||
          undefined,
      };

      await usageTracking.append(entry);
      (response as any).usageEntryId = entry.id;
    } catch (error) {
      // Silently ignore tracking failures
    }
  }

  /**
   * Check wallet balance and throw if insufficient
   */
  private async _checkBalance(baseUrl: string, signal?: AbortSignal): Promise<void> {
    // If a funded API key already exists in storage its balance lives on the
    // provider — skip the local wallet check.
    if (this.storageAdapter.getApiKey(baseUrl)) {
      return;
    }

    const balances = await readAfterWalletSends(
      this.walletAdapter, () => this.walletAdapter.getBalances(), signal
    );
    const totalBalance = Object.values(balances).reduce((sum, v) => sum + v, 0);

    if (totalBalance <= 0) {
      // Other provider keys may hold refundable balance that liquidity raising
      // will pull back before creating this key.
      const refundable = this.storageAdapter
        .getApiKeyDistribution()
        .some((entry) => entry.baseUrl !== baseUrl && entry.amount > 0);
      if (!refundable) throw new InsufficientBalanceError(1, 0);
    }
  }

  // ── Proactive (pre-request) topup ─────────────────────────────────
  // Stored API-key snapshots hold the provider's *available* sats (core's
  // `total_balance`, already net of in-flight holds) plus the last-known
  // `reserved` figure for diagnostics only — never subtract it from
  // `balance`. The trigger and topup both trust this snapshot (no extra
  // balance round-trip); the post-topup figure is persisted as
  // `available + toppedUpAmount`, so the snapshot isn't stale-low and
  // re-triggering.

  /**
   * Wait for a topup if the snapshot cannot cover this request; otherwise
   * refill the margin in the background. A failed topup does not prevent the
   * request from trying the provider (the snapshot may be stale), except a
   * typed prewrite appraisal failure or unresolved transfer.
   */
  private async _topUpIfNeeded(snapshot: Partial<MintExclusions> & {
    mode: EnclavaMode;
    logger?: SdkLogger;
    token: string;
    baseUrl: string;
    mintUrl: string;
    requiredSats: number;
    tokenBalance: number;
    tokenReserved?: number;
    tokenBalanceUnit: "sat" | "msat";
    tokenBalanceUnknown: boolean;
    signal?: AbortSignal;
  }): Promise<void> {
    throwIfFundingAborted(snapshot.signal);
    if (!snapshot.token) return;
    if (snapshot.tokenBalanceUnknown) return;

    // The stored/just-read snapshot is the provider's available balance
    // (`total_balance`), so `reserved` must not be deducted a second time.
    const snapshotAvailableSats = getAvailableBalanceInSats(
      snapshot.tokenBalance,
      snapshot.tokenBalanceUnit
    );
    const snapshotReservedSats = getBalanceInSats(
      snapshot.tokenReserved ?? 0,
      snapshot.tokenBalanceUnit
    );
    // Maintain the margin up front: proactively top up whenever the available
    // balance is below the request price scaled by TOPUP_MARGIN, so the key
    // stays covered at the margin instead of reacting only after a 402.
    const targetSats = snapshot.requiredSats * TOPUP_MARGIN;
    if (snapshotAvailableSats >= targetSats) return;

    const key = JSON.stringify([snapshot.mode, snapshot.baseUrl, snapshot.token]);
    const mustWait = this.treatAsTee(snapshot.baseUrl, snapshot.mode) || snapshotAvailableSats < snapshot.requiredSats;
    this._log(snapshot.logger,
      "DEBUG",
      `[RoutstrClient] _topUpIfNeeded: snapshot available=${snapshotAvailableSats} sat, reserved=${snapshotReservedSats} sat < target=${targetSats} sat (required=${snapshot.requiredSats} x ${TOPUP_MARGIN}) for ${snapshot.baseUrl}; ${mustWait ? "awaiting topup" : "spinning off background topup"}`
    );

    // Concurrent callers join the same deposit. In the margin zone this is
    // deliberately detached for ambient providers. TEE funding must settle
    // first so a failed appraisal or unknown deposit cannot hide behind inference.
    const topup = this._topUpOnce(key, (signal) => this._runProactiveTopup({ ...snapshot, signal }), snapshot.signal);
    if (mustWait) {
      try {
        await topup;
      } catch (e) {
        if (isProviderPrewriteError(e) || isProviderTopUpUnresolvedError(e)) throw e;
        this._log(snapshot.logger,
          "WARN",
          `[RoutstrClient] _topUpIfNeeded: topup crashed for ${snapshot.baseUrl}`,
          e
        );
      }
    } else {
      void topup.catch((e: unknown) => {
        this._log(snapshot.logger,
          "WARN",
          `[RoutstrClient] _topUpIfNeeded: background topup crashed for ${snapshot.baseUrl}`,
          e
        );
      });
    }
  }

  /**
   * The snapshot only triggers automatic funding. The wallet-scoped coordinator
   * checks fresh available balance after earlier funding settles; no stale snapshot
   * arithmetic or optimistic snapshot write can authorize another deposit.
   * Typed prewrite/cancellation and unresolved financial state must surface.
   */
  private async _runProactiveTopup(snapshot: Partial<MintExclusions> & {
    mode: EnclavaMode;
    logger?: SdkLogger;
    token: string;
    baseUrl: string;
    mintUrl: string;
    requiredSats: number;
    tokenBalance: number;
    tokenReserved?: number;
    tokenBalanceUnit: "sat" | "msat";
    signal?: AbortSignal;
  }): Promise<TopUpResult> {
    throwIfFundingAborted(snapshot.signal);
    try {
      return await this._ensureProviderBalance({
        mode: snapshot.mode, signal: snapshot.signal,
        mintUrl: snapshot.mintUrl,
        baseUrl: snapshot.baseUrl,
        token: snapshot.token,
        mintExclusions: mintExclusions(snapshot),
        requiredSats: snapshot.requiredSats,
        targetSats: snapshot.requiredSats * TOPUP_MARGIN,
        minimumFraction: PROACTIVE_TOPUP_MIN_FRACTION,
        minimumDeposit: MIN_DEPOSIT_SATS,
        sizingPolicy: PROPORTIONAL_TOPUP_POLICY,
        lightningMaxFeeSats: this.lightningMaxFeeSats,
      });
    } catch (e) {
      // Preserve explicit pre-send cancellation for _topUpOnce's live-newcomer
      // retry. Financial work that started reports its settlement result instead.
      if (isProviderPrewriteError(e) || isProviderTopUpUnresolvedError(e) || (e as Error)?.name === "AbortError") throw e;
      this._log(snapshot.logger,
        "WARN",
        `[RoutstrClient] _runProactiveTopup: failed for ${snapshot.baseUrl}`,
        e
      );
      return {
        success: false,
        message: `proactive topup failed: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
  }

  private async _ensureProviderBalance(options: Parameters<BalanceManager["ensureBalance"]>[0] & { mode: EnclavaMode }): Promise<TopUpResult> {
    await this._assertFundingReady(options.baseUrl, options.mode, options.signal);
    return this.balanceManager.ensureBalance(options);
  }

  /**
   * Run (or join) the single in-flight topup for an API key. Concurrent
   * callers — proactive spin-offs and 402 handlers alike — share one topUp
   * call instead of stacking multiple deposits.
   */
  private _topUpOnce(
    key: string,
    start: (signal: AbortSignal) => Promise<TopUpResult>,
    signal?: AbortSignal
  ): Promise<TopUpResult> {
    throwIfFundingAborted(signal);
    const existing = this._inflightTopups.get(key);
    if (existing) {
      existing.callers.add(signal);
      // An aborted signal does not mean the financial operation stopped. Wait
      // for settlement; only explicit pre-send cancellation permits replacement.
      const joined = existing.promise.catch((error) => {
        if ((error as Error)?.name !== "AbortError" || !existing.callers.controller.signal.aborted) throw error;
        throwIfFundingAborted(signal);
        return this._topUpOnce(key, start, signal);
      });
      return awaitWithAbort(joined, signal);
    }
    const callers = new FundingCallers();
    callers.add(signal);
    const entry = { callers, promise: Promise.resolve().then(() => {
      throwIfFundingAborted(callers.controller.signal);
      return start(callers.controller.signal);
    }).finally(() => {
      callers.dispose();
      if (this._inflightTopups.get(key) === entry) this._inflightTopups.delete(key);
    }) };
    this._inflightTopups.set(key, entry);
    return awaitWithAbort(entry.promise, signal);
  }

  private getLightningFunding(): LightningFunding {
    if (!this.lightningFundingCoordinator) {
      this.lightningFundingCoordinator = new LightningFunding(
        this.walletAdapter,
        this.storageAdapter,
        undefined,
        this.logger,
      );
    }
    return this.lightningFundingCoordinator;
  }

  /** Route Lightning provider HTTP through the same transport policy as inference/wallet. */
  private _lightningFetcher(baseUrl: string, mode: EnclavaMode): ProviderFetch {
    return guardedProviderFetch(baseUrl, this.providerFetch(baseUrl, mode));
  }

  private _pendingFundingError(
    error: unknown,
    requiredSats: number,
    message?: string,
  ): InsufficientBalanceError {
    const source = isInsufficientBalanceError(error) ? error : undefined;
    const pending = new InsufficientBalanceError(
      source?.required ?? requiredSats,
      source?.available ?? 0,
      source?.maxMintBalance ?? 0,
      source?.maxMintUrl ?? "",
      message ??
        "A Lightning invoice is open for this provider's key, but payment is not confirmed yet",
    );
    pending.fundingUnavailable = source?.fundingUnavailable ?? fundingUnavailableReason(error);
    pending.parsedError = source?.parsedError;
    pending.lightningPending = true;
    return pending;
  }

  /** Fund a new provider key over Lightning after Cashu funding failed. */
  private async _tryLightningCreate(
    baseUrl: string,
    sizing: LightningSizingRequest | number,
    mode: EnclavaMode,
    signal?: AbortSignal,
    logger?: SdkLogger,
    options: { mintUrl?: string; maxFee?: number; recoveryOnly?: boolean } = {},
  ): Promise<LightningCreateOutcome> {
    const coordinator = this.getLightningFunding();
    try {
      const result = await coordinator.fund({
        baseUrl,
        purpose: "create",
        ...(typeof sizing === "number" ? { amountSats: sizing } : { sizing }),
        maxFee: options.maxFee ?? this.lightningMaxFeeSats,
        mintUrl: options.mintUrl,
        recoveryOnly: options.recoveryOnly,
        signal,
        fetcher: this._lightningFetcher(baseUrl, mode),
      });
      if (result.state === "funded") {
        this._log(logger, "DEBUG", `[RoutstrClient] _spendToken: Funded ${baseUrl} over Lightning`);
        return { state: "funded" };
      }
      if (result.state === "unavailable" && result.reason === "key-already-stored") {
        // Another funding path stored the key while this create ran.
        if (this.storageAdapter.getApiKey(baseUrl)) {
          this._log(logger, "DEBUG", `[RoutstrClient] _spendToken: Key already stored for ${baseUrl} during Lightning funding`);
          return { state: "funded" };
        }
      }
      if (result.state === "pending") {
        this._log(logger, "WARN", `[RoutstrClient] _spendToken: Lightning funding for ${baseUrl} is pending`);
        return {
          state: "pending",
          message: result.reason ?? "A Lightning invoice is open for this provider's key, but payment is not confirmed yet",
        };
      }
      this._log(
        logger,
        "WARN",
        `[RoutstrClient] _spendToken: Lightning funding for ${baseUrl} did not settle (state=${result.state})`,
      );
      if (result.state === "unavailable") return { state: "unavailable", reason: result.reason };
      return {
        state: "failed",
        reason: result.reason,
        ...(result.notAttempted ? { notAttempted: true as const } : {}),
      };
    } catch (error) {
      if (isProviderPrewriteError(error) && !coordinator.hasOpenPendingInvoice(baseUrl, "create")) {
        throw error;
      }
      this._log(logger, "WARN", `[RoutstrClient] _spendToken: Lightning funding failed for ${baseUrl}`, error);
      return { state: "failed", reason: error instanceof Error ? error.message : "unknown error" };
    }
  }

  /**
   * Before Cashu creates a fresh provider key, confirm or block an existing
   * dispatched Lightning create invoice. Returns the stored key when the
   * invoice settles; throws a non-failover pending error while it remains open;
   * returns `undefined` after a terminal unpaid invoice is cleared.
   */
  private async _reconcilePendingLightningCreate(
    baseUrl: string,
    sizing: LightningSizingRequest,
    mode: EnclavaMode,
    signal?: AbortSignal,
    logger?: SdkLogger,
  ): Promise<{ key: string } | undefined> {
    const coordinator = this.getLightningFunding();
    if (!coordinator.hasOpenPendingInvoice(baseUrl, "create")) return undefined;
    const outcome = await this._tryLightningCreate(baseUrl, sizing, mode, signal, logger, { recoveryOnly: true });
    if (outcome.state === "funded") {
      const stored = this.storageAdapter.getApiKey(baseUrl);
      if (!stored) {
        throw new Error(
          `[RoutstrClient] _spendToken: Lightning funding did not store an API key for ${baseUrl}`
        );
      }
      return { key: stored.key };
    }
    if (coordinator.hasOpenPendingInvoice(baseUrl, "create")) {
      throw this._pendingFundingError(
        undefined,
        sizing.requiredSats,
        outcome.state === "pending"
          ? outcome.message
          : "A previous Lightning funding invoice is still open; not starting a second deposit",
      );
    }
    return undefined;
  }

  /**
   * Store a freshly minted bootstrap Cashu token as the provider credential.
   *
   * The token is the only credential for its deposit, so it must reach storage
   * before the provider sees it; a failure gives the proofs back to the wallet.
   * Returns the key now stored for `baseUrl`, which is the token itself unless
   * another writer won the race.
   */
  private async _adoptBootstrapCashuKey(
    baseUrl: string,
    cashuToken: string,
    logger?: SdkLogger,
  ): Promise<string | undefined> {
    // Legacy wallet adapters may ignore persistToken. Establish a recovery
    // owner before attempting either key persistence or wallet recovery.
    this.storageAdapter.addXcashuToken(baseUrl, cashuToken);
    try {
      this.storageAdapter.setApiKey(baseUrl, cashuToken);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("ApiKey already exists")
      ) {
        const receiveResult = await this.cashuSpender.receiveToken(cashuToken, false);
        if (receiveResult.success) {
          this.storageAdapter.removeXcashuToken(baseUrl, cashuToken);
          this._log(logger,
            "DEBUG",
            `[RoutstrClient] _spendToken: Token restored successfully, amount=${receiveResult.amount}`
          );
        } else {
          this._log(logger,
            "DEBUG",
            `[RoutstrClient] _spendToken: Token restore failed: ${receiveResult.message}`
          );
        }
        this._log(logger,
          "DEBUG",
          `[RoutstrClient] _spendToken: API key already exists for ${baseUrl}, using existing key`
        );
      } else {
        throw error;
      }
    }
    const stored = this.storageAdapter.getApiKey(baseUrl);

    // This token is now the only credential for its deposit, so it must be
    // stored before the provider sees it. If it cannot be stored, give the
    // proofs back to the wallet instead of paying with it.
    if (stored?.key === cashuToken) {
      try {
        await this.storageAdapter.flush?.();
      } catch (error) {
        const receiveResult = await this.cashuSpender.receiveToken(cashuToken, false);
        if (receiveResult.success) {
          this.storageAdapter.removeXcashuToken(baseUrl, cashuToken);
          if (this.storageAdapter.getApiKey(baseUrl)?.key === cashuToken) {
            this.storageAdapter.removeApiKey(baseUrl);
          }
        }
        throw error;
      }
      // The key record now holds the token; drop the wallet handover copy.
      this.storageAdapter.removeXcashuToken(baseUrl, cashuToken);
    }
    return this.storageAdapter.getApiKey(baseUrl)?.key;
  }

  /**
   * The first pinned deposit creates the credential. Only the confirmed
   * shortfall may be funded by the remaining legs, and only on that key.
   */
  private async _createKeyFromPlan(params: {
    baseUrl: string;
    amount: number;
    legs: FundingLeg[];
    continuePlan: (options: PlannedTopUpOptions) => Promise<TopUpResult>;
    mode: EnclavaMode;
    excludeMints?: string[];
    cashuExcludeMints?: string[];
    signal?: AbortSignal;
    logger?: SdkLogger;
  }): Promise<{ key: string; selectedMintUrl?: string } | undefined> {
    const [first, ...rest] = params.legs;
    throwIfFundingAborted(params.signal);
    this.balanceManager.assertNoUnresolvedTopUp(params.baseUrl);
    if (this.getLightningFunding().hasOpenPendingInvoice(params.baseUrl, "create")) {
      throw this._pendingFundingError(undefined, params.amount);
    }
    // Another caller may have created the key while this waited its turn.
    const existing = this.storageAdapter.getApiKey(params.baseUrl);
    if (existing) return { key: existing.key };

    let key: string | undefined;
    let selectedMintUrl: string | undefined;
    if (first.rail === "lightning") {
      const outcome = await this._tryLightningCreate(
        params.baseUrl,
        first.amountSats,
        params.mode,
        params.signal,
        params.logger,
        { mintUrl: first.mintUrl, maxFee: first.maxFeeSats },
      );
      if (outcome.state === "pending" || this.getLightningFunding().hasOpenPendingInvoice(params.baseUrl, "create")) {
        throw this._pendingFundingError(undefined, params.amount, outcome.state === "pending" ? outcome.message : undefined);
      }
      key = this.storageAdapter.getApiKey(params.baseUrl)?.key;
    } else {
      selectedMintUrl = first.mintUrl;
      const cashuBlockedMints = [...new Set([
        ...this.balanceManager.getRateLimitedMints(params.baseUrl),
        ...(params.cashuExcludeMints ?? []),
      ])];
      const spend = await this.cashuSpender.spend({
        enclavaMode: params.mode,
        mintUrl: first.mintUrl,
        amount: first.amountSats,
        baseUrl: params.baseUrl,
        pinnedMintUrl: first.mintUrl,
        excludeMints: [...new Set([...(params.excludeMints ?? []), ...cashuBlockedMints])],
        rateLimitedMints: cashuBlockedMints,
        signal: params.signal,
      });
      if (spend.token) key = await this._adoptBootstrapCashuKey(params.baseUrl, spend.token, params.logger);
      // If another key won the storage race, the rest of this plan no longer applies.
      if (key && key !== spend.token) return { key };
    }
    if (!key) return undefined;
    if (rest.length === 0) return { key, selectedMintUrl };
    // The key is funded and stored: a cancellation now keeps it rather than
    // discarding a credential that already cost sats.
    if (params.signal?.aborted) return { key, selectedMintUrl };

    const bootstrap = await this.balanceManager.getTokenBalance(key, params.baseUrl, params.mode);
    const available = getAvailableBalanceInSats(bootstrap.amount, bootstrap.unit);
    if (bootstrap.balanceUnknown || bootstrap.isInvalidApiKey || !Number.isFinite(available)) {
      return { key, selectedMintUrl };
    }
    persistApiKeyBalance(this.storageAdapter, params.baseUrl, key, bootstrap);
    const shortfall = Math.ceil(params.amount - available);
    if (shortfall <= 0) return { key, selectedMintUrl };
    const topped = await params.continuePlan({
      baseUrl: params.baseUrl,
      token: key,
      legs: rest,
      requiredSats: shortfall,
      startAvailableSats: available,
      excludeMints: params.excludeMints,
      cashuExcludeMints: params.cashuExcludeMints,
      signal: params.signal,
      mode: params.mode,
    }).catch((error): TopUpResult => {
      if ((error as Error)?.name !== "AbortError" || isProviderPrewriteError(error)) throw error;
      // Creation already persisted the bootstrap credit. Cancellation must not
      // cause a new credential to be created or the first deposit to be lost.
      return { success: false, partial: true, creditedSats: 0, message: "Funding cancelled after bootstrap" };
    });
    if (topped.lightningPending) {
      // A melt is in flight: fail over nowhere, or another provider gets
      // funded for the same request.
      throw this._pendingFundingError(
        undefined,
        params.amount,
        topped.message,
      );
    }
    if (!topped.success) {
      // Keep the credit already earned; the caller's request may still be
      // served, and the reactive top-up can plan again from fresh balances.
      this._log(params.logger,
        "WARN",
        `[RoutstrClient] _spendToken: planned funding for ${params.baseUrl} credited ${topped.creditedSats ?? 0} sats, short of ${shortfall}`,
      );
    }
    return { key, selectedMintUrl };
  }

  /**
   * The mint URL encoded in a Cashu token, or undefined when the token cannot
   * be decoded. Used only to attribute a provider-reported mint failure to the
   * mint whose entry in the exclusion set will trigger rotation.
   */
  private _mintOfCashuToken(token: string): string | undefined {
    try {
      const mint = getTokenMetadata(token).mint;
      return typeof mint === "string" && mint.length > 0 ? mint : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * A structured mint failure from the provider's balance probe: the provider
   * could not credit this Cashu credential because its mint was unreachable,
   * rate-limited, or refused. Sending the inference request would fail with
   * the same error, so callers rotate the mint before dispatch.
   */
  private _mintFailureFromBalance(info: {
    parsedError?: ParsedCoreError;
  }): ParsedCoreError | undefined {
    const parsed = info.parsedError;
    return parsed && shouldFailoverToAnotherMint(parsed) ? parsed : undefined;
  }

  /** Funding failure used when a bootstrap token cannot be credited and no
   *  usable alternative mint exists: the request must not be dispatched. */
  private _bootstrapMintFailureError(
    parsedError: ParsedCoreError,
    failedMintUrl: string,
    amount: number,
  ): InsufficientBalanceError {
    const rateLimited =
      parsedError.type === CoreErrorType.MINT_RATE_LIMITED ||
      parsedError.code === CoreErrorCode.CASHU_MINT_RATE_LIMITED;
    const unreachable =
      parsedError.type === CoreErrorType.MINT_UNREACHABLE ||
      parsedError.code === CoreErrorCode.CASHU_MINT_UNREACHABLE;
    const need = `${Math.ceil(amount)} sats`;
    // Do not call these sats "available": the mint holds them but the provider
    // just refused to credit them. Say what failed, what was not sent, and
    // what the caller can do.
    const message = rateLimited
      ? `${failedMintUrl} is rate-limiting requests right now: the ${need} this request needs cannot be credited, so nothing was sent. Retry in a moment, or add funds on another mint this provider accepts.`
      : unreachable
        ? `${failedMintUrl} is unreachable from the provider right now: the ${need} this request needs cannot be credited, so nothing was sent. Retry in a moment, or add funds on another mint this provider accepts.`
        : `${failedMintUrl} could not be reached or refused the token, so the ${need} this request needs cannot be credited and nothing was sent. Retry with another mint this provider accepts.`;
    const error = new InsufficientBalanceError(amount, 0, 0, failedMintUrl, message);
    if (rateLimited || unreachable) error.fundingUnavailable = "rate-limited-mint";
    return error;
  }

  /**
   * Reclaim a bootstrap token whose mint the provider's balance probe rejected,
   * record the rate limit, and drop the now-dead stored credential. Returns
   * true only when the proofs are back in the wallet — an ambiguous or pending
   * recovery keeps the key/record in place and returns false, because the
   * background recovery owns cleanup from then on.
   */
  private async _restoreRejectedBootstrapToken(args: {
    baseUrl: string;
    token: string;
    failedMintUrl: string;
    parsedError: ParsedCoreError;
    retryAfter?: string;
    signal?: AbortSignal;
    logger?: SdkLogger;
  }): Promise<boolean> {
    const { baseUrl, token, failedMintUrl, parsedError, retryAfter, signal, logger } = args;
    if (isProviderMintUnavailable(parsedError)) {
      this.balanceManager.recordMintRateLimit(
        baseUrl,
        failedMintUrl,
        retryAfterDeadline(retryAfter)
      );
    }
    this._log(logger,
      "WARN",
      `[RoutstrClient] _spendToken: ${parsedError.type ?? "mint_error"} from ${failedMintUrl} while crediting a bootstrap token at ${baseUrl}; restoring it before dispatch`
    );
    let receiveResult:
      | Awaited<ReturnType<CashuSpender["receiveTokenForRecovery"]>>
      | undefined;
    try {
      receiveResult = await this.cashuSpender.receiveTokenForRecovery(
        token,
        signal,
        { mode: "apikeys", baseUrl, token }
      );
    } catch (error) {
      throwIfFundingAborted(signal);
      if ((error as Error | undefined)?.name === "AbortError" || isProviderPrewriteError(error)) {
        throw error;
      }
      this._log(logger,
        "WARN",
        `[RoutstrClient] _spendToken: Could not restore bootstrap token for ${baseUrl}:`,
        error
      );
    }
    if (!receiveResult?.success) {
      this._log(logger,
        "WARN",
        `[RoutstrClient] _spendToken: Bootstrap token for ${baseUrl} was not restored (${receiveResult?.pending ? "recovery pending" : receiveResult?.message ?? "unknown error"}); not dispatching a request the provider already rejected`
      );
      return false;
    }
    this._log(logger,
      "DEBUG",
      `[RoutstrClient] _spendToken: Token restored successfully, amount=${receiveResult.amount}`
    );
    // Only the credential this probe rejected may be removed: a concurrent
    // request may have swapped in the provider's canonical API key.
    if (this.storageAdapter.getApiKey(baseUrl)?.key === token) {
      this.storageAdapter.removeApiKey(baseUrl);
    }
    this.storageAdapter.removeXcashuToken(baseUrl, token);
    return true;
  }

  /**
   * Spend a token using CashuSpender with standardized error handling
   */
  private async _spendToken(params: {
    mode: EnclavaMode;
    logger?: SdkLogger;
    mintUrl: string;
    amount: number;
    baseUrl: string;
    /** Mints excluded on every rail for this request (hard rejection). */
    excludeMints?: string[];
    /** Mints excluded from Cashu only for this request; they may still pay a Lightning melt. */
    cashuExcludeMints?: string[];
    signal?: AbortSignal;
    /** Internal: rotations already spent on this request's balance probes. */
    mintPreflightAttempt?: number;
  }): Promise<MintExclusions & {
    token: string;
    tokenBalance: number;
    tokenReserved: number;
    tokenBalanceUnit: "sat" | "msat";
    tokenBalanceUnknown: boolean;
    selectedMintUrl?: string;
  }> {
    throwIfFundingAborted(params.signal);
    const { mintUrl, amount, baseUrl } = params;
    const exclusions = mintExclusions(params);
    const { excludeMints, cashuExcludeMints } = exclusions;

    this._log(params.logger,
      "DEBUG",
      `[RoutstrClient] _spendToken: amount=${amount}, baseUrl=${baseUrl}, mintUrl=${mintUrl}`
    );

    let parentApiKey = this.storageAdapter.getApiKey(baseUrl);
    let selectedMintUrl: string | undefined;

    // A reused key may belong to another request whose write is pending,
    // or survive a failed save and failed recovery. Do not expose it yet.
    if (parentApiKey) await this.storageAdapter.flush?.();

    // A stored key that is still a bootstrap Cashu token (i.e. the
    // provider's canonical key was never swapped in) may be a zombie: if the
    // first request failed before the swap (e.g. 503 mint_unreachable) the
    // wallet received its proofs back, so the token can never authenticate
    // again. Detect it via the provider's balance endpoint and recreate
    // instead of blindly reusing a dead key.
    if (parentApiKey && parentApiKey.key.startsWith("cashu")) {
      const probedKey = parentApiKey.key;
      let invalid = false;
      let probedMintFailure: { parsedError: ParsedCoreError; retryAfter?: string } | undefined;
      try {
        const balanceInfo = await this.balanceManager.getTokenBalance(probedKey, baseUrl, params.mode);
        invalid = balanceInfo.isInvalidApiKey === true;
        const parsedError = invalid ? undefined : this._mintFailureFromBalance(balanceInfo);
        if (parsedError) {
          probedMintFailure = { parsedError, retryAfter: balanceInfo.retryAfter };
        }
      } catch (e) {
        throwIfFundingAborted(params.signal);
        if (isProviderPrewriteError(e)) throw e;
        this._log(params.logger,
          "WARN",
          "Could not validate existing API key before reuse, keeping it:",
          e
        );
      }
      if (invalid) {
        // A stale probe cannot authorize removing a concurrently replaced key.
        parentApiKey = this.storageAdapter.getApiKey(baseUrl);
        if (parentApiKey?.key === probedKey) {
          if (this.balanceManager.isApiKeyRefundPending(baseUrl, probedKey)) {
            throw new RefundPendingKeyError(baseUrl);
          }
          this._log(params.logger,
            "DEBUG",
            `[RoutstrClient] _spendToken: Stored bootstrap API key for ${baseUrl} is dead (proofs already spent), removing and recreating`
          );
          this.storageAdapter.removeApiKey(baseUrl);
          parentApiKey = null;
        }
      } else if (probedMintFailure) {
        // The provider cannot credit this stored token because its mint is
        // unreachable or rate-limiting: rotate to another supported mint
        // instead of sending a request that is already known to fail.
        const failedMintUrl = this._mintOfCashuToken(probedKey) ?? mintUrl;
        const attempt = params.mintPreflightAttempt ?? 0;
        if (attempt >= MAX_BOOTSTRAP_MINT_ROTATIONS) {
          throw this._bootstrapMintFailureError(probedMintFailure.parsedError, failedMintUrl, amount);
        }
        const restored = await this._restoreRejectedBootstrapToken({
          baseUrl,
          token: probedKey,
          failedMintUrl,
          parsedError: probedMintFailure.parsedError,
          retryAfter: probedMintFailure.retryAfter,
          signal: params.signal,
          logger: params.logger,
        });
        if (!restored) {
          throw this._bootstrapMintFailureError(probedMintFailure.parsedError, failedMintUrl, amount);
        }
        parentApiKey = null;
        excludeRejectedMint(exclusions, failedMintUrl, probedMintFailure.parsedError);
        this._log(params.logger,
          "WARN",
          `[RoutstrClient] _spendToken: ${probedMintFailure.parsedError.type ?? "mint_error"} from ${failedMintUrl}; retrying provider ${baseUrl} with another supported mint`
        );
        return await this._spendToken({
          ...params,
          ...exclusions,
          mintPreflightAttempt: attempt + 1,
        });
      }
    }

    throwIfFundingAborted(params.signal);
    if (!parentApiKey) {
      await this.balanceManager.settleProviderFunding(baseUrl, async continuePlan => {
        throwIfFundingAborted(params.signal);
        parentApiKey = this.storageAdapter.getApiKey(baseUrl);
        if (parentApiKey) return;
        this.balanceManager.assertNoUnresolvedTopUp(baseUrl);
        const policy = PROPORTIONAL_TOPUP_POLICY;
        const lightningSizing: LightningSizingRequest = {
          requiredSats: amount,
          providerKeyAvailableSats: 0,
          policy,
        };

        // Confirm or block an already-dispatched Lightning create invoice
        // before a wallet read or Cashu attempt can strand the open invoice.
        const reconciled = await this._reconcilePendingLightningCreate(
          baseUrl,
          lightningSizing,
          params.mode,
          params.signal,
          params.logger,
        );
        if (reconciled) parentApiKey = this.storageAdapter.getApiKey(baseUrl);

        if (!parentApiKey) {
          const refundTimedOut = new Set<string>();
          const prepare = () => this.balanceManager.planProviderFunding({
            baseUrl, mintUrl, requiredSats: amount, excludeMints, cashuExcludeMints,
            signal: params.signal, sizing: lightningSizing,
            lightningFeeReserveSats: this.lightningMaxFeeSats,
          });
          let snapshot = await prepare();
          if (!snapshot.plan.feasible && amount > 0) {
            await this.balanceManager.raiseCashuLiquidity(
              baseUrl, mintUrl, Math.max(Math.ceil(amount), policy.minimumDeposit),
              params.signal, params.mode, excludeMints, refundTimedOut,
              this.lightningMaxFeeSats, cashuExcludeMints,
            );
            snapshot = await prepare();
          }
          throwIfFundingAborted(params.signal);
          const { plan, spendable, computed } = snapshot;
          lightningSizing.walletSpendableSats = spendable;
          // Only hard rejections exclude a mint as a Lightning payer. A
          // Cashu-only exclusion stays available for the melt.
          lightningSizing.excludeMints = excludeMints;
          const initialAmount = plan.feasible ? plan.totalSats : computed!.cashuAttemptSats;
          if (plan.feasible && plan.legs.length > 1) {
            const planned = await this._createKeyFromPlan({
              ...params, legs: plan.legs, continuePlan,
              excludeMints, cashuExcludeMints,
            });
            if (!planned) throw new InsufficientBalanceError(amount, spendable, 0, "");
            selectedMintUrl = planned.selectedMintUrl;
          } else {
            this._log(params.logger,
              "DEBUG",
              `[RoutstrClient] _spendToken: No existing API key for ${baseUrl}, creating new one via Cashu (amount=${initialAmount}, required=${amount}, walletSpendable=${spendable})`
            );
            const cashuBlockedMints = [...new Set([
              ...this.balanceManager.getRateLimitedMints(baseUrl),
              ...cashuExcludeMints,
            ])];
            const excludedForCashu = [...new Set([...excludeMints, ...cashuBlockedMints])];
            let spendResult: Awaited<ReturnType<CashuSpender["spend"]>> | undefined;
            let createdKey: string | undefined;
            let cashuFailure: InsufficientBalanceError | undefined;
            try {
              spendResult = await this.cashuSpender.spend({
                enclavaMode: params.mode,
                mintUrl: mintUrl,
                amount: initialAmount,
                baseUrl,
                excludeMints: excludedForCashu,
                rateLimitedMints: cashuBlockedMints,
                signal: params.signal,
                refundTimedOut,
              });
              if (spendResult.token) {
                selectedMintUrl = spendResult.selectedMintUrl;
                createdKey = await this._adoptBootstrapCashuKey(
                  baseUrl,
                  spendResult.token,
                  params.logger,
                );
              }
            } catch (error) {
              // Split plans ran above. Only a typed funding gap can trigger the
              // single-invoice Lightning fallback, never an ambiguous failure.
              if (isProviderPrewriteError(error) || !isInsufficientBalanceError(error)) throw error;
              cashuFailure = error;
            }

            // CashuSpender.spend throws on every failed spend, so a funding gap
            // always arrives as a typed InsufficientBalanceError (`cashuFailure`).
            // A resolved spend has no funding gap to raise a Lightning invoice for.
            const cashuUnavailable = fundingUnavailableReason(cashuFailure);

            if (!createdKey && cashuUnavailable && cashuFailure) {
              const outcome = await this._tryLightningCreate(
                baseUrl, lightningSizing, params.mode, params.signal, params.logger
              );
              if (outcome.state === "funded") {
                createdKey = this.storageAdapter.getApiKey(baseUrl)?.key;
              } else if (
                outcome.state === "pending" ||
                this.getLightningFunding().hasOpenPendingInvoice(baseUrl, "create")
              ) {
                throw this._pendingFundingError(
                  cashuFailure,
                  initialAmount,
                  outcome.state === "pending"
                    ? outcome.message
                    : "A Lightning funding invoice is still open; not starting a second deposit",
                );
              } else if (outcome.state === "failed" && !outcome.notAttempted) {
                // Lightning capability existed and a funding attempt genuinely
                // failed with no invoice open: record that this node cannot be
                // funded on either rail so routing can fail over instead of
                // stopping on the Cashu error. `unavailable` outcomes (no
                // payer, no funded mint, key preconditions) and `notAttempted`
                // failures (caller abort, invalid parameters) leave behavior
                // unchanged.
                cashuFailure.lightningFailed = true;
              }
            }

            if (!createdKey) {
              if (cashuFailure) throw cashuFailure;
              this._log(params.logger,
                "ERROR",
                `[RoutstrClient] _spendToken: Failed to create Cashu token for API key creation, error:`,
                spendResult?.error
              );
              throw new Error(
                `[RoutstrClient] _spendToken: Failed to create Cashu token for API key creation, error: ${spendResult?.error}`
              );
            }
          }
          parentApiKey = this.storageAdapter.getApiKey(baseUrl);
          if (!parentApiKey) {
            throw new Error(
              `[RoutstrClient] _spendToken: funding did not store an API key for ${baseUrl}`
            );
          }
        }
      });
      parentApiKey = this.storageAdapter.getApiKey(baseUrl);
    } else {
      this._log(params.logger,
        "DEBUG",
        `[RoutstrClient] _spendToken: Using existing API key for ${baseUrl}, key=${REDACTED_CREDENTIAL}`
      );
    }

    // Also covers the winner when concurrent key creation lost the race.
    await this.storageAdapter.flush?.();
    if (this.storageAdapter.flush && parentApiKey?.key.startsWith("cashu")) {
      // A previous failed save may have left its recovery copy behind.
      // The key is durable now, so that handover copy is no longer needed.
      this.storageAdapter.removeXcashuToken(baseUrl, parentApiKey.key);
    }

    let tokenBalance = 0;
    let tokenReserved = 0;
    let tokenBalanceUnit: "sat" | "msat" = "sat";
    let tokenBalanceUnknown = false;

    const apiKeyDistribution = this.storageAdapter.getApiKeyDistribution();
    const distributionForBaseUrl = apiKeyDistribution.find(
      (d) => d.baseUrl === baseUrl
    );
    if (distributionForBaseUrl) {
      tokenBalance = distributionForBaseUrl.amount;
      tokenReserved = distributionForBaseUrl.reserved ?? 0;
    }

    if (tokenBalance === 0 && parentApiKey) {
      let balanceInfo: Awaited<ReturnType<BalanceManager["getTokenBalance"]>> | undefined;
      try {
        balanceInfo = await this.balanceManager.getTokenBalance(
          parentApiKey.key,
          baseUrl, params.mode
        );
      } catch (e) {
        throwIfFundingAborted(params.signal);
        if (isProviderPrewriteError(e)) throw e;
        this._log(params.logger, "WARN", "Could not get initial API key balance:", e);
      }
      const probedToken = parentApiKey.key;
      const mintFailure = parentApiKey.key.startsWith("cashu") && balanceInfo
        ? this._mintFailureFromBalance(balanceInfo)
        : undefined;
      if (mintFailure && balanceInfo) {
        // A freshly funded bootstrap token that the provider cannot credit:
        // restore its proofs and try another supported mint before dispatch.
        const failedMintUrl = selectedMintUrl ?? this._mintOfCashuToken(probedToken) ?? mintUrl;
        const attempt = params.mintPreflightAttempt ?? 0;
        if (attempt >= MAX_BOOTSTRAP_MINT_ROTATIONS) {
          throw this._bootstrapMintFailureError(mintFailure, failedMintUrl, amount);
        }
        const restored = await this._restoreRejectedBootstrapToken({
          baseUrl,
          token: probedToken,
          failedMintUrl,
          parsedError: mintFailure,
          retryAfter: balanceInfo.retryAfter,
          signal: params.signal,
          logger: params.logger,
        });
        if (!restored) {
          throw this._bootstrapMintFailureError(mintFailure, failedMintUrl, amount);
        }
        excludeRejectedMint(exclusions, failedMintUrl, mintFailure);
        this._log(params.logger,
          "WARN",
          `[RoutstrClient] _spendToken: ${mintFailure.type ?? "mint_error"} from ${failedMintUrl}; retrying provider ${baseUrl} with another supported mint`
        );
        return await this._spendToken({
          ...params,
          ...exclusions,
          mintPreflightAttempt: attempt + 1,
        });
      }
      if (balanceInfo) {
        tokenBalance = balanceInfo.amount;
        tokenReserved = balanceInfo.reserved;
        tokenBalanceUnit = balanceInfo.unit;
        tokenBalanceUnknown = Boolean(balanceInfo.balanceUnknown);
        try {
          // A fresh key is stored at 0. Save what it holds now, or a request
          // that fails leaves its deposit hidden from balances and refunds.
          // This reuses the read above, so there is no extra request.
          persistApiKeyBalance(
            this.storageAdapter,
            baseUrl,
            parentApiKey.key,
            balanceInfo
          );
        } catch (e) {
          this._log(params.logger, "WARN", "Could not get initial API key balance:", e);
        }
      }
    }

    this._log(params.logger,
      "DEBUG",
      `[RoutstrClient] _spendToken: Returning token with balance=${tokenBalance}, reserved=${tokenReserved} ${tokenBalanceUnit}`
    );

    return {
      token: parentApiKey?.key ?? "",
      tokenBalance,
      tokenReserved,
      tokenBalanceUnit,
      tokenBalanceUnknown,
      selectedMintUrl,
      ...exclusions,
    };
  }

  /**
   * Swap the stored API key in one write where the adapter supports it, so
   * storage never holds no key for a funded provider.
   */
  private _replaceApiKey(baseUrl: string, key: string): void {
    if (this.storageAdapter.replaceApiKey) {
      this.storageAdapter.replaceApiKey(baseUrl, key);
      return;
    }
    const previous = this.storageAdapter.getApiKey(baseUrl);
    const refundPending = previous
      ? previous.refundPendingAt !== undefined ||
        this.balanceManager.isApiKeyRefundPending(baseUrl, previous.key)
      : false;
    this.storageAdapter.removeApiKey(baseUrl);
    this.storageAdapter.setApiKey(baseUrl, key);
    // The node resolves the bootstrap token and its canonical form to the same
    // key row, so an unresolved refund must follow the credential swap.
    if (refundPending) {
      this.balanceManager.markApiKeyRefundPending(baseUrl, key);
    }
  }

  /**
   * Remove the stored key unless a refund claim for it is unresolved. The node
   * ties a persisted refund payout to the key, so deleting the only credential
   * that can claim it strands the funds until the node's sweep.
   *
   * Returns true when the key was removed.
   */
  private _removeApiKeyUnlessRefundPending(baseUrl: string, logger?: SdkLogger): boolean {
    const stored = this.storageAdapter.getApiKey(baseUrl);
    if (
      stored &&
      this.balanceManager.isApiKeyRefundPending(baseUrl, stored.key)
    ) {
      this._log(logger,
        "WARN",
        `[RoutstrClient] Keeping API key for ${baseUrl}: a refund for it is unresolved; removing it would strand the payout`
      );
      return false;
    }
    this.storageAdapter.removeApiKey(baseUrl);
    return true;
  }

  /**
   * Build request headers with common defaults and dev mock controls
   */
  private _buildBaseHeaders(
    additionalHeaders: Record<string, string> = {},
    token?: string
  ): Record<string, string> {
    const headers: Record<string, string> = {
      ...additionalHeaders,
      "Content-Type": "application/json",
    };

    return headers;
  }

  /**
   * Attach the provider's API-key auth header.
   */
  private _withAuthHeader(
    headers: Record<string, string>,
    token: string
  ): Record<string, string> {
    return { ...headers, Authorization: `Bearer ${token}` };
  }

  /**
   * The model id to put in the upstream request body for a Tinfoil/EHBP call.
   *
   * The attested enclave expects the bare model id (e.g. `deepseek-v4-1-flash`),
   * not the caller-facing routstr id (`tinfoil-deepseek-v4-1-flash`): the body is
   * HPKE-encrypted, so the proxy routes, prices and looks the model up from the
   * plaintext `X-Routstr-Model` header instead.
   *
   * Every path that (re)writes `body.model` — initial selection, static mapping,
   * model-path pins, failover retries — must funnel through here. A body model
   * the enclave does not know is a 404 `model_not_found`, and that 404 replaces
   * whatever actually failed (e.g. the 429 that triggered the failover).
   *
   * Only strips when the id really is a Tinfoil id: `getTinfoilUpstreamModelId`
   * slices unconditionally, so a bare id must pass through untouched.
   */
  private _upstreamBodyModelId(
    modelId: string,
    tinfoilEnabled?: boolean
  ): string {
    if (!tinfoilEnabled || !isTinfoilModel(modelId)) return modelId;
    return getTinfoilUpstreamModelId(modelId);
  }

  /** The x-routstr-model-path selector on these headers, if any. */
  private _findModelPathHeader(
    headers: Record<string, string>
  ): string | undefined {
    for (const [name, value] of Object.entries(headers)) {
      if (name.toLowerCase() === MODEL_PATH_HEADER) return value;
    }
    return undefined;
  }

  /**
   * Attach auth headers and preserve the plaintext model hint required by the
   * Routstr proxy for Tinfoil/EHBP requests. EHBP encrypts the JSON body, so
   * retries/failover must not rebuild headers from baseHeaders alone or the
   * proxy cannot route/price the encrypted request.
   */
  private _withAuthAndTinfoilHeaders(
    headers: Record<string, string>,
    token: string,
    tinfoilEnabled?: boolean,
    modelId?: string
  ): Record<string, string> {
    const nextHeaders = this._withAuthHeader(headers, token);

    if (tinfoilEnabled && modelId) {
      nextHeaders["X-Routstr-Model"] = modelId;
    }

    return nextHeaders;
  }

}

