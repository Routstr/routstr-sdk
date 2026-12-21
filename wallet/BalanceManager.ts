import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { getTokenMetadata } from "@cashu/cashu-ts";
import { retryAfterDeadline } from "../utils/retryAfter";
import { excludeRejectedMint, excludeTimedOutMint, mintExclusions, type MintExclusions } from "./mintExclusions";
import { FundingCallers, throwIfFundingAborted } from "./fundingCancellation";
/**
 * BalanceManager - Handles refunding and topping up tokens from providers
 *
 * Handles:
 * - Fetching refund tokens from provider API
 * - Receiving/storing refunded tokens
 * - Topping up API key balances with cashu tokens
 * - Error handling for various refund/topup failure modes
 *
 * Extracted from utils/cashuUtils.ts
 */

import type {
  WalletAdapter,
  StorageAdapter,
  TopUpRecoveryState,
} from "./interfaces";
import { storageIdentity } from "./storageIdentity";
import type { DiscoveryAdapter } from "../discovery/interfaces";
import {
  ambientProviderFetch,
  guardedProviderFetch,
  ProviderDeadlineError,
  ProviderPrewriteError,
  isProviderDeadlineError,
  isProviderPrewriteError,
  type ProviderFetch,
} from "../client/ProviderFetch";
import type { EnclavaMode } from "../client/EnclavaTrust";
import type { RefundResult, TopUpResult, SdkLogger, FundingUnavailableReason } from "../core/types";
import { consoleLogger } from "../core/types";
import { InsufficientBalanceError, ProviderMintBalanceError, formatMintShortfall, type MintShortfallInput } from "../core/errors";
import { markError, matchesError } from "../core/errorBrand";
import {
  parseCoreError,
  CoreErrorType,
  CoreErrorCode,
  isHandledRedemptionError,
  isKeyNotFoundError,
  isNoBalanceToRefundError,
  isProviderMintUnavailable,
  shouldFailoverToAnotherMint,
  type ParsedCoreError,
} from "../core/errorTypes";
import { CashuSpender } from "./CashuSpender";
import { persistApiKeyBalance, stampBalanceRead } from "./apiKeyBalance";
import { LightningFunding } from "./LightningFunding";
import { combinedSpendableSats, planFunding, type FundingLeg, type FundingPlan, type FundingSource } from "./fundingPlan";
import { runWalletSend, waitForWalletSends } from "./walletSendQueue";
import {
  getBalanceInSats,
  getAvailableBalanceInSats,
  isNetworkErrorMessage,
  selectMintWithBalance,
} from "./tokenUtils";
import {
  computeTopupSizing, validFeeCap,
  type LightningSizingRequest,
  type TopupSizingPolicy,
} from "./topupSizing";

// routstr-core's /v1/wallet/info returns `sk-` plus the SHA-256 of the
// original Cashu bearer. Compare that row identity without storing proofs or
// rewriting the credential sent on the wire.
function refundKeyIdentity(key: string): string {
  return key.startsWith("cashu") ? `sk-${bytesToHex(sha256(utf8ToBytes(key)))}` : key;
}

/**
 * Resolver for the transport that carries one provider socket operation.
 *
 * The mode travels as an argument rather than being read from client state at
 * the socket, so a runtime mode switch cannot retarget a request or a queued
 * top-up that is already in flight. The resolver itself must keep a stable
 * identity: `queuedTopUps` and its transport cache are keyed by this function.
 */
type ProviderFetchForMode = (baseUrl: string, mode: EnclavaMode) => ProviderFetch;

/**
 * Options for refunding API key balance
 */
export interface RefundApiKeyOptions {
  /** The mint URL (for NIP-60 wallet operations) */
  mintUrl: string;

  /** The provider base URL */
  baseUrl: string;

  /** The API key to use for authentication */
  apiKey: string;

  /** If true, forces refund even if the API key was used recently */
  forceRefund?: boolean;

  /** Transport policy for this refund; defaults to the manager's current mode. Host-only; never derive from request data. */
  mode?: EnclavaMode;
}

/**
 * Options for topping up API key balance
 */
export interface TopUpOptions {
  signal?: AbortSignal;
  /** The mint URL to spend from */
  mintUrl: string;

  /** The provider base URL */
  baseUrl: string;

  /** Amount to top up in sats */
  amount: number;

  /** Optional specific API key to top up (if not provided, uses stored token) */
  token?: string;

  /**
   * Pin the deposit to this mint instead of letting candidate selection pick
   * one. A pinned mint that cannot cover the amount fails instead of silently
   * spending from another mint, so a multi-mint plan keeps its decision.
   */
  pinnedMintUrl?: string;

  /**
   * `"auto"` (default) keeps the existing whole-amount Lightning fallback when
   * Cashu cannot assemble the deposit. `"never"` reports the Cashu failure so a
   * caller that already planned the Lightning legs itself does not pay twice.
   */
  lightningFallback?: "auto" | "never";

  /**
   * Fee ceiling, in sats, for any melt this top-up dispatches (the automatic
   * fallback and open-invoice reconciliation). Omitted leaves the cap to the
   * wallet adapter, which is what a manual top-up has always done.
   */
  lightningMaxFeeSats?: number;

  /** Transport policy for this top-up; defaults to the manager's current mode. Host-only; never derive from request data. */
  mode?: EnclavaMode;
}

/** Automatic funding expresses a balance requirement, never an additive deposit. */
export interface EnsureBalanceOptions {
  /** @internal Rejections shared with this provider attempt, including subsequent 402 retries. */
  mintExclusions?: MintExclusions;
  mintUrl: string;
  baseUrl: string;
  token: string;
  requiredSats: number;
  /** Fresh provider-key balance at or above this needs no top-up (trigger). */
  targetSats: number;
  minimumDeposit: number;
  minimumFraction: number;
  shortfallMultiplier?: number;
  signal?: AbortSignal;
  /**
   * Fee ceiling reserved on the paying mint for each Lightning leg of a
   * multi-mint funding plan. Defaults to the upstream per-invoice reserve.
   */
  lightningMaxFeeSats?: number;

  /**
   * Proportional total-target sizing. When omitted, the legacy shortfall-based
   * formula is preserved for callers that have not opted in.
   */
  sizingPolicy?: TopupSizingPolicy;

  /** Transport policy for this funding operation; defaults to the manager's current mode. Host-only; never derive from request data. */
  mode?: EnclavaMode;
}

export interface CreateProviderTokenOptions {
  signal?: AbortSignal;
  mintUrl: string;
  baseUrl: string;
  amount: number;
  p2pkPubkey?: string;
  excludeMints?: string[];
  /**
   * Mints skipped only because they are being rate-limited upstream, kept
   * apart from `excludeMints` so an empty candidate set can say why. Mixing
   * them into `excludeMints` made a throttled mint look like wallet
   * exhaustion.
   */
  rateLimitedMints?: string[];
  retryCount?: number;
  /**
   * Restrict candidate selection to this mint. Multi-mint plans pin each
   * deposit so a stale balance cannot move the spend to a mint the plan did not
   * budget for. A pinned mint that cannot cover the amount is an error, not a
   * reason to pick another one.
   */
  pinnedMintUrl?: string;
  /** Transport policy for this token request; defaults to the manager's current mode. Host-only; never derive from request data. */
  mode?: EnclavaMode;
}

/**
 * Where the uncertainty came from.
 *
 * - `guard`: the refusal happened before this attempt minted anything, so the
 *   value in doubt predates it. Skipping the provider costs nothing.
 * - `dispatched`: this attempt minted a token and may have sent it. The value
 *   in doubt belongs to this attempt, and the deposit may already be credited.
 *
 * Routing may treat both as provider-specific; only the operator signal and
 * the wording differ.
 */
export type ProviderTopUpUnresolvedStage = "guard" | "dispatched";

/** An earlier top-up may already have been credited; retries/failover must not fund again. */
export class ProviderTopUpUnresolvedError extends Error {
  constructor(
    readonly baseUrl: string,
    readonly requestId?: string,
    readonly parsedError?: ParsedCoreError,
    readonly stage: ProviderTopUpUnresolvedStage = "dispatched",
  ) {
    super("Provider top-up outcome unresolved; refusing another deposit until recovery");
    this.name = "ProviderTopUpUnresolvedError";
    markError(this, "ProviderTopUpUnresolvedError");
  }

  /** True when the refusal predates this attempt: no token was minted for it. */
  get isPreDispatch(): boolean {
    return this.stage === "guard";
  }
}

/** Entrypoint-safe identity check: the class is duplicated by tsup `splitting: false`. */
export function isProviderTopUpUnresolvedError(e: unknown): e is ProviderTopUpUnresolvedError {
  return matchesError(e, "ProviderTopUpUnresolvedError");
}

/** Mint-confirmed state of the proofs in a stored top-up token. */
export type TopUpProofState =
  | "all_spent"
  | "none_spent"
  | "mixed"
  /** No answer we may act on: no adapter hook, bad token, mint error, PENDING. */
  | "unknown";

/** How a pending top-up row stopped being pending. */
export type TopUpRecoveryCleared =
  /** The mint let us take the token back: the value is ours again. */
  | "reclaimed"
  /** Every proof is spent, so the deposit happened (credit not verified). */
  | "proof_state_spent"
  /** Deposit already settled; only the local row was left to delete. */
  | "cleanup_only";

export interface TopUpRecoveryResult {
  success: boolean;
  message?: string;
  /** Set when the row was durably removed and the provider is unblocked. */
  cleared?: TopUpRecoveryCleared;
  /** Present when a proof-state check ran and did not clear the row. */
  proofState?: TopUpProofState;
}

/** Bound both headers and body; prefer the transport's known pre-write error over a fallback timeout. */
async function withWalletDeadline<T>(timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let fallback: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new ProviderDeadlineError(`Request timed out after ${timeoutMs / 1000} seconds`);
      controller.abort(error);
      // Let an abort-aware transport report its dispatch state before falling
      // back to an ambiguous timeout for transports that ignore abort.
      fallback = setTimeout(() => reject(error), 0);
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
    clearTimeout(fallback);
  }
}

