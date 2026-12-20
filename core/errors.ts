import { markError, matchesError } from "./errorBrand";

/**
 * Custom error classes for the Routstr SDK
 * Provides specific error types for different failure modes
 */

import type { ParsedCoreError } from "./errorTypes";
import type { AttestationMetadata, FundingUnavailableReason } from "./types";

/** Integers stay clean; fractional sats keep at most two decimals. */
export function formatSats(sats: number): string {
  if (!Number.isFinite(sats)) return "0";
  return Number.isInteger(sats) ? String(sats) : String(Number(sats.toFixed(2)));
}

export interface MintShortfallHeld {
  mintUrl: string;
  sats: number;
  /** Why an accepted mint cannot fund this request right now. */
  reason: "rate-limited" | "excluded";
}

/**
 * How the wallet's sats break down for one provider funding attempt.
 *
 * `usableSats` is what this request can actually spend on mints the provider
 * accepts; `held` is accepted mints that cannot be spent right now
 * (rate-limited or excluded); `unaccepted` is funds on mints the provider does
 * not list. Keeping them apart is the point: sats on a mint this request
 * cannot use must never be reported as "available".
 */
export interface MintShortfallInput {
  required: number;
  usableSats: number;
  largestUsableMint?: { mintUrl: string; sats: number };
  held?: MintShortfallHeld[];
  unaccepted?: Array<{ mintUrl: string; sats: number }>;
  providerBaseUrl?: string;
  acceptedMints?: string[];
  /**
   * Set when an accepted, funded mint is rate-limiting requests and holds
   * enough to cover the deposit once it recovers.
   */
  rateLimitedMint?: { mintUrl: string; sats: number };
}

/**
 * Phrase an insufficient-funds failure so it names what blocks the request
 * instead of claiming funds are available that this request cannot spend.
 *
 * Example (rate-limited accepted mint):
 *   "Mint https://mint.minibits.cash/Bitcoin is rate-limiting requests right
 *    now: 40035 sats there are unusable until it recovers, other accepted
 *    mints hold 2 sats, and this request needs 49 sats. Retry in a moment, or
 *    add funds on another mint this provider accepts."
 *
 * Example (accepted mint excluded for this request):
 *   "Need 49 sats on a mint this provider accepts; have 40035 sats on
 *    https://mint.minibits.cash/Bitcoin (accepted, excluded for this request)
 *    and 2 sats on other accepted mints. Short by 47 sats."
 */
export function formatMintShortfall(input: MintShortfallInput): string {
  const required = input.required;
  const usable = Math.max(0, input.usableSats);
  const shortfall = Math.max(0, required - usable);
  const need = formatSats(required);

  if (input.rateLimitedMint && input.rateLimitedMint.sats >= required) {
    const other = usable > 0
      ? `other accepted mints hold ${formatSats(usable)} sats`
      : "no other accepted mint holds sats";
    return (
      `Mint ${input.rateLimitedMint.mintUrl} is rate-limiting requests right now: ` +
      `${formatSats(input.rateLimitedMint.sats)} sats there are unusable until it recovers, ` +
      `${other}, and this request needs ${need} sats. ` +
      "Retry in a moment, or add funds on another mint this provider accepts."
    );
  }

  const blocked: Array<{ mintUrl: string; sats: number; note: string }> = [
    ...(input.held ?? []).map((entry) => ({
      mintUrl: entry.mintUrl,
      sats: entry.sats,
      note: `accepted, ${entry.reason === "rate-limited" ? "rate-limiting requests" : "excluded for this request"}`,
    })),
    ...(input.unaccepted ?? []).map((entry) => ({
      mintUrl: entry.mintUrl,
      sats: entry.sats,
      note: `not accepted by ${input.providerBaseUrl ?? "this provider"}`,
    })),
  ];

  if (blocked.length > 0) {
    const sorted = blocked.sort((a, b) => b.sats - a.sats);
    const shown = sorted.slice(0, 2).map(
      (entry) => `${formatSats(entry.sats)} sats on ${entry.mintUrl} (${entry.note})`
    );
    const rest = sorted.length - shown.length;
    const blockedText = shown.join(", ") +
      (rest > 0 ? `, and ${rest} more mint${rest === 1 ? "" : "s"}` : "");
    const usableText = usable > 0
      ? `${formatSats(usable)} sats on other accepted mints`
      : "no sats on other accepted mints";
    const tail = shortfall > 0
      ? `Short by ${formatSats(shortfall)} sats.`
      : `No single accepted mint holds ${need} sats.`;
    return `Need ${need} sats on a mint this provider accepts; have ${blockedText} and ${usableText}. ${tail}`;
  }

  if (usable >= required && input.largestUsableMint) {
    return (
      `Need ${need} sats on a mint this provider accepts; accepted mints hold ` +
      `${formatSats(usable)} sats, largest ${formatSats(input.largestUsableMint.sats)} sats on ` +
      `${input.largestUsableMint.mintUrl}, but no single mint covers it.`
    );
  }

  const largest = input.largestUsableMint
    ? ` (largest ${formatSats(input.largestUsableMint.sats)} sats on ${input.largestUsableMint.mintUrl})`
    : "";
  return (
    `Need ${need} sats on a mint this provider accepts; accepted mints hold ` +
    `${formatSats(usable)} sats${largest}. Short by ${formatSats(shortfall)} sats.`
  );
}

