import { markError, matchesError } from "./errorBrand";

/**
 * Custom error classes for the Routstr SDK
 * Provides specific error types for different failure modes
 */

import type { ParsedCoreError } from "./errorTypes";
import type { AttestationMetadata } from "./types";

/**
 * Error thrown when balance is insufficient for an operation
 */
export class InsufficientBalanceError extends Error {
  /** Node payment context, including msat amounts and the pricing audit trail. */
  parsedError?: ParsedCoreError;
  constructor(
    public required: number,
    public available: number,
    public maxMintBalance: number = 0,
    public maxMintUrl: string = "",
    customMessage?: string
  ) {
    super(
      customMessage ??
        (`Insufficient balance: need ${required} sats, have ${available} sats available. ` +
          (maxMintBalance > 0
            ? `Largest mint balance: ${maxMintBalance} sats from ${maxMintUrl}`
            : ""))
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
    maxMintUrl: string = ""
  ) {
    const mintList =
      acceptedMints.length > 0 ? acceptedMints.join(", ") : "none advertised";
    super(
      required,
      available,
      maxMintBalance,
      maxMintUrl,
      `No funded mint accepted by ${providerBaseUrl}: need ${required} sats on one of: ${mintList}` +
        (maxMintBalance > 0
          ? ` (largest accepted mint balance: ${maxMintBalance} sats from ${maxMintUrl})`
          : "")
    );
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
 * Which selection step found the policy exhausted.
 *
 * Named rather than numbered because each one is a different reason a request
 * died: the initial pick never tried it, a funding guard forced a move, the
 * upstream refused, or the mint split failed. Operators reading logs and the
 * PR body need to tell them apart.
 */
export type ModelPathExhaustedPhase =
  /** Initial selection: the ranking was empty before any request was sent. */
  | "initial_selection"
  /** Preflight funding (mint balance / unresolved top-up) ruled out the route. */
  | "preflight_funding"
  /** The upstream returned an error for the route. */
  | "upstream_failure"
  /** The Cashu spender or mint-balance check ruled out the route. */
  | "mint_balance";

/**
 * Error thrown when a model-path policy with `fallback: "none"` has no usable
 * route left.
 *
 * The policy is normally a preference: exhaustion degrades to the ordinary
 * price ranking, unpinned. `fallback: "none"` turns it into an egress fence,
 * and this is how the fence reports that it held — the request failed rather
 * than leaving the whitelist. Distinguish it from `NoProvidersAvailableError`:
 * that one means there was nobody to talk to, this one means there was somebody
 * and the operator forbade talking to them.
 */
export class ModelPathExhaustedError extends Error {
  constructor(
    public modelId: string,
    /** The selection step that found no route; see {@link ModelPathExhaustedPhase}. */
    public phase: ModelPathExhaustedPhase,
    options?: { cause?: unknown }
  ) {
    super(
      `Model-path policy exhausted for '${modelId}': no whitelisted route is usable ` +
        `and the policy forbids an unpinned fallback (fallback: "none", phase: ${phase})`,
      options
    );
    markError(this, "ModelPathExhaustedError");
    this.name = "ModelPathExhaustedError";
  }
}

/** True for any copy of {@link ModelPathExhaustedError}, including a bundled one. */
export function isModelPathExhaustedError(e: unknown): e is ModelPathExhaustedError {
  return matchesError(e, "ModelPathExhaustedError");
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