async function readWalletBody(response: Response, signal: AbortSignal): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    signal.throwIfAborted();
    return response.text();
  }
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 16 * 1024 * 1024) {
        cancel();
        throw new Error("Provider wallet response exceeds 16 MiB");
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return parts.join("");
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

export interface ProviderTokenResult {
  success: boolean;
  token?: string;
  error?: string;
  selectedMintUrl?: string;
  amountSpent?: number;
  /**
   * True when the wallet cannot fund the deposit from mints the provider
   * accepts (with the numbers below explaining where the sats actually are).
   * Callers must key off this flag, not the wording of `error`.
   */
  insufficientBalance?: boolean;
  /** True when the wallet is funded, but not on a mint this provider accepts. */
  providerMintsShort?: boolean;
  /** Provider the token was requested for (when fundingUnavailable is set). */
  providerBaseUrl?: string;
  /** Mints the provider advertises as accepted (when fundingUnavailable is set). */
  acceptedMints?: string[];
  /** Amount the provider-mint shortfall needed. */
  requiredAmount?: number;
  /** Total wallet balance at the time of the shortfall. */
  availableBalance?: number;
  /** Largest accepted balance, restricted to throttled mints for a rate limit. */
  maxMintBalance?: number;
  /** Mint URL of `maxMintBalance`. */
  maxMintUrl?: string;
  /**
   * Why no Cashu deposit could be assembled, when the cause is not wallet
   * exhaustion. `providerMintsShort` keeps its old meaning; this adds the
   * rate-limited case that used to collapse into an insufficient-balance
   * result with `maxMintBalance: 0`.
   */
  fundingUnavailable?: FundingUnavailableReason;
}

export interface BalanceState {
  totalBalance: number;
  providerBalances: Record<string, number>;
  mintBalances: Record<string, number>;
}

const RATE_LIMITED_MINT_SKIP_MS = 60_000;
/**
 * How long a mint is deprioritised after a top-up POST to a provider that
 * accepts it produced no answer at all.
 *
 * A structured `mint_rate_limited` arrives with the provider's own verdict and
 * a `retry-after`. A hang carries no verdict: the provider had to redeem this
 * token at that mint before crediting anything, so an unanswered deposit is
 * evidence about the mint at least as often as about the provider, but it is
 * evidence, not proof. The window therefore matches the rate-limit one instead
 * of being longer: enough to stop re-picking the mint on the next attempt,
 * short enough that a wrong guess cannot strand a provider that accepts only
 * that mint for more than a minute.
 */
const UNRESPONSIVE_MINT_SKIP_MS = 60_000;
/** Bound the live cooldown map; expired entries are pruned on every touch. */
const MAX_RATE_LIMITED_MINT_ENTRIES = 64;
const rateLimitedMints = new WeakMap<WalletAdapter, Map<string, number>>();

type ResolvedTopUpOptions = TopUpOptions & {
  mintExclusions?: MintExclusions;
  token: string;
  mode: EnclavaMode;
  /** Present for automatic funding; lets a Lightning fallback size per rail. */
  sizing?: LightningSizingRequest;
  /** Donors that timed out during liquidity raising; shared with mint selection. */
  refundTimedOut?: Set<string>;
};
/** Options for executing an already-planned set of deposits. */
export interface PlannedTopUpOptions {
  baseUrl: string;
  /** The provider key every leg credits. Never re-resolved from storage. */
  token: string;
  legs: FundingLeg[];
  /** Confirmed pre-deposit balance from the current settlement barrier. */
  startAvailableSats?: number;
  /** Sats that must be credited from now on: the actual shortfall, not a buffer. */
  requiredSats: number;
  /** Mints excluded on every rail for this operation (failover ban or hard rejection). */
  excludeMints?: string[];
  /** Mints excluded from Cashu only for this operation; they may still pay a Lightning melt. */
  cashuExcludeMints?: string[];
  signal?: AbortSignal;
  mode?: EnclavaMode;
}

/** Options for planning deposits from a wallet snapshot. */
export interface PlanProviderFundingOptions {
  baseUrl: string;
  mintUrl: string;
  requiredSats: number;
  preferredSats?: number;
  sizing?: LightningSizingRequest;
  /** Mints excluded on every rail for this operation (failover ban or hard rejection). */
  excludeMints?: string[];
  /** Mints excluded from Cashu only for this operation; they may still pay a Lightning melt. */
  cashuExcludeMints?: string[];
  lightningFeeReserveSats?: number;
  minimumLegSats?: number;
  maxLegs?: number;
  signal?: AbortSignal;
}

interface QueuedTopUp {
  contributions: ResolvedTopUpOptions[];
  fundedContributions?: ResolvedTopUpOptions[];
  callers: FundingCallers;
  amount: number;
  result: Promise<TopUpResult>;
}

/**
 * A top-up waiting behind another send takes in the top-ups from the same
 * wallet for the same provider and resolved API key that arrive meanwhile.
 */
// Do not let a caller join a batch that uses a different transport policy.
const queuedTopUps = new WeakMap<WalletAdapter, WeakMap<ProviderFetchForMode, Map<string, QueuedTopUp>>>();

// Transport-policy batches still share a settlement barrier at the provider:
// a second batch must not mint before the first dispatch has been resolved.
const topUpSettlementsByWallet = new WeakMap<WalletAdapter, Map<string, Promise<unknown>>>();
const topUpSettlementsByStore = new WeakMap<object, Map<string, Promise<unknown>>>();
// Full in-process state for legacy adapters, and a cleanup barrier while a
// durable adapter's ledger row is temporarily absent during deletion.
const topUpStates = new WeakMap<object, Map<string, Map<string, TopUpRecoveryState>>>();

// Match the HTTP wallet endpoints: add a missing slash, but preserve
// repeated slashes because the server may route those paths differently.
function walletEndpointBaseUrl(baseUrl: string): string {
  return baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
}

function refundMarkerId(baseUrl: string, key: string): string {
  return JSON.stringify([walletEndpointBaseUrl(baseUrl), refundKeyIdentity(key)]);
}

type ProviderWalletOperation = {
  type: "topup" | "refund";
  /** Last non-skipped completion, even if other calls are still active. */
  lastEndTime?: number;
  /** Every live same-type caller, shared across managers of this wallet. */
  activeIds: Set<number>;
};

/** Monotonic source of provider-wallet call IDs. */
let nextProviderWalletOperationId = 0;

/** Per-provider wallet mutations (topup / refund) of each wallet */
const providerWalletOperations = new WeakMap<
  WalletAdapter,
  Map<string, ProviderWalletOperation>
>();

// Managers sharing an SDK store see the same quarantine, including when
// the adapter cannot persist a marker or the caller supplied an unstored key.
interface RefundMarkers {
  pending: Set<string>;
  settlements: Map<string, Promise<unknown>>;
}
const refundMarkersByStorage = new WeakMap<object, RefundMarkers>();

/**
 * Split the wallet's mint balances into the three facts the failure message
 * needs: sats this request can spend (accepted and not excluded), accepted
 * mints that hold sats but cannot spend them right now (rate-limited or
 * excluded), and sats on mints the provider does not accept at all.
 */
function mintShortfallBreakdown(args: {
  balances: Record<string, number>;
  units: Record<string, "sat" | "msat">;
  required: number;
  acceptedMints: string[];
  supportedMintsOnly: boolean;
  excludeMints: string[];
  rateLimitedMints: string[];
  providerBaseUrl: string;
}): MintShortfallInput {
  const {
    balances, units, required, acceptedMints, supportedMintsOnly,
    excludeMints, rateLimitedMints, providerBaseUrl,
  } = args;
  const excludedSet = new Set(excludeMints);
  const rateLimitedSet = new Set(rateLimitedMints);
  let usableSats = 0;
  let largestUsableMint: { mintUrl: string; sats: number } | undefined;
  const held: NonNullable<MintShortfallInput["held"]> = [];
  const unaccepted: NonNullable<MintShortfallInput["unaccepted"]> = [];

  for (const mintUrl in balances) {
    const sats = getBalanceInSats(balances[mintUrl], units[mintUrl]);
    if (!Number.isFinite(sats) || sats <= 0) continue;
    const accepted = !supportedMintsOnly || acceptedMints.includes(mintUrl);
    if (!accepted) {
      unaccepted.push({ mintUrl, sats });
    } else if (rateLimitedSet.has(mintUrl)) {
      held.push({ mintUrl, sats, reason: "rate-limited" });
    } else if (excludedSet.has(mintUrl)) {
      held.push({ mintUrl, sats, reason: "excluded" });
    } else {
      usableSats += sats;
      if (!largestUsableMint || sats > largestUsableMint.sats) {
        largestUsableMint = { mintUrl, sats };
      }
    }
  }

  return {
    required,
    usableSats,
    largestUsableMint,
    held,
    unaccepted,
    providerBaseUrl,
    acceptedMints: supportedMintsOnly ? acceptedMints : undefined,
  };
}

/**
 * BalanceManager handles token refunds and topups from providers
 */
export class BalanceManager {
  private cashuSpender: CashuSpender;
  private get providerWalletOps(): Map<string, ProviderWalletOperation> {
    let operations = providerWalletOperations.get(this.walletAdapter);
    if (!operations) {
      operations = new Map();
      providerWalletOperations.set(this.walletAdapter, operations);
    }
    return operations;
  }
  /** Cooldown (ms) between opposite operations on the same provider */
  private static readonly PROVIDER_WALLET_COOLDOWN_MS = 10_000;
  /** Providers that have timed out during the current refund cascade. */
  private _refundTimedOutProviders: Set<string> = new Set();
  private readonly storageScope: object;
  private readonly refundMarkers: RefundMarkers;
  private readonly logger: SdkLogger;
  /** One Lightning coordinator per manager (in-flight map is instance-scoped). */
  private lightningFundingCoordinator?: LightningFunding;

  constructor(
    private walletAdapter: WalletAdapter,
    private storageAdapter: StorageAdapter,
    private discoveryAdapter?: DiscoveryAdapter,
    cashuSpender?: CashuSpender,
    logger?: SdkLogger,
    private readonly providerFetch: ProviderFetchForMode = ambientProviderFetch,
    /**
     * Current client mode, consulted only when a caller omits `mode` on a
     * top-level operation. Every nested call receives the mode snapshotted at
     * the operation's entry instead of re-reading it here.
     */
    private readonly readMode: () => EnclavaMode = () => "off",
  ) {
    this.storageScope = storageIdentity(storageAdapter);
    this.refundMarkers = refundMarkersByStorage.get(this.storageScope) ?? {
      pending: new Set(), settlements: new Map(),
    };
    refundMarkersByStorage.set(this.storageScope, this.refundMarkers);
    this.logger = (logger ?? consoleLogger).child("BalanceManager");
    if (cashuSpender) {
      this.cashuSpender = cashuSpender;
    } else {
      this.cashuSpender = new CashuSpender(
        walletAdapter,
        storageAdapter,
        discoveryAdapter,
        this,
        this.logger
      );
    }
  }

  private fetchWallet(
    baseUrl: string,
    url: string,
    init: RequestInit,
    mode: EnclavaMode,
  ): Promise<Response> {
    return guardedProviderFetch(baseUrl, this.providerFetch(baseUrl, mode))(url, init);
  }

  /**
   * Check whether a wallet operation (topup/refund) may run for a provider.
   * Returns the reason when blocked.
   */
  private _canRunProviderWalletOperation(
    baseUrl: string,
    type: "topup" | "refund"
  ): { allowed: boolean; reason?: string } {
    const key = walletEndpointBaseUrl(baseUrl);
    const existing = this.providerWalletOps.get(key);
    if (!existing) {
      return { allowed: true };
    }
    if (existing.type === type) {
      return { allowed: true };
    }
    // Opposite type in progress or recently completed
    if (existing.activeIds.size > 0) {
      return {
        allowed: false,
        reason: `Provider wallet operation locked; ${existing.type} in progress`,
      };
    }
    if (existing.lastEndTime !== undefined) {
      const elapsed = Date.now() - existing.lastEndTime;
      if (elapsed < BalanceManager.PROVIDER_WALLET_COOLDOWN_MS) {
        return {
          allowed: false,
          reason: `Provider wallet operation locked; recent ${existing.type} completed ${Math.round(elapsed / 1000)}s ago`,
        };
      }
    }
    // Cooldown expired — clean up stale entry
    this.providerWalletOps.delete(key);
    return { allowed: true };
  }

  private _beginProviderWalletOperation(
    baseUrl: string,
    type: "topup" | "refund"
  ): number {
    const id = ++nextProviderWalletOperationId;
    const key = walletEndpointBaseUrl(baseUrl);
    const existing = this.providerWalletOps.get(key);
    if (existing?.type === type) {
      // Keep earlier live callers and any real completion timestamp. A later
      // no-op must not erase either one's protection.
      existing.activeIds.add(id);
    } else {
      this.providerWalletOps.set(key, {
        type,
        activeIds: new Set([id]),
      });
    }
    return id;
  }

  private _endProviderWalletOperation(
    baseUrl: string,
    type: "topup" | "refund",
    id: number,
    skipped = false
  ): void {
    const key = walletEndpointBaseUrl(baseUrl);
    const existing = this.providerWalletOps.get(key);
    if (!existing || existing.type !== type || !existing.activeIds.delete(id)) {
      return;
    }
    // Record every non-skipped completion: later active calls might all skip.
    // A skip neither starts a new cooldown nor extends an existing one.
    if (!skipped) existing.lastEndTime = Date.now();
    if (existing.activeIds.size === 0 && existing.lastEndTime === undefined) {
      this.providerWalletOps.delete(key);
    }
  }

  private _storedRefundKey(baseUrl: string, key: string) {
    const stored = this.storageAdapter.getApiKey?.(baseUrl);
    return stored && (stored.key === key || refundKeyIdentity(stored.key) === refundKeyIdentity(key))
      ? stored : null;
  }

  /**
   * Whether a refund claim for this key was started and has not resolved.
   *
   * Such a key is quarantined from funding: the node may already have paid out
   * a refund token tied to it, and it re-serves that token only while the key's
   * balance is zero. A top-up (or a replacement key) would make the next refund
   * claim the new deposit instead, stranding the earlier payout.
   *
   * The persisted marker is authoritative where the adapter supports it; the
   * in-memory map keeps custom adapters safe within one process.
   */
  isApiKeyRefundPending(baseUrl: string, key: string): boolean {
    const stored = this._storedRefundKey(baseUrl, key);
    if (stored?.refundPendingAt !== undefined) return true;
    // Explicitly supplied credentials and legacy adapters may have no
    // persisted marker. Those claims use the same identity in memory.
    return this.refundMarkers.pending.has(refundMarkerId(baseUrl, key));
  }

  /** Record that a refund claim for this key may have been dispatched. */
  markApiKeyRefundPending(baseUrl: string, key: string): void {
    const stored = this._storedRefundKey(baseUrl, key);
    if (stored && this.storageAdapter.markApiKeyRefundPending) {
      this.storageAdapter.markApiKeyRefundPending(baseUrl, stored.key);
    } else {
      this.refundMarkers.pending.add(refundMarkerId(baseUrl, key));
    }
  }

  /** The claim resolved: a token was received, or the node proved nothing is owed. */
  clearApiKeyRefundPending(baseUrl: string, key: string): void {
    this.refundMarkers.pending.delete(refundMarkerId(baseUrl, key));
    const stored = this._storedRefundKey(baseUrl, key);
    if (stored) this.storageAdapter.clearApiKeyRefundPending?.(baseUrl, stored.key);
  }

  /** Refuse to fund a key that has an unresolved refund claim. */
  private _refundPendingTopUp(baseUrl: string, apiKey: string): TopUpResult | undefined {
    if (!this.isApiKeyRefundPending(baseUrl, apiKey)) return undefined;
    this.logger.warn(
      `Skipping topup for ${baseUrl} - unresolved refund for this key; funding it would strand the refund payout`
    );
    return {
      success: false,
      refundPending: true,
      message:
        "Refund outcome unresolved for this key; top-up refused until it is reclaimed",
    };
  }

  /** Provider-accepted mints and per-mint balances used for sizing/refunds. */
  private async _getCashuWalletLiquidity(
    baseUrl: string,
    excludeMints: string[] = [],
    cashuExcludeMints: string[] = [],
  ): Promise<{ spendableSats: number; blockedSats: number }> {
    const balances = await runWalletSend(this.walletAdapter, () => this.walletAdapter.getBalances());
    const units = this.walletAdapter.getMintUnits();
    const providerMints =
      baseUrl && this.discoveryAdapter
        ? this.discoveryAdapter.getCachedMints()[
            baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`
          ] || []
        : [];
    const supportedMintsOnly = providerMints.length > 0;
    const rateLimited = new Set([...this.getRateLimitedMints(baseUrl), ...cashuExcludeMints]);
    const excluded = new Set([...excludeMints, ...rateLimited]);
    let spendableSats = 0;
    let blockedSats = 0;
    for (const url in balances) {
      const sats = Math.floor(getBalanceInSats(balances[url], units[url]));
      if (!Number.isFinite(sats) || sats <= 0) continue;
      const accepted = !supportedMintsOnly || providerMints.includes(url);
      if (accepted && !excluded.has(url)) {
        if (sats > spendableSats) spendableSats = sats;
      } else if (!accepted || rateLimited.has(url)) {
        // Rate-limited, Cashu-only excluded, or incompatible mints take the
        // Lightning/failover path. A hard-excluded accepted mint does not, so
        // it must not suppress liquidity raising/refunds.
        if (sats > blockedSats) blockedSats = sats;
      }
    }
    return { spendableSats, blockedSats };
  }

  /**
   * Largest single-mint wallet balance this provider can accept right now.
   * A Cashu deposit is a single token, so fragmented balances cannot be
   * combined for one deposit without splitting.
   */
  async getCashuSpendableWalletSats(
    baseUrl: string,
    excludeMints: string[] = [],
    cashuExcludeMints: string[] = [],
  ): Promise<number> {
    return (await this._getCashuWalletLiquidity(baseUrl, excludeMints, cashuExcludeMints)).spendableSats;
  }

  /**
   * Refund other provider keys, oldest `lastUsed` first, until the provider's
   * wallet can cover `neededSats` with a feasible funding plan. Only the needed
   * amount is pursued; the optional top-up buffer never forces a refund.
   *
   * A funded mint that this provider cannot use right now (rate-limited or
   * incompatible) is left for Lightning fallback / provider failover rather
   * than triggering a destructive refund sweep.
   */
  async raiseCashuLiquidity(
    baseUrl: string,
    mintUrl: string,
    neededSats: number,
    signal?: AbortSignal,
    mode?: EnclavaMode,
    excludeMints: string[] = [],
    timedOut: Set<string> = new Set<string>(),
    lightningFeeReserveSats?: number,
    cashuExcludeMints: string[] = [],
  ): Promise<number> {
    throwIfFundingAborted(signal);
    if (!Number.isFinite(neededSats) || neededSats <= 0) {
      return this.getCashuSpendableWalletSats(baseUrl, excludeMints, cashuExcludeMints);
    }
    const liquidity = await this._getCashuWalletLiquidity(baseUrl, excludeMints, cashuExcludeMints);
    const current = liquidity.spendableSats;
    if (current >= neededSats) return current;
    // A funded blocked mint can already explain the failure (and route to
    // Lightning / provider failover). Refunding other keys cannot unblock it.
    if (liquidity.blockedSats >= neededSats) return current;

    const refundable = this.storageAdapter
      .getApiKeyDistribution()
      .filter((entry) => entry.baseUrl !== baseUrl && entry.amount > 0)
      .reduce((sum, entry) => sum + entry.amount, 0);
    if (refundable <= 0) return current;
    const snapshot = () => this.planProviderFunding({
      baseUrl, mintUrl, requiredSats: neededSats, excludeMints, cashuExcludeMints,
      signal, lightningFeeReserveSats,
    });
    const before = await snapshot();
    if (before.plan.feasible || before.spendable + refundable < neededSats) return current;

    await this._refundOtherProvidersForTopUp(
      baseUrl,
      mintUrl,
      0,
      async () => (await snapshot()).plan.feasible,
      signal,
      mode ?? this.readMode(),
      timedOut,
    );
    return this.getCashuSpendableWalletSats(baseUrl, excludeMints, cashuExcludeMints);
  }

  async getBalanceState(): Promise<BalanceState> {
    const mintBalances = await this.walletAdapter.getBalances();
    const units = this.walletAdapter.getMintUnits();

    let totalMintBalance = 0;
    const normalizedMintBalances: Record<string, number> = {};
    for (const url in mintBalances) {
      const balance = mintBalances[url];
      const unit = units[url];
      const balanceInSats = getBalanceInSats(balance, unit);
      normalizedMintBalances[url] = balanceInSats;
      totalMintBalance += balanceInSats;
    }

    const providerBalances: Record<string, number> = {};
    let totalProviderBalance = 0;

    const apiKeys = this.storageAdapter.getAllApiKeys();
    for (const apiKey of apiKeys) {
      if (!providerBalances[apiKey.baseUrl]) {
        providerBalances[apiKey.baseUrl] = 0;
      }
      providerBalances[apiKey.baseUrl] += apiKey.balance;
      totalProviderBalance += apiKey.balance;
    }

    return {
      totalBalance: totalMintBalance + totalProviderBalance,
      providerBalances,
      mintBalances: normalizedMintBalances,
    };
  }

  /**
   * Refund API key balance - convert remaining API key balance to cashu token
   * @param options - Refund options including forceRefund flag
   * @returns Refund result
   */
  async refundApiKey(options: RefundApiKeyOptions): Promise<RefundResult> {
    const { mintUrl, baseUrl, apiKey, forceRefund } = options;
    // Snapshot once: a refund keeps the policy it started with.
    const mode = options.mode ?? this.readMode();

    const guard = this._canRunProviderWalletOperation(baseUrl, "refund");
    if (!guard.allowed) {
      this.logger.log(`Skipping refund for ${baseUrl} - ${guard.reason}`);
      return { success: false, skipped: true, message: guard.reason };
    }

    const operationId = this._beginProviderWalletOperation(baseUrl, "refund");

    let skipped = false;
    try {
      const key = refundMarkerId(baseUrl, apiKey);
      const settlements = this.refundMarkers.settlements;
      const previous = settlements.get(key);
      const run = () => this._refundApiKeyImpl({ mintUrl, baseUrl, apiKey, forceRefund, mode });
      const current = previous ? previous.then(run) : run();
      const tail = current.catch(() => {});
      settlements.set(key, tail);
      void tail.then(() => { if (settlements.get(key) === tail) settlements.delete(key); });
      const result = await current;
      skipped = result.skipped === true;
      return result;
    } catch (error) {
      // A proven pre-write failure, unlike a lost reply, did not start a claim.
      skipped = isProviderPrewriteError(error);
      throw error;
    } finally {
      this._endProviderWalletOperation(baseUrl, "refund", operationId, skipped);
    }
  }

  private async _refundApiKeyImpl(
    options: RefundApiKeyOptions & { mode: EnclavaMode }
  ): Promise<RefundResult> {
    const { mintUrl, baseUrl, apiKey, forceRefund, mode } = options;

    if (!apiKey) {
      this.logger.warn(`refundApiKey: aborting for ${baseUrl} - no API key`);
      return { success: false, skipped: true, message: "No API key to refund" };
    }

    // If forceRefund is not true, skip refund if the API key was used in the last 5 minutes
    if (!forceRefund) {
      const apiKeyEntry = this.storageAdapter.getApiKey(baseUrl);
      if (apiKeyEntry?.lastUsed) {
        const fiveMinutesAgo = Date.now() - 5 * 60 * 1000;
        if (apiKeyEntry.lastUsed > fiveMinutesAgo) {
          this.logger.log(
            `refundApiKey: skipping ${baseUrl} - used ${Math.round((Date.now() - apiKeyEntry.lastUsed) / 1000)}s ago`
          );
          return {
            success: false,
            skipped: true,
            message: "API key was used recently, skipping refund",
          };
        }
      }
    }

    let fetchResult: Awaited<ReturnType<BalanceManager["fetchRefundToken"]>> | undefined;

    try {
      // The per-key settlement queue covers the full operation, so only this
      // attempt can change the marker until its response and payout settle.
      const wasPending = this.isApiKeyRefundPending(baseUrl, apiKey);
      try {
        this.markApiKeyRefundPending(baseUrl, apiKey);
        if (this.storageAdapter.markApiKeyRefundPending) await this.storageAdapter.flush?.();
      } catch (error) {
        if (!wasPending) await this._clearUnsentRefundMarker(baseUrl, apiKey);
        this.logger.error("Could not persist refund quarantine", error);
        return { ...this._handleRefundError(error, mintUrl), skipped: true };
      }
      try {
        fetchResult = await this.fetchRefundToken(baseUrl, apiKey, false, mode);
      } catch (error) {
        if (!wasPending && isProviderPrewriteError(error)) await this._clearUnsentRefundMarker(baseUrl, apiKey);
        throw error;
      }

      // The provider proved this key holds nothing and that no payout was ever
      // made for it, so the stored key is dead weight: keeping it means every
      // refund sweep re-reads the same 400 forever.
      if (fetchResult.noBalance) {
        this.clearApiKeyRefundPending(baseUrl, apiKey);
        this.logger.log(
          `refundApiKey: provider says no balance for ${baseUrl}; removing API key`
        );
        // Never delete a key that replaced this one while the request was in
        // flight — same guard as the token_already_spent / key_not_found paths.
        if (this._storedRefundKey(baseUrl, apiKey)) {
          this.storageAdapter.removeApiKey(baseUrl);
        }
        return { success: true, message: "No balance to refund, key cleaned up" };
      }

      // If the token is already spent, clean up the key — there's nothing
      // to refund and keeping the key wastes future refund attempts.
      if (fetchResult.parsedError?.type === CoreErrorType.TOKEN_ALREADY_SPENT) {
        this.clearApiKeyRefundPending(baseUrl, apiKey);
        this.logger.warn(
          `refundApiKey: token_already_spent for ${baseUrl}; removing API key if it is still current`
        );
        // The refund response may belong to a key that was replaced while the
        // request was in flight. Never delete a newer key for the same provider.
        if (this._storedRefundKey(baseUrl, apiKey)) {
          this.storageAdapter.removeApiKey(baseUrl);
        }
        return {
          success: false,
          message: fetchResult.error || "Token already spent",
          requestId: fetchResult.requestId,
          status: fetchResult.status,
          parsedError: fetchResult.parsedError,
        };
      }

      // A refund for a key this node does not know answers 401 key_not_found —
      // the key is permanently dead, so clean it up instead of leaving it for
      // endless refund sweeps. Same "only if still current" guard as
      // token_already_spent above.
      if (fetchResult.keyNotFound) {
        this.clearApiKeyRefundPending(baseUrl, apiKey);
        this.logger.warn(
          `refundApiKey: key not found for ${baseUrl}; removing dead API key`
        );
        if (apiKey.startsWith("cashu")) this.cashuSpender.cacheReceiveToken(apiKey);
        if (this._storedRefundKey(baseUrl, apiKey)) {
          this.storageAdapter.removeApiKey(baseUrl);
        }
        return {
          success: false,
          message: "Key not found, removed dead API key",
          requestId: fetchResult.requestId,
          status: fetchResult.status,
        };
      }

      if (!fetchResult.success) {
        // A bootstrap Cashu token can still be recovered directly when the
        // provider-side refund endpoint returns a structured redemption error.
        // Canonical API keys are not Cashu tokens and remain stored for a later
        // refund attempt. Only remove the exact key this response belongs to.
        if (
          apiKey.startsWith("cashu") &&
          fetchResult.parsedError &&
          isHandledRedemptionError(fetchResult.parsedError)
        ) {
          const directReceive = await this.cashuSpender.receiveToken(apiKey);
          if (directReceive.success) {
            this.clearApiKeyRefundPending(baseUrl, apiKey);
            if (this._storedRefundKey(baseUrl, apiKey)) {
              this.storageAdapter.removeApiKey(baseUrl);
            }
            const refundedAmount =
              directReceive.unit === "msat"
                ? directReceive.amount
                : directReceive.amount * 1000;
            return {
              success: true,
              refundedAmount,
              message: "Recovered bootstrap Cashu token directly",
              requestId: fetchResult.requestId,
              parsedError: fetchResult.parsedError,
            };
          }
        }

        this.logger.warn(
          `refundApiKey: fetch failed for ${baseUrl}: ${fetchResult.error || "API key refund failed"}`
        );
        // Only a refusal that happened before any payout was dispatched lifts
        // the quarantine. A timeout, a lost response, a server error or an
        // open claim may already have paid out and must keep it.
        if (this._isDefinitiveRefundRefusal(fetchResult)) {
          this.clearApiKeyRefundPending(baseUrl, apiKey);
        }
        return {
          success: false,
          message: fetchResult.error || "API key refund failed",
          requestId: fetchResult.requestId,
          status: fetchResult.status,
          parsedError: fetchResult.parsedError,
        };
      }

      if (fetchResult.paidLightningReceipt) {
        // The node paid the key's configured recipient. There are no Cashu
        // proofs to receive, including when the node replays this receipt.
        this.clearApiKeyRefundPending(baseUrl, apiKey);
        if (this._storedRefundKey(baseUrl, apiKey)) {
          this.storageAdapter.removeApiKey(baseUrl);
        }
        return {
          success: true,
          refundedAmount: fetchResult.paidLightningReceipt.amountMsat,
          requestId: fetchResult.requestId,
        };
      }

      if (!fetchResult.token) {
        this.logger.warn(`refundApiKey: no token received for ${baseUrl}`);
        return {
          success: false,
          message: "No token received from API key refund",
          requestId: fetchResult.requestId,
          status: fetchResult.status,
          parsedError: fetchResult.parsedError,
        };
      }

      const refundToken = fetchResult.token;
      this.cashuSpender.cacheReceiveToken(refundToken);
      // The provider has paid out and the token may be the only recoverable
      // value. Do not receive or delete the key until this copy is durable.
      await this.storageAdapter.flush?.();
      // The payout is now ours: the key no longer needs to be quarantined, and
      // a receive failure is handled by the cached-token recovery path.
      this.clearApiKeyRefundPending(baseUrl, apiKey);
      const receiveResult = await this.cashuSpender.receiveToken(
        refundToken,
        false
      );
      const totalAmountMsat =
        receiveResult.unit === "msat"
          ? receiveResult.amount
          : receiveResult.amount * 1000;

      if (receiveResult.success) {
        this.storageAdapter.setCachedReceiveTokens(
          this.storageAdapter
            .getCachedReceiveTokens()
            .filter((entry) => entry.token !== refundToken)
        );
      } else {
        this.logger.warn(
          `refundApiKey: receive failed for ${baseUrl}; refund token kept for recovery. message=${receiveResult.message ?? "none"}`
        );
      }
      // The refunded key is spent; a replacement stored while the request
      // was in flight is not.
      if (this._storedRefundKey(baseUrl, apiKey)) {
        this.storageAdapter.removeApiKey(baseUrl);
      }

      return {
        success: receiveResult.success,
        refundedAmount: totalAmountMsat,
        message: receiveResult.message,
        requestId: fetchResult.requestId,
        parsedError: fetchResult.parsedError,
      };
    } catch (error) {
      if (!fetchResult && isProviderPrewriteError(error)) throw error;
      this.logger.error("API key refund error", error);
      // Unknown outcome: the quarantine stays until a later claim resolves it.
      return this._handleRefundError(error, mintUrl, fetchResult?.requestId);
    }
  }

  private async _clearUnsentRefundMarker(baseUrl: string, apiKey: string): Promise<void> {
    try {
      this.clearApiKeyRefundPending(baseUrl, apiKey);
      if (this.storageAdapter.markApiKeyRefundPending) await this.storageAdapter.flush?.();
    } catch (error) {
      this.logger.error("Could not clear unsent refund quarantine", error);
    }
  }

  /**
   * Whether a failed refund response proves the node did not dispatch a payout,
   * so the key is safe to fund again.
   *
   * A refusal raised before the claim is opened (no balance, balance too small,
   * in-flight requests on the key) leaves the funds on the key. A swept refund
   * is terminal: the node has already taken the token back and nothing is
   * recoverable, so keeping the key quarantined forever would only brick the
   * provider. Everything else — a timeout, a network error, a 5xx, an open or
   * stuck claim — may have paid out and keeps the quarantine.
   */
  private _isDefinitiveRefundRefusal(fetchResult: {
    status?: number;
    parsedError?: ParsedCoreError;
  }): boolean {
    if (fetchResult.status === 410) return true;
    const code = fetchResult.parsedError?.code;
    if (fetchResult.status === 400 && !code) {
      const message = fetchResult.parsedError?.message;
      return message === "Balance too small to refund" ||
        message === "Cannot refund key. There are ongoing requests for this api key.";
    }
    return (
      code === CoreErrorCode.NO_BALANCE_TO_REFUND ||
      code === CoreErrorCode.BALANCE_TOO_SMALL_TO_REFUND ||
      code === CoreErrorCode.REFUND_ONGOING_REQUESTS
    );
  }

  /**
   * Fetch refund token from provider API using API key (or xcashu token) authentication
   */
  async fetchRefundToken(
    baseUrl: string,
    apiKeyOrToken: string,
    xCashu: boolean = false,
    /** Host-only snapshot of the client policy; never derive from request data. */
    mode?: EnclavaMode
  ): Promise<{
    success: boolean;
    token?: string;
    requestId?: string;
    error?: string;
    status?: number;
    parsedError?: ParsedCoreError;
    paidLightningReceipt?: { amountMsat?: number };
    /** True when the provider replied 401 key_not_found. */
    keyNotFound?: boolean;
    /**
     * True when the provider replied that the key holds nothing to refund,
     * either as the structured `no_balance_to_refund` code or as the bare
     * `"No balance to refund"` detail older nodes send.
     */
    noBalance?: boolean;
  }> {
    if (!baseUrl) {
      return {
        success: false,
        error: "No base URL configured",
      };
    }

    const url = `${walletEndpointBaseUrl(baseUrl)}v1/wallet/refund`;
    const policy = mode ?? this.readMode();

    let requestId: string | undefined;
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (xCashu) {
        headers["X-Cashu"] = apiKeyOrToken;
      } else {
        headers["Authorization"] = `Bearer ${apiKeyOrToken}`;
      }

      const { response, responseBody } = await withWalletDeadline(30_000, async (signal) => {
        const response = await this.fetchWallet(baseUrl, url, { method: "POST", headers, signal }, policy);
        requestId = response.headers.get("x-routstr-request-id") || undefined;
        const responseBody = await readWalletBody(response, signal).catch(error => {
          signal.throwIfAborted();
          if (response.ok) throw error;
          return undefined;
        });
        return { response, responseBody };
      });

      if (!response.ok) {
        // Parse the structured error envelope from routstr-core
        const parsedError = parseCoreError(responseBody, response.status, requestId);
        const resolvedRequestId = parsedError.requestId ?? requestId;

        this.logger.error("Upstream wallet refund error response", {
          baseUrl,
          url,
          status: response.status,
          statusText: response.statusText,
          requestId: resolvedRequestId,
          errorType: parsedError.type ?? "unknown",
          errorCode: parsedError.code ?? "unknown",
          body: responseBody ?? "<unable to read response body>",
        });

        // Prefer the parsed message, then a JSON body, and never surface a
        // raw HTML error page (e.g. Cloudflare 502).
        const structuredMessage =
          (!parsedError.raw ? parsedError.message : undefined) ||
          (parsedError.json ? responseBody : undefined) ||
          `${response.status} ${response.statusText}`;

        // If the xcashu token is already spent, there's nothing to refund.
        // Surface a clear error so callers can clean up the token.
        const errorMessage =
          parsedError.type === CoreErrorType.TOKEN_ALREADY_SPENT
            ? `Token already spent: ${structuredMessage}`
            : `API key refund failed: ${structuredMessage}`;

        return {
          success: false,
          requestId: resolvedRequestId,
          status: response.status,
          error: errorMessage,
          parsedError,
          // A 401 key_not_found on a refund is a deterministic signal that the
          // key is dead and should be purged.
          keyNotFound: isKeyNotFoundError(parsedError),
          // A 400 "No balance to refund" is the only refund refusal that
          // proves nothing is left on the key, so the caller can drop it.
          noBalance: isNoBalanceToRefundError(parsedError),
        };
      }

      const data = JSON.parse(responseBody ?? "");
      if (!xCashu && data.token == null && data.status === "paid" &&
          typeof data.refund_id === "string" && data.refund_id.trim() &&
          typeof data.recipient === "string" && data.recipient.trim()) {
        const amount = data.msats ?? data.sats;
        const msats = typeof amount === "string" && /^\d+$/.test(amount)
          ? Number(amount) * (data.msats != null ? 1 : 1000)
          : NaN;
        return {
          success: true,
          paidLightningReceipt: { amountMsat: Number.isSafeInteger(msats) ? msats : undefined },
          requestId,
        };
      }
      return {
        success: true,
        token: data.token,
        requestId,
      };
    } catch (error) {
      if (isProviderPrewriteError(error)) throw error;
      this.logger.error("fetchRefundToken fetch error", error);

      if (error instanceof Error) return { success: false, requestId, error: error.message };

      return {
        success: false,
        error: "Unknown error occurred during API key refund request",
      };
    }
  }

  /** Read durable and fallback state consistently for funding and recovery. */
  getTopUpRecoveryState(baseUrl: string, token: string): TopUpRecoveryState | undefined {
    const local = topUpStates.get(this.storageScope)?.get(walletEndpointBaseUrl(baseUrl))?.get(token);
    if (local) return local;
    const entry = this.storageAdapter.getXcashuTokensForBaseUrl?.(baseUrl)?.find(row => row.token === token);
    return entry?.topUpState ?? (entry?.topUpPending ? "pending" : undefined);
  }

  private _rememberTopUpState(baseUrl: string, token: string, state?: TopUpRecoveryState): void {
    let providers = topUpStates.get(this.storageScope);
    const key = walletEndpointBaseUrl(baseUrl);
    let tokens = providers?.get(key);
    if (state) {
      if (!providers) topUpStates.set(this.storageScope, providers = new Map());
      if (!tokens) providers.set(key, tokens = new Map());
      tokens.set(token, state);
    } else {
      tokens?.delete(token);
      if (!tokens?.size) providers?.delete(key);
    }
  }

  private _setTopUpState(baseUrl: string, token: string, state: TopUpRecoveryState): void {
    this._rememberTopUpState(baseUrl, token, state);
    if (this.storageAdapter.setXcashuTopUpState) {
      this.storageAdapter.setXcashuTopUpState(baseUrl, token, state);
    } else {
      // A boolean-only adapter can preserve uncertainty across restart, but
      // cannot distinguish settled cleanup or unsent recovery after restart.
      this.storageAdapter.setXcashuTopUpPending?.(baseUrl, token, true);
    }
  }

  private _forgetDurableTopUpState(baseUrl: string, token: string, state: TopUpRecoveryState): void {
    if (this.storageAdapter.setXcashuTopUpState &&
        this.storageAdapter.getXcashuTokensForBaseUrl(baseUrl).some(row => row.token === token && row.topUpState === state)) {
      this._rememberTopUpState(baseUrl, token);
    }
  }

  private async _clearSettledTopUp(baseUrl: string, token: string, requestId?: string, wasDispatched = true): Promise<void> {
    try {
      this._setTopUpState(baseUrl, token, "settled_cleanup_pending");
      // Write the known outcome before deleting it. A restart after a failed
      // deletion must retry cleanup, not redeem the same proofs again.
      await this.storageAdapter.flush?.();
      this.storageAdapter.removeXcashuToken(baseUrl, token);
      await this.storageAdapter.flush?.();
      this._rememberTopUpState(baseUrl, token);
    } catch (error) {
      // Keep the in-process barrier even if restoring or persisting the ledger
      // fails too. The next sweep must retry cleanup without another receive.
      try {
        this.storageAdapter.addXcashuToken(baseUrl, token);
        this._setTopUpState(baseUrl, token, "settled_cleanup_pending");
        await this.storageAdapter.flush?.();
        this._forgetDurableTopUpState(baseUrl, token, "settled_cleanup_pending");
      } catch (restoreError) {
        this.logger.error("Could not restore settled top-up ledger entry", restoreError);
      }
      this.logger.error("Could not durably clear settled top-up", error);
      if (wasDispatched) throw new ProviderTopUpUnresolvedError(baseUrl, requestId);
    }
  }

  /** Operator-only: call after independently confirming this exact deposit settled. */
  reconcileSettledTopUp(baseUrl: string, token: string): Promise<void> {
    return this._settleTopUp(baseUrl, async () => {
      if (this.getTopUpRecoveryState(baseUrl, token)) {
        await this._clearSettledTopUp(baseUrl, token);
      }
    });
  }

  /**
   * Recover a top-up, or finish its ledger cleanup, without racing dispatch.
   *
   * Recovery ends the guard when the row's fate is known:
   * - `settled_cleanup_pending` only needs the local row deleted; the deposit is
   *   already known to have settled, so this makes no network calls.
   * - A successful reclaim returns the value to the wallet.
   * - A failed reclaim is not proof of anything, but the mint can still tell us
   *   whether every proof in the token is SPENT. All-spent means the value left
   *   the wallet permanently and can never be reclaimed, so keeping the guard
   *   protects nothing; clear it and let accounting catch up later. All-spent is
   *   **not** the same as credited: never mark the key funded or verified here.
   * - Anything short of all-spent (none, mixed, PENDING, an unreachable mint, an
   *   undecodable token, or an adapter without the proof-state hook) leaves the
   *   guard in place and is retried by the next sweep.
   */
  recoverPendingTopUp(baseUrl: string, token: string): Promise<TopUpRecoveryResult> {
    return this._settleTopUp(baseUrl, async () => {
      const state = this.getTopUpRecoveryState(baseUrl, token);
      if (!state) return { success: false, message: "Top-up recovery is no longer pending" };
      if (state === "settled_cleanup_pending") {
        await this._clearSettledTopUp(baseUrl, token);
        return { success: true, cleared: "cleanup_only" };
      }
      const received = await this.cashuSpender.receiveToken(token, false);
      if (received.success) {
        await this._clearSettledTopUp(baseUrl, token);
        return { success: true, cleared: "reclaimed" };
      }
      const proofState = await this._checkTokenProofState(token);
      if (proofState === "all_spent") {
        await this._clearSettledTopUp(baseUrl, token);
        return { success: true, cleared: "proof_state_spent", proofState };
      }
      return { success: false, message: received.message, proofState };
    });
  }

  /**
   * Mint-reported state of every proof in a stored top-up token.
   *
   * Trust boundary: only an explicit SPENT for *every* proof may clear a
   * recovery row, and only the mint's own NUT-07 answer counts. A swap failure
   * string is never evidence, and a missing secret is not evidence of anything.
   *
   * Expected proofs come from the token envelope itself (`getTokenMetadata`
   * needs no keysets), never from the adapter's answer, so a short or partial
   * answer cannot clear a row. Decoding the token to query it stays with the
   * adapter: a valid token may carry a short v2 keyset id that only the wallet's
   * keyset list can resolve, and treating that as "unknown" would leave a spent
   * deposit guarded forever.
   */
  private async _checkTokenProofState(token: string): Promise<TopUpProofState> {
    const check = this.walletAdapter.checkTokenProofsSpent;
    if (typeof check !== "function") return "unknown";
    let expected: Set<string>;
    let mintUrl: string;
    try {
      const metadata = getTokenMetadata(token);
      mintUrl = metadata.mint;
      expected = new Set(metadata.incompleteProofs.map((proof) => proof.secret));
    } catch (error) {
      this.logger.warn("recoverPendingTopUp: cannot read the stored token for a proof-state check", error);
      return "unknown";
    }
    if (!mintUrl || expected.size === 0) return "unknown";
    let spent: ReadonlySet<string>;
    try {
      spent = await check.call(this.walletAdapter, mintUrl, token);
    } catch (error) {
      this.logger.warn("recoverPendingTopUp: mint proof-state check failed", error);
      return "unknown";
    }
    const confirmed = [...expected].filter((secret) => spent.has(secret)).length;
    if (confirmed === expected.size) return "all_spent";
    return confirmed === 0 ? "none_spent" : "mixed";
  }

  /** Abort funding while the ledger still owns a possibly submitted or unflushed top-up. */
  assertNoUnresolvedTopUp(baseUrl: string): void {
    const ledger = this.storageAdapter.getXcashuTokensForBaseUrl?.(baseUrl) ?? [];
    const local = topUpStates.get(this.storageScope)?.get(walletEndpointBaseUrl(baseUrl));
    const blocksFunding = (state?: TopUpRecoveryState) => state === "pending" || state === "settled_cleanup_pending";
    if ([...(local?.values() ?? [])].some(blocksFunding) ||
        ledger.some(entry => blocksFunding(this.getTopUpRecoveryState(baseUrl, entry.token)))) {
      throw new ProviderTopUpUnresolvedError(baseUrl, undefined, undefined, "guard");
    }
  }

  private _settleTopUp<T>(baseUrl: string, run: () => Promise<T>): Promise<T> {
    const key = walletEndpointBaseUrl(baseUrl);
    const queue = <S extends object>(
      registry: WeakMap<S, Map<string, Promise<unknown>>>, scope: S, settle: () => Promise<T>
    ): Promise<T> => {
      let queues = registry.get(scope);
      if (!queues) registry.set(scope, queues = new Map());
      const operation = (queues.get(key) ?? Promise.resolve()).then(settle);
      const tail = operation.catch(() => {});
      queues.set(key, tail);
      void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
      return operation;
    };
    // Retain wallet-wide batching/ordering and also coordinate wrappers over
    // the same credential store when their wallet adapters differ.
    return queue(topUpSettlementsByWallet, this.walletAdapter,
      () => queue(topUpSettlementsByStore, this.storageScope, run));
  }

  /**
   * Run `task` behind the provider's settlement barrier, so it is ordered with
   * automatic top-ups for the same wallet and provider. Do not call this from
   * inside another barrier for the same provider: it would wait on itself.
   */
  settleProviderFunding<T>(baseUrl: string, task: (
    continuePlan: (options: PlannedTopUpOptions) => Promise<TopUpResult>,
  ) => Promise<T>): Promise<T> {
    return this._settleTopUp(baseUrl, async () => {
      // Creation can continue its own plan once without re-entering the queue.
      let active = true;
      let continuation: Promise<TopUpResult> | undefined;
      try {
        return await task(options => {
          if (!active || continuation || options.baseUrl !== baseUrl) throw new Error("Invalid funding scope");
          continuation = this._plannedTopUpLocked(options);
          return continuation;
        });
      } finally {
        active = false;
        // Do not release the barrier if a caller forgot to await the continuation.
        await continuation?.catch(() => {});
      }
    });
  }

  /** Ensure available balance for automatic inference funding. Manual topUp stays additive. */
  async ensureBalance(options: EnsureBalanceOptions): Promise<TopUpResult> {
    // Snapshot once: queued and retried work keeps the policy it started with.
    const mode = options.mode ?? this.readMode();
    throwIfFundingAborted(options.signal);
    // Hard stop: funding a key with an unresolved refund claim strands the
    // payout the node may already have issued for it.
    const refundPending = this._refundPendingTopUp(options.baseUrl, options.token);
    if (refundPending) return refundPending;
    if (!validFeeCap(options.lightningMaxFeeSats) || ![options.requiredSats, options.targetSats, options.minimumDeposit,
      options.minimumFraction, options.shortfallMultiplier ?? 1].every(Number.isFinite) ||
      options.requiredSats <= 0 || options.targetSats < options.requiredSats ||
      options.minimumDeposit < 0 || options.minimumFraction < 0 ||
      (options.shortfallMultiplier ?? 1) <= 0 ||
      (options.sizingPolicy !== undefined && (
        ![options.sizingPolicy.margin, options.sizingPolicy.maxMultiplier,
          options.sizingPolicy.balanceFraction, options.sizingPolicy.minimumFraction,
          options.sizingPolicy.minimumDeposit].every(Number.isFinite) ||
        options.sizingPolicy.margin <= 0 ||
        options.sizingPolicy.maxMultiplier < options.sizingPolicy.margin ||
        options.sizingPolicy.balanceFraction < 0 ||
        options.sizingPolicy.minimumFraction < 0 ||
        options.sizingPolicy.minimumDeposit < 0
      ))) {
      return { success: false, message: "Invalid balance requirement" };
    }
    return this._settleTopUp(options.baseUrl, async () => {
      // Hold the settlement barrier across reading, sizing and posting. Mint
      // operations have their own queue; do not re-enter the top-up barrier.
      await waitForWalletSends(this.walletAdapter);
      throwIfFundingAborted(options.signal);
      const balance = await this.getTokenBalance(options.token, options.baseUrl, mode);
      throwIfFundingAborted(options.signal);
      const available = getAvailableBalanceInSats(balance.amount, balance.unit);
      if (balance.balanceUnknown || balance.isInvalidApiKey || !Number.isFinite(available)) {
        return { success: false, message: "Cannot ensure unknown API-key balance" };
      }
      if (available >= options.targetSats) {
        return { success: true, toppedUpAmount: 0, message: "Fresh balance sufficient" };
      }
      const guard = this._canRunProviderWalletOperation(options.baseUrl, "topup");
      if (!guard.allowed) return { success: false, message: guard.reason };

      this.assertNoUnresolvedTopUp(options.baseUrl);
      const recovered = await this._reconcilePendingLightningTopUp(
        options.baseUrl, options.token, options.requiredSats, mode, options.signal,
      );
      if (recovered) return recovered;
      const exclusions = options.mintExclusions ?? mintExclusions();
      const shortfall = Math.max(0, Math.ceil(options.requiredSats - available));
      const sizing: LightningSizingRequest | undefined = options.sizingPolicy && {
        requiredSats: options.requiredSats, providerKeyAvailableSats: available, policy: options.sizingPolicy,
      };
      const legacyAmount = Math.max(
        (options.targetSats - available) * (options.shortfallMultiplier ?? 1),
        options.minimumFraction * options.requiredSats, options.minimumDeposit,
      );
      const prepare = () => this.planProviderFunding({
        baseUrl: options.baseUrl, mintUrl: options.mintUrl, signal: options.signal,
        requiredSats: shortfall, preferredSats: legacyAmount, sizing, ...exclusions,
        lightningFeeReserveSats: options.lightningMaxFeeSats,
      });
      const refundTimedOut = new Set<string>();
      let snapshot = await prepare();
      if (sizing && shortfall > 0 && !snapshot.plan.feasible) {
        await this.raiseCashuLiquidity(options.baseUrl, options.mintUrl,
          Math.max(shortfall, sizing.policy.minimumDeposit), options.signal, mode, exclusions.excludeMints,
          refundTimedOut, options.lightningMaxFeeSats, exclusions.cashuExcludeMints);
        snapshot = await prepare();
      }
      const { plan, computed, spendable } = snapshot;
      if (sizing) sizing.walletSpendableSats = spendable;
      if (computed?.depositSats === 0) {
        return { success: true, toppedUpAmount: 0, message: "Fresh balance sufficient" };
      }
      const amount = plan.feasible && (sizing || shortfall > 0) ? plan.totalSats : computed?.cashuAttemptSats ?? legacyAmount;
      const operationId = this._beginProviderWalletOperation(options.baseUrl, "topup");
      let skipped = false;
      try {
        if (plan.feasible && plan.legs.length > 1) {
          return await this._executePlannedLegs({
            baseUrl: options.baseUrl, token: options.token, mode, signal: options.signal,
            legs: plan.legs, requiredSats: shortfall, startAvailableSats: available, ...exclusions,
          });
        }
        return await this._topUpImpl({
          baseUrl: options.baseUrl, mintUrl: options.mintUrl, token: options.token, amount,
          signal: options.signal, mode, sizing, refundTimedOut, mintExclusions: exclusions,
          lightningMaxFeeSats: options.lightningMaxFeeSats,
        });
      } catch (error) {
        skipped = isProviderPrewriteError(error);
        throw error;
      } finally {
        this._endProviderWalletOperation(options.baseUrl, "topup", operationId, skipped);
      }
    });
  }

  /**
   * Top up API key balance with a cashu token
   */
  async topUp(options: TopUpOptions): Promise<TopUpResult> {
    // Snapshot once: the queued batch, its deposit and its refund fanout all
    // keep the policy this call started with.
    const mode = options.mode ?? this.readMode();
    throwIfFundingAborted(options.signal);
    const { mintUrl, baseUrl, amount, token: providedToken } = options;

    if (!validFeeCap(options.lightningMaxFeeSats)) return { success: false, message: "Invalid fee cap" };
    // Resolve before batching, and pin this destination even if storage changes
    // while the top-up waits behind a wallet send.
    const apiKey = providedToken || this.storageAdapter.getApiKey(baseUrl)?.key;
    if (apiKey) {
      const pending = this._refundPendingTopUp(baseUrl, apiKey);
      if (pending) return pending;
    }

    const guard = this._canRunProviderWalletOperation(baseUrl, "topup");
    if (!guard.allowed) {
      this.logger.log(`Skipping topup for ${baseUrl} - ${guard.reason}`);
      return { success: false, message: guard.reason };
    }

    if (!Number.isFinite(amount) || amount <= 0) {
      return { success: false, message: "Invalid top up amount" };
    }

    if (!apiKey) {
      return { success: false, message: "No API key available for top up" };
    }

    const operationId = this._beginProviderWalletOperation(baseUrl, "topup");

    let skipped = false;
    try {
      return await this._queueTopUp({ ...options, token: apiKey, mode });
    } catch (error) {
      skipped = isProviderPrewriteError(error);
      throw error;
    } finally {
      this._endProviderWalletOperation(baseUrl, "topup", operationId, skipped);
    }
  }

  private async _queueTopUp(options: ResolvedTopUpOptions): Promise<TopUpResult> {
    let transports = queuedTopUps.get(this.walletAdapter);
    if (!transports) {
      transports = new WeakMap();
      queuedTopUps.set(this.walletAdapter, transports);
    }
    let walletTopUps = transports.get(this.providerFetch);
    if (!walletTopUps) {
      walletTopUps = new Map();
      transports.set(this.providerFetch, walletTopUps);
    }
    // Preserve the policy of the live contributions, including when one aborts.
    // The mode is part of the key: work queued under one policy never joins or
    // resolves through a batch created under another.
    const key = JSON.stringify([
      options.baseUrl, options.token, options.mode, options.pinnedMintUrl,
      options.lightningFallback ?? "auto", options.lightningMaxFeeSats,
    ]);
    let batch = walletTopUps.get(key);
    if (batch?.callers.controller.signal.aborted) batch = undefined;
    if (batch) {
      batch.contributions.push(options);
      batch.callers.add(options.signal);
    } else {
      const callers = new FundingCallers();
      callers.add(options.signal);
      const started: QueuedTopUp = {
        contributions: [options],
        callers,
        amount: 0,
        result: this._settleTopUp(options.baseUrl, async () => {
          // Keep the batch open while earlier wallet sends are running.
          await waitForWalletSends(this.walletAdapter);
          if (walletTopUps.get(key) === started) walletTopUps.delete(key);
          return this._runQueuedTopUp(started, options);
        }).finally(() => callers.dispose()),
      };
      batch = started;
      walletTopUps.set(key, batch);
    }

    const result = await batch.result;
    if (!batch.fundedContributions?.includes(options)) throwIfFundingAborted(options.signal);
    // A wallet too short for the merged deposit may still cover this one.
    if (
      !result.success &&
      batch.amount > options.amount &&
      (result.insufficientBalance === true || result.message?.includes("Insufficient balance"))
    ) {
      return this._settleTopUp(options.baseUrl, () => this._topUpImpl(options));
    }
    return result;
  }

  private async _runQueuedTopUp(
    batch: QueuedTopUp, options: ResolvedTopUpOptions
  ): Promise<TopUpResult> {
    // A contribution can disappear during balance/recovery waits, not just
    // while queued. Invalidate that pre-send attempt and recompute for survivors.
    // Once sendToken starts financial work it must settle, ignoring cancellation.
    for (;;) {
      throwIfFundingAborted(batch.callers.controller.signal);
      const live = batch.contributions.filter((entry) => !entry.signal?.aborted);
      const controller = new AbortController();
      const invalidate = () => controller.abort();
      for (const entry of live) entry.signal?.addEventListener("abort", invalidate, { once: true });
      batch.fundedContributions = live;
      batch.amount = live.reduce((sum, entry) => sum + entry.amount, 0);
      try {
        return await this._topUpImpl({ ...options, amount: batch.amount, signal: controller.signal });
      } catch (error) {
        if (!controller.signal.aborted || (error as Error)?.name !== "AbortError") throw error;
      } finally {
        for (const entry of live) entry.signal?.removeEventListener("abort", invalidate);
      }
    }
  }

  /**
   * Bootstrap and top-up deposits share the provider's mint cooldown. A mint
   * the provider reports unreachable uses the same cooldown: both mean Cashu
   * from that mint cannot be credited right now, while a melt remains possible.
   */
  recordMintRateLimit(baseUrl: string, mint: string, until = Date.now() + RATE_LIMITED_MINT_SKIP_MS): void {
    const now = Date.now();
    const skip = rateLimitedMints.get(this.walletAdapter) ?? new Map<string, number>();
    // Prune expired entries on every write and read: a long-lived wallet would
    // otherwise keep every provider/mint pair that ever hit a cooldown and
    // rescan the history on each deposit.
    for (const [existing, expires] of skip) {
      if (expires <= now) skip.delete(existing);
    }
    const key = `${walletEndpointBaseUrl(baseUrl)}|${mint}`;
    const previous = skip.get(key);
    // Delete then set so iteration order tracks recency for the cap below.
    skip.delete(key);
    skip.set(key, Math.max(previous ?? 0, until));
    while (skip.size > MAX_RATE_LIMITED_MINT_ENTRIES) {
      const oldest = skip.keys().next().value;
      if (oldest === undefined) break;
      skip.delete(oldest);
    }
    rateLimitedMints.set(this.walletAdapter, skip);
  }

  getRateLimitedMints(baseUrl: string): string[] {
    const now = Date.now();
    const provider = walletEndpointBaseUrl(baseUrl);
    const skip = rateLimitedMints.get(this.walletAdapter);
    if (!skip) return [];
    const active: string[] = [];
    for (const [key, until] of skip) {
      if (until <= now) {
        skip.delete(key);
        continue;
      }
      if (key.startsWith(`${provider}|`)) active.push(key.slice(provider.length + 1));
    }
    return active;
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

  private _lightningFetcher(baseUrl: string, mode: EnclavaMode): ProviderFetch {
    return guardedProviderFetch(baseUrl, this.providerFetch(baseUrl, mode));
  }

  private _lightningPendingFailure(
    failure: TopUpResult | undefined,
    message: string,
  ): TopUpResult {
    return {
      ...(failure ?? {}),
      success: false,
      lightningPending: true,
      message,
    };
  }

  /**
   * Confirm or block an already-dispatched Lightning top-up before Cashu
   * starts another deposit for the same key. A terminal unpaid invoice is
   * removed by LightningFunding and returns `undefined` so normal funding
   * continues; a still-open or paid-but-unaccepted invoice blocks.
   */
  private _lightningFundingOptions(
    baseUrl: string,
    purpose: "topup",
    amountSats: number,
    mode: EnclavaMode,
    signal: AbortSignal | undefined,
    sizing: LightningSizingRequest | undefined,
  ) {
    return {
      baseUrl,
      purpose,
      recoveryOnly: true,
      ...(sizing !== undefined ? { sizing } : { amountSats }),
      signal,
      fetcher: this._lightningFetcher(baseUrl, mode),
    } as const;
  }

  private async _reconcilePendingLightningTopUp(
    baseUrl: string,
    apiKey: string,
    amountSats: number,
    mode: EnclavaMode,
    signal?: AbortSignal,
    sizing?: LightningSizingRequest,
  ): Promise<TopUpResult | undefined> {
    if (this.storageAdapter.getApiKey(baseUrl)?.key !== apiKey) return undefined;
    const coordinator = this.getLightningFunding();
    if (!coordinator.hasOpenPendingInvoice(baseUrl, "topup")) return undefined;
    try {
      const result = await coordinator.fund(
        this._lightningFundingOptions(baseUrl, "topup", amountSats, mode, signal, sizing),
      );
      if (result.state === "funded") {
        this.logger.log(
          `LightningFunding: settled an open top-up invoice for ${baseUrl} (amount=${result.invoice.amount_sats} sats)`
        );
        return { success: true, toppedUpAmount: result.invoice.amount_sats };
      }
      if (coordinator.hasOpenPendingInvoice(baseUrl, "topup")) {
        return this._lightningPendingFailure(
          undefined,
          "A previous Lightning top-up invoice is still open; not starting a second deposit",
        );
      }
    } catch (error) {
      if (coordinator.hasOpenPendingInvoice(baseUrl, "topup")) {
        return this._lightningPendingFailure(
          undefined,
          "A previous Lightning top-up invoice could not be confirmed; not starting a second deposit",
        );
      }
      if (isProviderPrewriteError(error)) throw error;
      this.logger.warn(
        `LightningFunding: open top-up reconciliation failed for ${baseUrl}: ${error instanceof Error ? error.message : "unknown error"}`
      );
    }
    return undefined;
  }

  /**
   * Lightning fallback for a Cashu top-up that could not be assembled.
   * Returns a replacement TopUpResult when Lightning funded the key, left a
   * pending invoice, or genuinely attempted and failed without an open invoice
   * (marked `lightningFailed`). Returns `undefined` when Lightning was never
   * attempted (no payer, aborted, invalid request, no funded mint, key
   * preconditions) so the caller returns the original Cashu failure unchanged.
   */
  private async _tryLightningTopUp(
    baseUrl: string,
    apiKey: string,
    amountSats: number,
    mode: EnclavaMode,
    fundingUnavailable: FundingUnavailableReason | undefined,
    failure: TopUpResult,
    signal?: AbortSignal,
    options: { mintUrl?: string; maxFee?: number; sizing?: LightningSizingRequest; excludeMints?: string[] } = {},
  ): Promise<TopUpResult | undefined> {
    if (!fundingUnavailable || !this.walletAdapter.sendBolt11) return undefined;
    // A provider can already have credited the bootstrap bearer without the
    // client having promoted it yet. Only its confirmed canonical key can melt.
    if (apiKey.startsWith("cashu")) {
      const promoted = await this.canonicalKeyForLightning(baseUrl, apiKey, mode, signal);
      if (!promoted) return undefined;
      apiKey = promoted.key;
      if (options.sizing && promoted.availableSats !== undefined) {
        const available = promoted.availableSats;
        if (available >= options.sizing.requiredSats && options.sizing.providerKeyAvailableSats < options.sizing.requiredSats) {
          return { success: true, toppedUpAmount: 0 };
        }
        options = { ...options, sizing: { ...options.sizing, providerKeyAvailableSats: available } };
      }
    }
    return this._lightningTopUp(baseUrl, apiKey, amountSats, mode, failure, signal, options);
  }

  /**
   * Melt one invoice from a pinned mint. `undefined` means Lightning was not
   * attempted for this deposit; a `pending` result is terminal for this funding
   * operation; a failed attempt with no open invoice returns the original Cashu
   * failure marked `lightningFailed` so the caller can fail over safely.
   */
  private async _lightningTopUp(
    baseUrl: string,
    apiKey: string,
    amountSats: number,
    mode: EnclavaMode,
    failure: TopUpResult,
    signal?: AbortSignal,
    options: { mintUrl?: string; maxFee?: number; sizing?: LightningSizingRequest; excludeMints?: string[] } = {},
  ): Promise<TopUpResult | undefined> {
    if (!this.walletAdapter.sendBolt11) return undefined;
    // The coordinator funds the stored key; never fund another key than the
    // one this top-up was explicitly asked to credit.
    if (this.storageAdapter.getApiKey(baseUrl)?.key !== apiKey) return undefined;
    const refundPending = this._refundPendingTopUp(baseUrl, apiKey);
    if (refundPending) return refundPending;
    const coordinator = this.getLightningFunding();
    try {
      const result = await coordinator.fund({
        baseUrl,
        purpose: "topup",
        ...(options.sizing ? { sizing: options.sizing } : { amountSats }),
        maxFee: options.maxFee,
        mintUrl: options.mintUrl,
        excludeMints: options.excludeMints,
        signal,
        fetcher: this._lightningFetcher(baseUrl, mode),
      });
      if (result.state === "funded") {
        this.logger.log(
          `LightningFunding: topped up ${baseUrl} over Lightning (amount=${result.invoice.amount_sats} sats)`
        );
        return { success: true, toppedUpAmount: result.invoice.amount_sats };
      }
      if (result.state === "pending" || coordinator.hasOpenPendingInvoice(baseUrl, "topup")) {
        return this._lightningPendingFailure(
          failure,
          "A Lightning invoice is open for this provider's top-up, but payment is not confirmed yet",
        );
      }
      // `unavailable` (no payer, no active/funded mint, key preconditions) and
      // `notAttempted` failures (caller abort, invalid parameters,
      // recovery-only probe) never created an invoice or dispatched a melt, so
      // Lightning was not attempted: keep the original Cashu failure unchanged.
      if (result.state === "unavailable" || (result.state === "failed" && result.notAttempted)) {
        return undefined;
      }
      // A definitive failed attempt with no open invoice leaves no payment in
      // flight: keep the original Cashu shortfall but record that Lightning
      // could not fund this node either, so callers may fail over.
      return { ...failure, success: false, lightningFailed: true };
    } catch (error) {
      if (coordinator.hasOpenPendingInvoice(baseUrl, "topup")) {
        return this._lightningPendingFailure(
          failure,
          "A Lightning top-up invoice is open but could not be confirmed; payment is not settled",
        );
      }
      if (isProviderPrewriteError(error)) throw error;
      this.logger.warn(
        `LightningFunding: top-up over Lightning failed for ${baseUrl}: ${error instanceof Error ? error.message : "unknown error"}`
      );
      return { ...failure, success: false, lightningFailed: true };
    }
  }

  /**
   * Snapshot the wallet and decide which deposits fund this provider key.
   *
   * The snapshot is a moment in time; callers still confirm the real credit
   * after each leg. Planning performs no deposit and no refund.
   */
  async planProviderFunding(options: PlanProviderFundingOptions) {
    throwIfFundingAborted(options.signal);
    const balances = await runWalletSend(this.walletAdapter, () => this.walletAdapter.getBalances());
    throwIfFundingAborted(options.signal);
    const units = this.walletAdapter.getMintUnits();
    const accepted = this._providerAcceptedMints(options.baseUrl);
    const excluded = new Set(options.excludeMints ?? []);
    const cashuExcluded = new Set([
      ...this.getRateLimitedMints(options.baseUrl),
      ...(options.cashuExcludeMints ?? []),
    ]);
    const lightningAvailable = Boolean(this.walletAdapter.sendBolt11);
    const sources: FundingSource[] = Object.keys(balances).map((mintUrl) => ({
      mintUrl,
      balanceSats: getBalanceInSats(balances[mintUrl] ?? 0, units[mintUrl]),
      excluded: excluded.has(mintUrl),
      cashuAccepted: !accepted.supported || accepted.mints.includes(mintUrl),
      cashuRateLimited: cashuExcluded.has(mintUrl),
      lightningAvailable,
    }));
    const spendable = combinedSpendableSats(sources, options.lightningFeeReserveSats);
    const computed = options.sizing && computeTopupSizing({ ...options.sizing, walletSpendableSats: spendable });
    const needed = computed?.neededDepositSats ?? options.requiredSats;
    const minimum = options.sizing?.policy.minimumDeposit ?? 1;
    const plan = planFunding({
      requiredSats: Math.max(needed, minimum),
      preferredSats: computed?.desiredDepositSats ?? options.preferredSats,
      preferredMintUrl: options.mintUrl,
      lightningFeeReserveSats: options.lightningFeeReserveSats,
      minimumLegSats: options.minimumLegSats,
      maxLegs: needed > 0 ? options.maxLegs : 1,
      sources,
    });
    return { plan, spendable, computed };
  }

  /** Mints a provider advertised, and whether the list is actually known. */
  private _providerAcceptedMints(baseUrl: string): { supported: boolean; mints: string[] } {
    const key = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
    const mints = this.discoveryAdapter?.getCachedMints?.()?.[key] ?? [];
    return { supported: mints.length > 0, mints: [...mints] };
  }

  /**
   * Execute an already-planned set of deposits against one provider key.
   *
   * Every leg is pinned, legs run in order, and the actual credit is confirmed
   * after each one so a stale snapshot cannot be spent twice. The first leg
   * that fails stops the run: the sats already credited stay credited and are
   * reported, instead of being retried blindly or refunded away.
   *
   * Direct callers queue behind creation and other deposits. Only the creation
   * continuation may reuse a balance read inside the current settlement.
   */
  async plannedTopUp(options: PlannedTopUpOptions): Promise<TopUpResult> {
    const queued = {
      ...options, mode: options.mode ?? this.readMode(), startAvailableSats: undefined,
      excludeMints: [...(options.excludeMints ?? [])], cashuExcludeMints: [...(options.cashuExcludeMints ?? [])],
    };
    return this._settleTopUp(options.baseUrl, () => this._plannedTopUpLocked(queued));
  }

  private async _plannedTopUpLocked(options: PlannedTopUpOptions): Promise<TopUpResult> {
    const mode = options.mode ?? this.readMode();
    throwIfFundingAborted(options.signal);
    const refundPending = this._refundPendingTopUp(options.baseUrl, options.token);
    if (refundPending) return refundPending;
    const legs = options.legs ?? [];
    if (
      legs.length === 0 ||
      !legs.every((leg) => typeof leg.mintUrl === "string" && leg.mintUrl.trim().length > 0 &&
        Number.isSafeInteger(leg.amountSats) && leg.amountSats > 0 && validFeeCap(leg.maxFeeSats) &&
        (leg.rail === "cashu" || leg.rail === "lightning")) ||
      !Number.isFinite(options.requiredSats) || options.requiredSats <= 0
    ) {
      return { success: false, message: "Invalid planned top-up" };
    }
    // Plan against one credential: a refund/removal could have replaced it.
    if (this.storageAdapter.getApiKey(options.baseUrl)?.key !== options.token) {
      return {
        success: false,
        message: "Stored provider key changed before the planned top-up",
      };
    }
    const guard = this._canRunProviderWalletOperation(options.baseUrl, "topup");
    if (!guard.allowed) return { success: false, message: guard.reason };
    const operationId = this._beginProviderWalletOperation(options.baseUrl, "topup");
    let skipped = false;
    try {
      return await this._executePlannedLegs({ ...options, mode });
    } catch (error) {
      skipped = isProviderPrewriteError(error);
      throw error;
    } finally {
      this._endProviderWalletOperation(options.baseUrl, "topup", operationId, skipped);
    }
  }

  private async _executePlannedLegs(
    options: PlannedTopUpOptions & { mode: EnclavaMode },
  ): Promise<TopUpResult> {
    const { baseUrl } = options;
    const required = Math.ceil(options.requiredSats);
    let key = options.token;
    let credited = 0;
    const planned = options.legs.reduce((sum, leg) => sum + Math.ceil(leg.amountSats), 0);
    let dispatched = 0;
    this.assertNoUnresolvedTopUp(baseUrl);
    const recovered = await this._reconcilePendingLightningTopUp(baseUrl, key, required, options.mode, options.signal);
    if (recovered) return recovered;
    let startAvailable = options.startAvailableSats;
    if (startAvailable === undefined) {
      const read = await this.getTokenBalance(key, baseUrl, options.mode);
      throwIfFundingAborted(options.signal);
      if (!read.balanceUnknown && !read.isInvalidApiKey) startAvailable = getAvailableBalanceInSats(read.amount, read.unit);
    }
    if (startAvailable === undefined || !Number.isFinite(startAvailable)) {
      return { success: false, message: "Cannot confirm starting provider balance" };
    }

    const partial = (failure: TopUpResult, message?: string): TopUpResult => ({
      ...failure,
      success: false,
      message: message ?? failure.message,
      ...(credited > 0 ? { creditedSats: credited, partial: true as const } : {}),
    });

    let availableGain = 0;
    try {
      for (const leg of options.legs) {
        if (options.signal?.aborted) {
          // Nothing is in flight between legs. Stop spending, but never throw
          // away sats a previous leg already credited.
          if (credited === 0) throwIfFundingAborted(options.signal);
          return {
            success: false,
            message: `Multi-mint funding cancelled after crediting ${credited} of ${required} sats`,
            creditedSats: credited,
            partial: true,
          };
        }
        if (this.storageAdapter.getApiKey(baseUrl)?.key !== key || this.isApiKeyRefundPending(baseUrl, key)) {
          return partial({ success: false, message: "Provider key changed or is being refunded" });
        }
        const remaining = planned - Math.max(dispatched, credited);
        if (remaining <= 0) break;
        const amount = Math.min(Math.ceil(leg.amountSats), remaining);
        if (amount < 1) continue;

        if (leg.rail === "cashu") {
          const result = await this._topUpImpl({
            baseUrl,
            mintUrl: leg.mintUrl,
            token: key,
            amount,
            pinnedMintUrl: leg.mintUrl,
            lightningFallback: "never",
            signal: options.signal,
            mode: options.mode,
            mintExclusions: mintExclusions(options),
          });
          if (!result.success) return partial(result);
          dispatched += amount;
        } else {
          if (!key.startsWith("sk-")) {
            // A melt can only credit the canonical key. Refuse rather than pay
            // an invoice the bootstrap credential cannot claim.
            const promoted = await this.canonicalKeyForLightning(
              baseUrl, key, options.mode, options.signal,
            );
            if (!promoted) {
              return partial({
                success: false,
                message: "Cannot confirm a canonical API key for a Lightning top-up",
              });
            }
            key = promoted.key;
          }
          const failure: TopUpResult = {
            success: false,
            message: "Lightning top-up did not settle",
          };
          const result = await this._lightningTopUp(
            baseUrl, key, amount, options.mode, failure, options.signal,
            { mintUrl: leg.mintUrl, maxFee: leg.maxFeeSats, excludeMints: options.excludeMints },
          );
          if (!result) return partial(failure, "Lightning top-up could not be dispatched");
          if (!result.success) return partial(result);
          dispatched += amount;
        }

        // A sent token is not evidence of provider credit. Do not retry an
        // ambiguous payment or compensate a reservation with unplanned spending.
        const fresh = await this.getTokenBalance(key, baseUrl, options.mode);
        const delta = getAvailableBalanceInSats(fresh.amount, fresh.unit) - startAvailable;
        if (fresh.balanceUnknown || fresh.isInvalidApiKey || !Number.isFinite(delta)) {
          return partial({ success: false, message: "Cannot confirm provider credit after deposit" });
        }
        persistApiKeyBalance(this.storageAdapter, baseUrl, key, fresh);
        credited = Math.max(0, Math.min(dispatched, delta));
        // Reservation releases can cover the request without being our credit.
        availableGain = delta;
        if (delta >= required) break;
      }
    } catch (error) {
      if ((error as Error)?.name !== "AbortError" || credited === 0 || isProviderPrewriteError(error)) throw error;
      return partial({ success: false, message: `Funding cancelled after crediting ${credited} sats` });
    }

    if (availableGain < required) {
      return partial({
        success: false,
        message: `Multi-mint funding credited ${credited} of ${required} sats`,
      });
    }
    return { success: true, toppedUpAmount: credited, creditedSats: credited };
  }

  /**
   * Resolve the canonical `sk-` credential a Lightning top-up must credit and
   * swap a bootstrap Cashu token for it in one storage write.
   *
   * Returns `undefined` when the stored key changed underneath us or the
   * provider did not confirm a canonical key; the caller must not melt then.
   */
  async canonicalKeyForLightning(
    baseUrl: string,
    apiKey: string,
    mode?: EnclavaMode,
    signal?: AbortSignal,
  ): Promise<{ key: string; availableSats?: number } | undefined> {
    if (apiKey.startsWith("sk-")) return { key: apiKey };
    if (this.storageAdapter.getApiKey(baseUrl)?.key !== apiKey) return undefined;
    throwIfFundingAborted(signal);
    const read = await this.getTokenBalance(apiKey, baseUrl, mode);
    throwIfFundingAborted(signal);
    const canonical = read.apiKey;
    if (read.balanceUnknown || read.isInvalidApiKey || !Number.isFinite(read.amount) ||
        !canonical?.startsWith("sk-") || canonical.length <= 3) return undefined;
    if (this.isApiKeyRefundPending(baseUrl, apiKey)) return undefined;
    if (canonical !== apiKey && !this._swapStoredApiKey(baseUrl, apiKey, canonical)) return undefined;
    await this.storageAdapter.flush?.();
    persistApiKeyBalance(this.storageAdapter, baseUrl, canonical, read);
    return {
      key: canonical,
      availableSats: getAvailableBalanceInSats(read.amount, read.unit),
    };
  }

  /**
   * Swap one stored credential for another in a single write, carrying an
   * unresolved refund marker across. Refuses when the stored key is no longer
   * `previousKey`, so a concurrent replacement is never overwritten.
   */
  private _swapStoredApiKey(baseUrl: string, previousKey: string, key: string): boolean {
    if (this.storageAdapter.getApiKey(baseUrl)?.key !== previousKey) return false;
    const refundPending = this.isApiKeyRefundPending(baseUrl, previousKey);
    if (this.storageAdapter.replaceApiKey) {
      this.storageAdapter.replaceApiKey(baseUrl, key);
      if (refundPending) this.markApiKeyRefundPending(baseUrl, key);
    } else {
      this.storageAdapter.removeApiKey(baseUrl);
      this.storageAdapter.setApiKey(baseUrl, key);
      if (refundPending) this.markApiKeyRefundPending(baseUrl, key);
    }
    return true;
  }

  private async _topUpImpl(options: ResolvedTopUpOptions): Promise<TopUpResult> {
    const exclusions = options.mintExclusions ?? mintExclusions();
    const { excludeMints, cashuExcludeMints } = exclusions;
    throwIfFundingAborted(options.signal);
    const { mintUrl, baseUrl, amount, token: apiKey, pinnedMintUrl } = options;

    // Re-checked here because a queued or retried batch can reach this point
    // after the key was quarantined by a concurrent refund.
    const refundPending = this._refundPendingTopUp(baseUrl, apiKey);
    if (refundPending) return refundPending;
    this.assertNoUnresolvedTopUp(baseUrl);

    const pendingLightning = await this._reconcilePendingLightningTopUp(
      baseUrl,
      apiKey,
      Math.ceil(amount),
      options.mode,
      options.signal,
      options.sizing,
    );
    if (pendingLightning) return pendingLightning;

    let cashuToken: string | null = null;
    let dispatchPossible = false;
    let requestId: string | undefined;

    try {
      const rateLimited = this.getRateLimitedMints(baseUrl);
      const cashuUnavailable = [...new Set([...rateLimited, ...cashuExcludeMints])];
      const tokenOptions = {
        mintUrl,
        baseUrl,
        amount,
        excludeMints: [...new Set([...excludeMints, ...cashuUnavailable])],
        rateLimitedMints: cashuUnavailable,
        pinnedMintUrl,
        signal: options.signal,
        mode: options.mode,
      };
      const tokenResult = options.refundTimedOut
        ? await this.createProviderToken(tokenOptions, true, options.refundTimedOut)
        : await this.createProviderToken(tokenOptions, true);

      if (!tokenResult.success || !tokenResult.token) {
        const failure: TopUpResult = {
          success: false,
          message: tokenResult.error || "Unable to create top up token",
          insufficientBalance: tokenResult.insufficientBalance,
          providerMintsShort: tokenResult.providerMintsShort,
          fundingUnavailable: tokenResult.fundingUnavailable,
          providerBaseUrl: tokenResult.providerBaseUrl,
          acceptedMints: tokenResult.acceptedMints,
          required: tokenResult.requiredAmount,
          available: tokenResult.availableBalance,
          maxMintBalance: tokenResult.maxMintBalance,
          maxMintUrl: tokenResult.maxMintUrl,
        };
        if (options.lightningFallback === "never") return failure;
        const lightning = await this._tryLightningTopUp(
          baseUrl,
          apiKey,
          Math.ceil(amount),
          options.mode,
          tokenResult.fundingUnavailable,
          failure,
          options.signal,
          { sizing: options.sizing, maxFee: options.lightningMaxFeeSats, mintUrl: pinnedMintUrl, excludeMints },
        );
        return lightning ?? failure;
      }

      cashuToken = tokenResult.token;
      // The wallet no longer holds these proofs. Store the token until the
      // outcome is known, so a refund sweep can still recover it when both the
      // top-up and the direct recovery below fail.
      this.storageAdapter.addXcashuToken(baseUrl, cashuToken);
      this._setTopUpState(baseUrl, cashuToken, "pending");
      await this.storageAdapter.flush?.();
      this._forgetDurableTopUpState(baseUrl, cashuToken, "pending");

      dispatchPossible = true;
      const topUpResult = await this._postTopUp(baseUrl, apiKey, cashuToken, options.mode);
      requestId = topUpResult.requestId;
      this.logger.log("topUpResult:", topUpResult);

      if (!topUpResult.success) {
        const parsedTopUpError = topUpResult.parsedError;
        const failedMintUrl = tokenResult.selectedMintUrl;
        // A mint the provider reports rate-limited/unreachable, or one that
        // produced no answer at all, must not be the first choice next time.
        // Recorded before recovery so a failed reclaim cannot leave the mint
        // first in line for the next attempt: the retry below is the only
        // thing gated on the recovery, not this bookkeeping. The entry is
        // keyed per provider because funding is; a global key would also be
        // defensible, since the mint is the shared resource and every provider
        // redeems from the same one. The cooldown only affects Cashu selection
        // (see planProviderFunding): the mint may still pay a Lightning melt.
        if (failedMintUrl && (isProviderMintUnavailable(parsedTopUpError) || topUpResult.timedOut)) {
          this.recordMintRateLimit(
            baseUrl,
            failedMintUrl,
            topUpResult.timedOut ? Date.now() + UNRESPONSIVE_MINT_SKIP_MS : topUpResult.retryAfterAt,
          );
        }

        // If the cashu token sent for topup was already spent, there's no
        // point trying to receive it back — it's permanently gone.
        const canRecover =
          topUpResult.parsedError?.type !== CoreErrorType.TOKEN_ALREADY_SPENT;
        let recoveredToken = false;
        if (canRecover) {
          recoveredToken = await this._recoverFailedTopUp(cashuToken);
        } else {
          this.logger.warn(
            `topUp: cashu token already spent for ${baseUrl}; skipping recovery`
          );
        }
        if (recoveredToken || !canRecover) {
          await this._clearSettledTopUp(baseUrl, cashuToken, requestId);
          cashuToken = null;
        } else {
          throw new ProviderTopUpUnresolvedError(baseUrl, requestId, topUpResult.parsedError);
        }

        // A foreign-mint swap failure / untrusted source mint, or a top-up
        // that never answered, can be retried against the same provider with
        // another mint it advertises only after the failed token has been
        // successfully recovered. The recovery gate is deliberate: a failed
        // recovery means the token's fate is unknown (the proofs may still be
        // in flight), so spending a second token could double-charge, even
        // with a different provider. Record even a pinned leg's failure for
        // later funding on this request, but never move a pinned deposit or
        // retry before recovery is confirmed. Keep the exclusion local to
        // this topup operation; fee/amount and unknown mint errors do not
        // qualify.
        //
        // A wallet-deadline timeout belongs here even though it carries no
        // envelope: the provider had to redeem this token at that mint before
        // it could credit anything, so an unanswered deposit is evidence about
        // the mint at least as often as about the provider. Retrying with the
        // token replaced is also the only way to distinguish the two, and it is
        // still gated on the recovery above: never mint a second token while
        // this one may be in flight. The timeout is a Cashu-only exclusion:
        // the same mint may still pay a Lightning melt.
        if (
          recoveredToken && failedMintUrl && !pinnedMintUrl &&
          (topUpResult.timedOut
            ? excludeTimedOutMint(exclusions, failedMintUrl)
            : parsedTopUpError !== undefined &&
              shouldFailoverToAnotherMint(parsedTopUpError) &&
              excludeRejectedMint(exclusions, failedMintUrl, parsedTopUpError))
        ) {
          this.logger.warn(
            `topUp: mint ${failedMintUrl} failed for ${baseUrl}; retrying with another supported mint`
          );
          let nextOptions = { ...options, mintExclusions: exclusions };
          if (options.sizing) {
            // Re-read both balances and replan against the remaining rails.
            const fresh = await this.getTokenBalance(apiKey, baseUrl, options.mode);
            const available = getAvailableBalanceInSats(fresh.amount, fresh.unit);
            if (fresh.balanceUnknown || fresh.isInvalidApiKey || !Number.isFinite(available)) {
              return { success: false, message: "Cannot confirm provider balance after mint failure" };
            }
            const shortfall = Math.ceil(options.sizing.requiredSats - available);
            if (shortfall <= 0) return { success: true, toppedUpAmount: 0 };
            const sizing = { ...options.sizing, providerKeyAvailableSats: available };
            const { plan, spendable, computed } = await this.planProviderFunding({
              baseUrl, mintUrl, sizing, requiredSats: shortfall, ...exclusions,
              lightningFeeReserveSats: options.lightningMaxFeeSats, signal: options.signal,
            });
            if (plan.feasible && plan.legs.length > 1) {
              return this._executePlannedLegs({ baseUrl, token: apiKey, mode: options.mode,
                signal: options.signal, legs: plan.legs, startAvailableSats: available,
                requiredSats: shortfall, ...exclusions });
            }
            nextOptions = { ...nextOptions, sizing: { ...sizing, walletSpendableSats: spendable },
              amount: plan.feasible ? plan.totalSats : computed!.cashuAttemptSats };
          }
          const retried = await this._topUpImpl(nextOptions);
          if (retried.success || !topUpResult.timedOut) return retried;
          // The retry could not assemble a deposit. When the only mint that
          // could cover it is the one that just timed out, that is not a
          // wallet shortfall: keep the timeout as temporary mint
          // unavailability instead of letting the client turn an
          // insufficient-balance error into a 402 on a funded wallet.
          // Spread the retried result so fields it earned (for example
          // `lightningPending` / `lightningFailed`, `partial`, `creditedSats`
          // or `refundPending`) are kept when the message is replaced.
          if (
            retried.insufficientBalance === true ||
            retried.fundingUnavailable === "rate-limited-mint"
          ) {
            return {
              ...retried,
              success: false,
              message: topUpResult.error || "Top up timed out",
              requestId: requestId ?? retried.requestId,
              recoveredToken,
              parsedError: topUpResult.parsedError,
              insufficientBalance: undefined,
              fundingUnavailable: "rate-limited-mint",
            };
          }
          return retried;
        }

        return {
          success: false,
          message: topUpResult.error || "Top up failed",
          requestId,
          recoveredToken,
          parsedError: topUpResult.parsedError,
        };
      }

      await this._clearSettledTopUp(baseUrl, cashuToken, requestId);
      return {
        success: true,
        toppedUpAmount: tokenResult.amountSpent ?? Math.ceil(amount),
        requestId,
      };
    } catch (error) {
      if (isProviderTopUpUnresolvedError(error)) throw error;
      if (!cashuToken && (error as Error)?.name === "AbortError") throw error;
      this.logger.log(`topup error for ${baseUrl}: ${error}`);
      if (cashuToken) {
        if (await this._recoverFailedTopUp(cashuToken)) {
          await this._clearSettledTopUp(baseUrl, cashuToken, requestId, dispatchPossible && !isProviderPrewriteError(error));
        } else if (dispatchPossible && !isProviderPrewriteError(error)) {
          throw new ProviderTopUpUnresolvedError(baseUrl, requestId);
        } else {
          // Keep a recovery owner, but this token cannot have reached the node.
          try {
            this._setTopUpState(baseUrl, cashuToken, "unsent");
            await this.storageAdapter.flush?.();
            this._forgetDurableTopUpState(baseUrl, cashuToken, "unsent");
          } catch (storageError) {
            this.logger.error("Could not persist the unsent top-up state", storageError);
          }
        }
      }

      if (isProviderPrewriteError(error)) throw error;
      return this._handleTopUpError(error, mintUrl, requestId);
    }
  }

  async createProviderToken(
    options: CreateProviderTokenOptions,
    forTopUp = false,
    refundTimedOut?: Set<string>,
  ): Promise<ProviderTokenResult> {
    // Snapshot before the wallet send queue: a mode flip while this waits must
    // not change which transport pays the mint run.
    const mode = options.mode ?? this.readMode();
    return runWalletSend(this.walletAdapter, () => {
      throwIfFundingAborted(options.signal);
      return this._createProviderToken({ ...options, mode }, forTopUp, refundTimedOut);
    });
  }

  private async _createProviderToken(
    options: CreateProviderTokenOptions & { mode: EnclavaMode },
    forTopUp: boolean,
    refundTimedOut?: Set<string>,
  ): Promise<ProviderTokenResult> {
    const {
      mintUrl,
      baseUrl,
      amount,
      retryCount = 0,
      excludeMints = [],
      rateLimitedMints = [],
      p2pkPubkey,
      pinnedMintUrl,
    } = options;

    throwIfFundingAborted(options.signal);
    const adjustedAmount = Math.ceil(amount);
    this.logger.log(`createProviderToken: baseUrl=${baseUrl} mintUrl=${mintUrl} amount=${amount} adjustedAmount=${adjustedAmount} retryCount=${retryCount}`);
    if (!adjustedAmount || isNaN(adjustedAmount)) {
      this.logger.error(`createProviderToken: invalid amount=${amount}`);
      return { success: false, error: "Invalid top up amount" };
    }

    // Share the caller's timed-out donors (from liquidity raising) when given;
    // otherwise clear the per-manager set on a fresh top-level call.
    const timedOut = refundTimedOut ?? this._refundTimedOutProviders;
    if (retryCount === 0 && refundTimedOut === undefined) {
      this._refundTimedOutProviders.clear();
    }

    const balanceState = await this.getBalanceState();
    const balances = await this.walletAdapter.getBalances();
    const units = this.walletAdapter.getMintUnits();
    throwIfFundingAborted(options.signal);

    const totalMintBalance = Object.values(balanceState.mintBalances).reduce(
      (sum, value) => sum + value,
      0
    );
    const refundableProviderBalance = Object.entries(
      balanceState.providerBalances
    )
      .filter(([providerBaseUrl]) => providerBaseUrl !== baseUrl)
      .reduce((sum, [, value]) => sum + value, 0);

    const providerMints =
      baseUrl && this.discoveryAdapter
        ? this.discoveryAdapter.getCachedMints()[
            baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`
          ] || []
        : [];
    const supportedMintsOnly = providerMints.length > 0;

    const canFundFromAnyMint = (currentBalances: Record<string, number>, currentUnits: Record<string, "sat" | "msat">) =>
      this._selectCandidateMints({
        balances: currentBalances,
        units: currentUnits,
        amount: adjustedAmount,
        preferredMintUrl: mintUrl,
        excludeMints,
        allowedMints: supportedMintsOnly ? providerMints : undefined,
      }).length > 0;

    const rateLimitedSet = new Set(rateLimitedMints);
    const excludedForSizing = new Set([...excludeMints, ...rateLimitedSet]);
    let eligibleMaxBalance = 0;
    let blockedMaxBalance = 0;
    for (const url in balances) {
      const sats = Math.floor(getBalanceInSats(balances[url], units[url]));
      if (!Number.isFinite(sats) || sats <= 0) continue;
      const accepted = !supportedMintsOnly || providerMints.includes(url);
      if (accepted && !excludedForSizing.has(url)) {
        if (sats > eligibleMaxBalance) eligibleMaxBalance = sats;
      } else if (!accepted || rateLimitedSet.has(url)) {
        if (sats > blockedMaxBalance) blockedMaxBalance = sats;
      }
    }

    if (
      !pinnedMintUrl && refundTimedOut === undefined &&
      !canFundFromAnyMint(balances, units) &&
      eligibleMaxBalance < adjustedAmount &&
      // A funded blocked mint already explains the failure and must route to
      // Lightning fallback / provider failover instead of forcing refunds.
      blockedMaxBalance < adjustedAmount &&
      eligibleMaxBalance + refundableProviderBalance >= adjustedAmount &&
      refundableProviderBalance > 0 &&
      retryCount < 3
    ) {
      const canFund = async () => {
        throwIfFundingAborted(options.signal);
        return canFundFromAnyMint(
          await this.walletAdapter.getBalances(),
          this.walletAdapter.getMintUnits(),
        );
      };
      await this._refundOtherProvidersForTopUp(
        baseUrl,
        mintUrl,
        retryCount,
        canFund,
        options.signal,
        options.mode,
        timedOut,
      );
      return this._createProviderToken({
        ...options,
        retryCount: retryCount + 1,
      }, forTopUp, timedOut);
    }

    if (totalMintBalance < adjustedAmount) {
      const breakdown = mintShortfallBreakdown({
        balances, units, required: adjustedAmount, acceptedMints: providerMints,
        supportedMintsOnly, excludeMints, rateLimitedMints, providerBaseUrl: baseUrl,
      });
      const error = new InsufficientBalanceError(
        adjustedAmount,
        totalMintBalance,
        breakdown.largestUsableMint?.sats ?? 0,
        breakdown.largestUsableMint?.mintUrl ?? "",
        formatMintShortfall(breakdown),
      );
      this.logger.error(`createProviderToken: insufficient balance required=${adjustedAmount} available=${totalMintBalance}`);
      return {
        success: false,
        error: error.message,
        insufficientBalance: true,
        requiredAmount: adjustedAmount,
        availableBalance: totalMintBalance,
        maxMintBalance: breakdown.largestUsableMint?.sats ?? 0,
        maxMintUrl: breakdown.largestUsableMint?.mintUrl ?? "",
      };
    }

    const requiredAmount = adjustedAmount;

    let candidates = this._selectCandidateMints({
      balances,
      units,
      amount: requiredAmount,
      preferredMintUrl: mintUrl,
      excludeMints,
      allowedMints: supportedMintsOnly ? providerMints : undefined,
    });

    if (pinnedMintUrl) {
      // Pinning is a promise to the caller: spend this mint or report why it
      // cannot, but never move the deposit to a mint the plan did not budget.
      if (!candidates.includes(pinnedMintUrl)) {
        const balanceInSats = getBalanceInSats(
          balances[pinnedMintUrl] ?? 0,
          units[pinnedMintUrl],
        );
        this.logger.error(
          `createProviderToken: pinned mint cannot cover required=${requiredAmount} mint=${pinnedMintUrl} balance=${balanceInSats}`
        );
        return {
          success: false,
          error: `Pinned mint ${pinnedMintUrl} cannot cover ${requiredAmount} sats`,
          requiredAmount,
          availableBalance: totalMintBalance,
          maxMintBalance: balanceInSats,
          maxMintUrl: pinnedMintUrl,
        };
      }
      candidates = [pinnedMintUrl];
    }

    if (candidates.length === 0) {
      let maxBalance = 0;
      let maxMintUrl = "";
      // Largest balance among the mints this provider will actually accept,
      // and largest funded balance outside that set. The former gives an
      // honest provider-scoped message; the latter distinguishes a
      // provider-mint shortfall from genuine wallet exhaustion.
      let acceptableMaxBalance = 0;
      let acceptableMaxMintUrl = "";
      let fundedOutsideBalance = 0;
      let throttledMaxBalance = 0;
      let throttledMaxMintUrl = "";
      for (const url in balances) {
        const balanceInSats = getBalanceInSats(balances[url], units[url]);
        const accepted = !supportedMintsOnly || providerMints.includes(url);
        if (accepted && !excludeMints.includes(url) && balanceInSats > maxBalance) {
          maxBalance = balanceInSats;
          maxMintUrl = url;
        }
        if (accepted) {
          if (balanceInSats > acceptableMaxBalance) {
            acceptableMaxBalance = balanceInSats;
            acceptableMaxMintUrl = url;
          }
          if (
            rateLimitedMints.includes(url) &&
            balanceInSats > throttledMaxBalance
          ) {
            throttledMaxBalance = balanceInSats;
            throttledMaxMintUrl = url;
          }
        } else if (balanceInSats > fundedOutsideBalance) {
          fundedOutsideBalance = balanceInSats;
        }
      }

      // A funded accepted mint is more specific than unrelated funds on
      // an incompatible mint, even when both could cover the deposit.
      if (throttledMaxBalance >= requiredAmount) {
        const breakdown = mintShortfallBreakdown({
          balances, units, required: requiredAmount, acceptedMints: providerMints,
          supportedMintsOnly, excludeMints, rateLimitedMints, providerBaseUrl: baseUrl,
        });
        this.logger.warn(
          `createProviderToken: funded accepted mint is rate-limited required=${requiredAmount} baseUrl=${baseUrl} mint=${throttledMaxMintUrl}`
        );
        return {
          success: false,
          error: formatMintShortfall({
            ...breakdown,
            rateLimitedMint: { mintUrl: throttledMaxMintUrl, sats: throttledMaxBalance },
          }),
          fundingUnavailable: "rate-limited-mint",
          providerBaseUrl: baseUrl,
          acceptedMints: providerMints,
          requiredAmount,
          availableBalance: totalMintBalance,
          maxMintBalance: throttledMaxBalance,
          maxMintUrl: throttledMaxMintUrl,
        };
      }

      // A funded mint outside the provider's advertised set that could cover
      // the request means this is a provider-mint shortfall, not wallet
      // exhaustion: another provider may accept that mint.
      const providerMintsShort =
        supportedMintsOnly && fundedOutsideBalance >= requiredAmount;

      if (providerMintsShort) {
        const breakdown = mintShortfallBreakdown({
          balances, units, required: requiredAmount, acceptedMints: providerMints,
          supportedMintsOnly, excludeMints, rateLimitedMints, providerBaseUrl: baseUrl,
        });
        this.logger.error(
          `createProviderToken: no mint accepted by provider required=${requiredAmount} baseUrl=${baseUrl} accepted=[${providerMints.join(", ")}] fundedOutside=${fundedOutsideBalance} acceptableMax=${acceptableMaxBalance}`
        );
        const error = new ProviderMintBalanceError(
          requiredAmount,
          totalMintBalance,
          baseUrl,
          providerMints,
          acceptableMaxBalance,
          acceptableMaxMintUrl,
          formatMintShortfall(breakdown)
        );
        return {
          success: false,
          error: error.message,
          providerMintsShort: true,
          fundingUnavailable: "no-compatible-mint",
          providerBaseUrl: baseUrl,
          acceptedMints: providerMints,
          requiredAmount,
          availableBalance: totalMintBalance,
          maxMintBalance: acceptableMaxBalance,
          maxMintUrl: acceptableMaxMintUrl,
        };
      }

      this.logger.error(`createProviderToken: no candidate mints required=${requiredAmount} totalMint=${totalMintBalance} maxBalance=${maxBalance} maxMint=${maxMintUrl}`);
      const breakdown = mintShortfallBreakdown({
        balances, units, required: requiredAmount, acceptedMints: providerMints,
        supportedMintsOnly, excludeMints, rateLimitedMints, providerBaseUrl: baseUrl,
      });
      const error = new InsufficientBalanceError(
        adjustedAmount,
        totalMintBalance,
        maxBalance,
        maxMintUrl,
        formatMintShortfall(breakdown),
      );

      return {
        success: false,
        error: error.message,
        insufficientBalance: true,
        requiredAmount: adjustedAmount,
        availableBalance: totalMintBalance,
        maxMintBalance: maxBalance,
        maxMintUrl,
      };
    }

    let lastError: string | undefined;
    for (const candidateMint of candidates) {
      throwIfFundingAborted(options.signal);
      let tokenHandedOff = false;
      try {
        this.logger.log(`createProviderToken: attempting mint=${candidateMint} amount=${requiredAmount}`);
        const token = await this.walletAdapter.sendToken(
          candidateMint,
          requiredAmount,
          p2pkPubkey,
          async (sentToken) => {
            tokenHandedOff = true;
            this.storageAdapter.addXcashuToken(baseUrl, sentToken);
            try {
              if (forTopUp) this._setTopUpState(baseUrl, sentToken, "unsent");
              await this.storageAdapter.flush?.();
              if (forTopUp) this._forgetDurableTopUpState(baseUrl, sentToken, "unsent");
            } catch (error) {
              // The wallet keeps its own copy when this rejects.
              if (forTopUp) this._rememberTopUpState(baseUrl, sentToken);
              this.storageAdapter.removeXcashuToken(baseUrl, sentToken);
              throw error;
            }
          },
          options.signal
        );
        this.logger.log(`createProviderToken: success from mint=${candidateMint}`);
        return {
          success: true,
          token,
          selectedMintUrl: candidateMint,
          amountSpent: requiredAmount,
        };
      } catch (error) {
        // Only the adapter's explicit pre-send cancellation is retryable for
        // surviving batch callers. An in-flight send failure stays a failure.
        if (!tokenHandedOff && (error as Error)?.name === "AbortError") throw error;
        lastError = error instanceof Error ? error.message : String(error);
        this.logger.warn(`createProviderToken: mint=${candidateMint} failed: ${lastError}`);
        // After handoff even a network error may be a failed storage write.
        // Stop here so another mint cannot create a second token.
        if (tokenHandedOff || options.signal?.aborted) return { success: false, error: lastError };
      }
    }

    this.logger.error(`createProviderToken: all candidate mints exhausted lastError=${lastError}`);
    return {
      success: false,
      error:
        lastError || "All candidate mints failed while creating top up token",
    };
  }

  private _selectCandidateMints(options: {
    balances: Record<string, number>;
    units: Record<string, "sat" | "msat">;
    amount: number;
    preferredMintUrl: string;
    excludeMints: string[];
    allowedMints?: string[];
  }): string[] {
    const {
      balances,
      units,
      amount,
      preferredMintUrl,
      excludeMints,
      allowedMints,
    } = options;

    const candidates: string[] = [];

    const { selectedMintUrl: firstMint } = selectMintWithBalance(
      balances,
      units,
      amount,
      excludeMints
    );

    if (
      firstMint &&
      (!allowedMints ||
        allowedMints.length === 0 ||
        allowedMints.includes(firstMint))
    ) {
      candidates.push(firstMint);
    }

    const canUseMint = (mint: string): boolean => {
      if (excludeMints.includes(mint)) return false;
      if (
        allowedMints &&
        allowedMints.length > 0 &&
        !allowedMints.includes(mint)
      ) {
        return false;
      }
      const rawBalance = balances[mint] || 0;
      const unit = units[mint];
      const balanceInSats = getBalanceInSats(rawBalance, unit);
      return balanceInSats >= amount;
    };

    if (
      preferredMintUrl &&
      canUseMint(preferredMintUrl) &&
      !candidates.includes(preferredMintUrl)
    ) {
      candidates.push(preferredMintUrl);
    }

    for (const mint in balances) {
      if (mint === preferredMintUrl || candidates.includes(mint)) continue;
      if (canUseMint(mint)) {
        candidates.push(mint);
      }
    }

    return candidates;
  }

  private async _refundOtherProvidersForTopUp(
    baseUrl: string,
    mintUrl: string,
    retryCount: number,
    canFund: () => Promise<boolean>,
    signal: AbortSignal | undefined,
    mode: EnclavaMode,
    timedOut: Set<string> = this._refundTimedOutProviders,
  ): Promise<void> {
    const apiKeyDistribution = this.storageAdapter.getApiKeyDistribution();
    const fiveMinutesAgo = Date.now() - 5 * 60 * 1000;

    // Build full candidate list sorted by lastUsed, oldest first. Oldest keys
    // are the safest to force-refund: they are closest to naturally expiring.
    const candidates = apiKeyDistribution
      .filter((apiKey) => apiKey.baseUrl !== baseUrl && apiKey.amount > 0)
      .map((apiKey) => {
        const full = this.storageAdapter.getApiKey(apiKey.baseUrl);
        return {
          baseUrl: apiKey.baseUrl,
          amount: apiKey.amount,
          lastUsed: full?.lastUsed ?? 0,
          key: full?.key,
        } as const;
      })
      .filter((c) => c.key != null && !timedOut.has(c.baseUrl))
      .sort((a, b) => a.lastUsed - b.lastUsed); // oldest first

    throwIfFundingAborted(signal);
    if (candidates.length === 0) return;

    // Sequential: refund one at a time until we have enough liquid balance for
    // the target provider, so only as few providers as necessary are touched.
    // A key used within the last 5 minutes is force-refunded only when it is
    // actually needed; otherwise the normal guard still applies.
    const oneMinuteAgo = Date.now() - 60_000;
    for (const candidate of candidates) {
      throwIfFundingAborted(signal);
      // Never force-refund a key that may still be serving a recent request.
      // Keys idle for at least one minute are eligible; within five minutes
      // they are force-refunded past the normal guard, older keys refund
      // naturally.
      if (candidate.lastUsed > oneMinuteAgo) continue;
      const current = this.storageAdapter.getApiKey(candidate.baseUrl);
      // The donor changed while this sweep was waiting: skip the stale entry.
      if (!current || current.key !== candidate.key) continue;
      if (this.isApiKeyRefundPending(candidate.baseUrl, candidate.key!)) continue;
      const forceRefund = retryCount >= 2 || candidate.lastUsed > fiveMinutesAgo;
      try {
        const refundResult = await this.refundApiKey({
          mintUrl,
          baseUrl: candidate.baseUrl,
          apiKey: candidate.key!,
          forceRefund,
          mode,
        });
        if (!refundResult.success && refundResult.message?.includes("timed out")) {
          timedOut.add(candidate.baseUrl);
        }
      } catch (error) {
        if (!isProviderPrewriteError(error)) throw error;
        // A blocked refund belongs to this donor, not to the provider being funded.
        timedOut.add(candidate.baseUrl);
      }

      // Check whether the top-up can be paid now, from any mint this provider
      // accepts — never counting the target key's own sats.
      if (await canFund()) {
        this.logger.log(
          "_refundOtherProvidersForTopUp: the top-up can be paid now, stopping early"
        );
        return;
      }
    }
  }

  /**
   * Post topup request to provider API
   */
  private async _postTopUp(
    baseUrl: string,
    storedToken: string,
    cashuToken: string,
    mode: EnclavaMode
  ): Promise<{
    success: boolean;
    requestId?: string;
    error?: string;
    parsedError?: ParsedCoreError;
    retryAfterAt?: number;
    /**
     * The wallet deadline expired before the provider answered. There is no
     * structured envelope to attribute: the deposit may have been received or
     * not, which is why this is reported separately from `parsedError`.
     */
    timedOut?: boolean;
  }> {
    if (!baseUrl) {
      return {
        success: false,
        error: "No base URL configured",
      };
    }

    const url = `${walletEndpointBaseUrl(baseUrl)}v1/wallet/topup`;

    let requestId: string | undefined;
    try {
      const { response, responseBody } = await withWalletDeadline(30_000, async (signal) => {
        const response = await this.fetchWallet(baseUrl, url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${storedToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ cashu_token: cashuToken }),
          signal,
        }, mode);
        requestId = response.headers.get("x-routstr-request-id") || undefined;
        if (response.ok) {
          // HTTP success settled the deposit; its unused body must not keep
          // the socket alive or turn a successful payment into a retry.
          void response.body?.cancel().catch(() => {});
          signal.throwIfAborted();
          return { response, responseBody: undefined };
        }
        const responseBody = await readWalletBody(response, signal).catch(() => {
          signal.throwIfAborted();
          return undefined;
        });
        return { response, responseBody };
      });

      if (!response.ok) {
        // Parse the structured error envelope from routstr-core
        const parsedError = parseCoreError(responseBody, response.status, requestId);
        const resolvedRequestId = parsedError.requestId ?? requestId;

        this.logger.error("Upstream wallet topup error response", {
          baseUrl,
          url,
          status: response.status,
          statusText: response.statusText,
          requestId: resolvedRequestId,
          errorType: parsedError.type ?? "unknown",
          errorCode: parsedError.code ?? "unknown",
          body: responseBody ?? "<unable to read response body>",
        });

        // Prefer the parsed message, then a JSON body, and never surface a
        // raw HTML error page (e.g. Cloudflare 502).
        const conciseDetail =
          (!parsedError.raw ? parsedError.message : undefined) ||
          (parsedError.json ? responseBody : undefined) ||
          `Top up failed with status ${response.status}`;

        return {
          success: false,
          requestId: resolvedRequestId,
          error: conciseDetail,
          parsedError,
          retryAfterAt: retryAfterDeadline(response.headers.get("retry-after")),
        };
      }

      return { success: true, requestId };
    } catch (error) {
      if (isProviderPrewriteError(error)) throw error;
      this.logger.error("_postTopUp fetch error", error);
      // A transport that ignores the abort can reject with a timeout of its
      // own, including a cross-realm DOMException that fails `instanceof
      // Error`; a transport that does not preserve `signal.reason` can surface
      // the internal deadline abort as AbortError. Keep the timeout flag and
      // the request id either way: losing them would silently turn a timeout
      // into a generic error and skip the mint retry.
      const failure = error as { name?: unknown; message?: unknown } | undefined;
      const timedOut =
        isProviderDeadlineError(error) ||
        failure?.name === "TimeoutError" ||
        failure?.name === "AbortError";
      const message =
        typeof failure?.message === "string" ? failure.message : "Unknown error occurred during top up request";
      return { success: false, requestId, timedOut, error: message };
    }
  }

  /**
   * Attempt to receive token back after failed top up
   */
  private async _recoverFailedTopUp(cashuToken: string): Promise<boolean> {
    try {
      const result = await this.cashuSpender.receiveToken(cashuToken, false);
      if (!result.success) {
        this.logger.warn(
          `_recoverFailedTopUp: receive failed: ${result.message ?? "unknown error"}`
        );
        // The pre-POST xcashu record owns recovery for this token.
      }
      return result.success;
    } catch (error) {
      this.logger.error("_recoverFailedTopUp: failed to recover token", error);
      // Keep the existing xcashu record; do not create a second recovery owner.
      return false;
    }
  }

  /**
   * Handle refund errors with specific error types
   */
  private _handleRefundError(
    error: unknown,
    mintUrl: string,
    requestId?: string
  ): RefundResult {
    if (error instanceof Error) {
      // Network errors
      if (isNetworkErrorMessage(error.message)) {
        return {
          success: false,
          message: `Failed to connect to the mint: ${mintUrl}`,
          requestId,
        };
      }

      // Wallet not found error
      if (error.message.includes("Wallet not found")) {
        return {
          success: false,
          message: `Wallet couldn't be loaded. Please save this refunded cashu token manually.`,
          requestId,
        };
      }

      return {
        success: false,
        message: error.message,
        requestId,
      };
    }

    return {
      success: false,
      message: "Refund failed",
      requestId,
    };
  }

  /**
   * Read a provider's balance for `token` from `GET /v1/wallet/info`.
   *
   * `amount` is routstr-core's `balance` field, i.e. `total_balance`, which is
   * already net of currently reserved funds and is the figure its admission
   * check compares against. `reserved` is informational (diagnostics and
   * stored snapshots); callers must not subtract it from `amount` again — use
   * `getAvailableBalanceInSats` for the spendable figure.
   *
   * `readSeq` is the order this read was issued in, not when it returned. A
   * read that was issued earlier can land later (the accounting behind a paid
   * reply is not awaited), so the stored snapshot needs it to refuse a write
   * that would move the balance backwards. See `persistApiKeyBalance`.
   */
  async getTokenBalance(
    token: string,
    baseUrl: string,
    /** Host-only snapshot of the client policy; never derive from request data. */
    mode?: EnclavaMode
  ): Promise<{
    amount: number;
    reserved: number;
    unit: "sat" | "msat";
    apiKey: string;
    isInvalidApiKey?: boolean;
    /** True when the balance could not be determined (network error, non-OK
     *  response, etc.).  Callers MUST NOT use `amount` in arithmetic when
     *  this flag is set — it is 0, not a real balance. */
    balanceUnknown?: boolean;
    /** Order this read was issued in. */
    readSeq: number;
    /**
     * The structured error envelope for a non-OK response, when the body was
     * JSON. Callers use it to distinguish a dead key from a mint the provider
     * could not reach or was rate-limited by — the balance alone cannot tell
     * those apart.
     */
    parsedError?: ParsedCoreError;
    /** Raw Retry-After header from a non-OK response, for rate-limit cooldowns. */
    retryAfter?: string;
  }> {
    // Taken before the request goes out, so a read issued later always wins
    // even when it settles first.
    const readSeq = stampBalanceRead();
    const policy = mode ?? this.readMode();
    try {
      const { response, responseBody } = await withWalletDeadline(10_000,
        async (signal) => {
          const response = await this.fetchWallet(baseUrl, `${walletEndpointBaseUrl(baseUrl)}v1/wallet/info`, {
            headers: {
              Authorization: `Bearer ${token}`,
            },
            signal,
          }, policy);
          return { response, responseBody: await readWalletBody(response, signal) };
        },
      );

      if (response.ok) {
        const data = JSON.parse(responseBody);
        return {
          amount: data.balance,
          reserved: data.reserved ?? 0,
          unit: "msat",
          apiKey: data.api_key,
          readSeq,
        };
      } else {
        this.logger.warn(`getTokenBalance: status=${response.status}`);
        const parsedError = parseCoreError(responseBody, response.status);
        if (parsedError.json) {
          this.logger.warn(`getTokenBalance: FAILED status=${response.status} detail=${parsedError.message ?? "none"}`);
        } else {
          this.logger.warn(`getTokenBalance: non-JSON response (status=${response.status} ${response.statusText})`);
        }

        let data: any = {};
        if (parsedError.json && responseBody) {
          try { data = JSON.parse(responseBody); } catch { data = {}; }
        }

        // Two cases mean the key is permanently dead and should be purged:
        //  - 401 key_not_found (the key does not exist on this node)
        //  - 401 {detail:{error:{code:"invalid_api_key",
        //    message:"...proofs already spent"}}}
        const isInvalidApiKey =
          isKeyNotFoundError(parsedError) ||
          (response.status === 401 &&
            data?.detail?.error?.code === "invalid_api_key" &&
            data?.detail?.error?.message?.includes("proofs already spent"));

        return {
          amount: 0,
          reserved: data.reserved ?? 0,
          unit: "msat",
          apiKey: data.api_key,
          isInvalidApiKey,
          balanceUnknown: true,
          readSeq,
          parsedError: parsedError.json ? parsedError : undefined,
          retryAfter: response.headers.get("retry-after") ?? undefined,
        };
      }
    } catch (error) {
      if (isProviderPrewriteError(error)) throw error;
      this.logger.error("getTokenBalance error", error);
    }

    return {
      amount: 0,
      reserved: 0,
      unit: "sat",
      apiKey: "",
      balanceUnknown: true,
      readSeq,
    };
  }

  /**
   * Handle topup errors with specific error types
   */
  private _handleTopUpError(
    error: unknown,
    mintUrl: string,
    requestId?: string
  ): TopUpResult {
    if (error instanceof Error) {
      if (isNetworkErrorMessage(error.message)) {
        return {
          success: false,
          message: `Failed to connect to the mint: ${mintUrl}`,
          requestId,
        };
      }

      if (error.message.includes("Wallet not found")) {
        return {
          success: false,
          message:
            "Wallet couldn't be loaded. The cashu token was recovered locally.",
          requestId,
        };
      }

      return {
        success: false,
        message: error.message,
        requestId,
      };
    }

    return {
      success: false,
      message: "Top up failed",
      requestId,
    };
  }
}