/**
 * Error thrown when balance is insufficient for an operation
 */
export class InsufficientBalanceError extends Error {
  /** Node payment context, including msat amounts and the pricing audit trail. */
  parsedError?: ParsedCoreError;
  /**
   * Set when the shortfall is not exhaustion: the wallet holds the funds but
   * cannot hand them to this provider as a Cashu token. See
   * `FundingUnavailableReason`.
   */
  fundingUnavailable?: FundingUnavailableReason;
  /**
   * Set when a Lightning funding invoice is open/dispatched but not confirmed
   * paid yet. The request must not fail over to another provider and fund it
   * a second time.
   */
  lightningPending?: true;
  /**
   * Set when Lightning fallback was attempted and definitively failed without
   * leaving an invoice pending, so provider failover is safe even for a
   * `fundingUnavailable` shortfall.
   */
  lightningFailed?: true;
  constructor(
    public required: number,
    public available: number,
    public maxMintBalance: number = 0,
    public maxMintUrl: string = "",
    customMessage?: string
  ) {
    super(
      customMessage ??
        (`Need ${formatSats(required)} sats; ${formatSats(available)} sats are available for this request` +
          (maxMintBalance > 0
            ? `, largest mint balance ${formatSats(maxMintBalance)} sats on ${maxMintUrl}`
            : "") +
          `. Short by ${formatSats(Math.max(0, required - available))} sats.`)
    );
    markError(this, "InsufficientBalanceError");
    this.name = "InsufficientBalanceError";
  }
}

/** Map node millisatoshis to the existing public error's satoshi units. */
export function toInsufficientBalanceError(parsed: ParsedCoreError): InsufficientBalanceError | undefined {
  if (parsed.status !== 402 || parsed.unit !== "msat" ||
    (parsed.type !== "insufficient_quota" && parsed.type !== "minimum_balance_required") ||
    (parsed.code !== "insufficient_balance" && parsed.code !== "minimum_balance_required") ||
    !Number.isSafeInteger(parsed.requiredMsats) || parsed.requiredMsats! < 0 ||
    !Number.isSafeInteger(parsed.availableMsats) || parsed.availableMsats! < 0) return undefined;
  const error = new InsufficientBalanceError(
    parsed.requiredMsats! / 1000, parsed.availableMsats! / 1000, 0, "", parsed.message
  );
  error.parsedError = parsed;
  return error;
}

/**
 * Error thrown when the wallet holds funds, but none on a mint the target
 * provider accepts (or its accepted mints cannot cover the amount).
 *
 * Distinct from `InsufficientBalanceError` because a different provider may
 * accept a mint that is funded: callers should fail over rather than treat
 * this as total wallet exhaustion. It still extends
 * `InsufficientBalanceError` so a genuine exhaustion (no provider can be
 * funded) keeps the public 402 contract.
 */
export class ProviderMintBalanceError extends InsufficientBalanceError {
  constructor(
    required: number,
    available: number,
    public providerBaseUrl: string,
    public acceptedMints: string[],
    maxMintBalance: number = 0,
    maxMintUrl: string = "",
    customMessage?: string
  ) {
    const mintList =
      acceptedMints.length > 0 ? acceptedMints.join(", ") : "none advertised";
    super(
      required,
      available,
      maxMintBalance,
      maxMintUrl,
      customMessage ??
        (`Need ${formatSats(required)} sats on a mint ${providerBaseUrl} accepts (${mintList}); ` +
          `no accepted mint covers it` +
          (maxMintBalance > 0
            ? ` (largest accepted mint: ${formatSats(maxMintBalance)} sats on ${maxMintUrl})`
            : "") +
          `.`)
    );
    this.fundingUnavailable = "no-compatible-mint";
    markError(this, "ProviderMintBalanceError");
    this.name = "ProviderMintBalanceError";
  }
}

/** Wire-level detail of an upstream error response, preserved so callers can forward it. */
export interface UpstreamEnvelope {
  status: number;
  statusText: string;
  /** Lower-cased header name -> value, restricted to forwardable headers. */
  headers: Record<string, string>;
  /** Local SDK metadata, never sourced from the wire envelope. */
  readonly attestation?: AttestationMetadata;
}

/**
 * Error thrown when a provider returns an error response
 */
export class ProviderError extends Error {
  constructor(
    public baseUrl: string,
    public statusCode: number,
    message: string,
    public requestId?: string
  ) {
    super(
      `Provider ${baseUrl} returned ${statusCode}: ${message}` +
        (requestId ? ` (Request ID: ${requestId})` : "")
    );
    this.name = "ProviderError";
  }
}

/**
 * Error thrown when a mint is unreachable
 */
export class MintUnreachableError extends Error {
  constructor(public mintUrl: string) {
    super(
      `Your mint ${mintUrl} is unreachable or is blocking your IP. Please try again later or switch mints.`
    );
    this.name = "MintUnreachableError";
  }
}

/**
 * Error thrown when a token operation fails
 */
export class TokenOperationError extends Error {
  constructor(
    message: string,
    public operation: "send" | "receive" | "refund",
    public mintUrl?: string
  ) {
    super(message);
    this.name = "TokenOperationError";
  }
}

/**
 * Error thrown when provider failover fails
 */
export class FailoverError extends Error {
  constructor(
    public originalProvider: string,
    public failedProviders: string[],
    message?: string
  ) {
    super(
      message ||
        `All providers failed. Original: ${originalProvider}, Failed: ${failedProviders.join(", ")}`
    );
    this.name = "FailoverError";
  }
}

/**
 * Error thrown when streaming response processing fails
 */
export class StreamingError extends Error {
  constructor(
    message: string,
    public finishReason?: string,
    public accumulatedContent?: string
  ) {
    super(message);
    this.name = "StreamingError";
  }
}

/**
 * Error thrown when model is not found on a provider
 */
export class ModelNotFoundError extends Error {
  constructor(public modelId: string, public baseUrl: string) {
    super(`Model '${modelId}' not found on provider ${baseUrl}`);
    this.name = "ModelNotFoundError";
  }
}

/**
 * Error thrown when provider bootstrap fails
 */
export class ProviderBootstrapError extends Error {
  constructor(
    public failedProviders: string[],
    message?: string
  ) {
    super(
      message || `Failed to bootstrap providers. Tried: ${failedProviders.join(", ")}`
    );
    this.name = "ProviderBootstrapError";
  }
}

/**
 * Error thrown when no providers are available
 */
export class NoProvidersAvailableError extends Error {
  constructor() {
    super("No providers are available for model discovery");
    this.name = "NoProvidersAvailableError";
  }
}

/**
 * Error thrown when a Cashu token has already been spent/redeemed.
 *
 * Corresponds to routstr-core's `token_already_spent` error type (HTTP 400).
 * The token is permanently gone — callers must not retry with the same token.
 */
export class TokenAlreadySpentError extends Error {
  /** The provider base URL that returned the error */
  baseUrl: string;
  /** HTTP status from the error response (always 400 for this error) */
  statusCode: number;
  /** The mint URL the token was from (if known) */
  mintUrl?: string;
  /** The parsed structured error from routstr-core */
  parsedError?: ParsedCoreError;
  /** Request ID from the error response */
  requestId?: string;

  constructor(opts: {
    baseUrl: string;
    statusCode?: number;
    mintUrl?: string;
    message?: string;
    parsedError?: ParsedCoreError;
    requestId?: string;
  }) {
    super(
      opts.message ??
        opts.parsedError?.message ??
        "Cashu token already spent — do not retry with the same token"
    );
    this.name = "TokenAlreadySpentError";
    this.baseUrl = opts.baseUrl;
    this.statusCode = opts.statusCode ?? 400;
    if (opts.mintUrl !== undefined) this.mintUrl = opts.mintUrl;
    if (opts.parsedError) this.parsedError = opts.parsedError;
    if (opts.requestId) this.requestId = opts.requestId;
  }
}

export interface CoreRedemptionErrorOptions {
  baseUrl: string;
  statusCode?: number;
  mintUrl?: string;
  code?: string;
  message?: string;
  parsedError?: ParsedCoreError;
  requestId?: string;
  recoveryAttempted?: boolean;
  recoverySucceeded?: boolean;
}

/** Shared context for structured routstr-core token-redemption failures. */
class CoreRedemptionError extends Error {
  baseUrl: string;
  statusCode: number;
  mintUrl?: string;
  code?: string;
  parsedError?: ParsedCoreError;
  requestId?: string;
  recoveryAttempted: boolean;
  recoverySucceeded: boolean;

  constructor(
    name: string,
    defaultStatus: number,
    defaultMessage: string,
    opts: CoreRedemptionErrorOptions
  ) {
    super(opts.message ?? opts.parsedError?.message ?? defaultMessage);
    this.name = name;
    this.baseUrl = opts.baseUrl;
    this.statusCode = opts.statusCode ?? defaultStatus;
    this.recoveryAttempted = opts.recoveryAttempted ?? false;
    this.recoverySucceeded = opts.recoverySucceeded ?? false;
    if (opts.mintUrl !== undefined) this.mintUrl = opts.mintUrl;
    if (opts.code !== undefined) this.code = opts.code;
    if (opts.parsedError) this.parsedError = opts.parsedError;
    if (opts.requestId) this.requestId = opts.requestId;
  }
}

/** Error thrown after provider failover is exhausted for an invalid token. */
export class InvalidTokenError extends CoreRedemptionError {
  constructor(opts: CoreRedemptionErrorOptions) {
    super(
      "InvalidTokenError",
      400,
      "Invalid Cashu token — recovery and provider failover exhausted",
      opts
    );
  }
}

/** Error thrown when provider trust-policy rejection exhausts failover. */
export class UntrustedMintError extends CoreRedemptionError {
  constructor(opts: CoreRedemptionErrorOptions) {
    super(
      "UntrustedMintError",
      400,
      "Source Cashu mint is not accepted — recovery and provider failover exhausted",
      opts
    );
  }
}

/** Error thrown after provider failover is exhausted for a Cashu wallet error. */
export class CashuRedemptionError extends CoreRedemptionError {
  constructor(opts: CoreRedemptionErrorOptions) {
    super(
      "CashuRedemptionError",
      400,
      "Cashu token redemption failed — recovery and provider failover exhausted",
      opts
    );
  }
}

/** Error thrown when a consumed token cannot be recovered after failover. */
export class TokenConsumedError extends CoreRedemptionError {
  constructor(opts: CoreRedemptionErrorOptions) {
    super(
      "TokenConsumedError",
      500,
      "Cashu token was consumed but not credited — recovery and provider failover exhausted",
      opts
    );
  }
}

/** Error thrown for a routstr-core internal redemption fault after failover. */
export class CoreInternalError extends CoreRedemptionError {
  constructor(opts: CoreRedemptionErrorOptions) {
    super(
      "CoreInternalError",
      500,
      "Internal error during token redemption — recovery and provider failover exhausted",
      opts
    );
  }
}

/**
 * Error thrown when the Cashu mint rejects a fee/melt/swap operation.
 *
 * Corresponds to routstr-core's `mint_error` error type (HTTP 422). The token
 * was NOT consumed — the mint rejected the melt — so the sats are still on the
 * token/key. Callers should not remove the token, and may retry with a
 * different mint or a larger token depending on the `code`:
 *
 * - `cashu_token_swap_fees_exceed_amount` — token too small for fees; a fresh
 *   topup with more sats may succeed.
 * - `cashu_foreign_mint_swap_failed` — foreign mint swap failed; a different
 *   mint may succeed.
 */
export class MintError extends Error {
  /** The provider base URL that returned the error */
  baseUrl: string;
  /** HTTP status from the error response (always 422 for this error) */
  statusCode: number;
  /** The mint URL that rejected the operation (if known) */
  mintUrl?: string;
  /** Finer-grained code (e.g. `cashu_token_swap_fees_exceed_amount`) */
  code?: string;
  /** The parsed structured error from routstr-core */
  parsedError?: ParsedCoreError;
  /** Request ID from the error response */
  requestId?: string;

  constructor(opts: {
    baseUrl: string;
    statusCode?: number;
    mintUrl?: string;
    code?: string;
    message?: string;
    parsedError?: ParsedCoreError;
    requestId?: string;
  }) {
    super(
      opts.message ??
        opts.parsedError?.message ??
        "Cashu mint rejected the token (fee/melt failure) — the token was not spent"
    );
    this.name = "MintError";
    this.baseUrl = opts.baseUrl;
    this.statusCode = opts.statusCode ?? 422;
    if (opts.mintUrl !== undefined) this.mintUrl = opts.mintUrl;
    if (opts.code !== undefined) this.code = opts.code;
    if (opts.parsedError) this.parsedError = opts.parsedError;
    if (opts.requestId) this.requestId = opts.requestId;
  }
}

/**
 * Error thrown when mint discovery fails
 */
export class MintDiscoveryError extends Error {
  constructor(
    public baseUrl: string,
    message?: string
  ) {
    super(message || `Failed to discover mints from provider ${baseUrl}`);
    this.name = "MintDiscoveryError";
  }
}

export function isInsufficientBalanceError(error: unknown): error is InsufficientBalanceError {
  return matchesError(error, "InsufficientBalanceError");
}

/** Check this narrower predicate before isInsufficientBalanceError when mapping funding failures. */
export function isProviderMintBalanceError(error: unknown): error is ProviderMintBalanceError {
  return matchesError(error, "ProviderMintBalanceError");
}
