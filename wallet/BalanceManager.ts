import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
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
  OfflineSendPolicy,
  OfflineSendOutcome,
  OfflineTokenRef,
} from "./interfaces";
import { storageIdentity } from "./storageIdentity";
import type { DiscoveryAdapter } from "../discovery/interfaces";
import {
  ambientProviderFetch,
  guardedProviderFetch,
  ProviderDeadlineError,
  ProviderPrewriteError,
  type ProviderFetchResolver,
} from "../client/ProviderFetch";
import type { RefundResult, TopUpResult, SdkLogger } from "../core/types";
import { consoleLogger } from "../core/types";
import { InsufficientBalanceError, ProviderMintBalanceError } from "../core/errors";
import {
  parseCoreError,
  CoreErrorType,
  CoreErrorCode,
  isHandledRedemptionError,
  isKeyNotFoundError,
  isNoBalanceToRefundError,
  shouldFailoverToAnotherMint,
  type ParsedCoreError,
} from "../core/errorTypes";
import { CashuSpender } from "./CashuSpender";
import {
  offlineRefOf,
  offlineSendPolicyFor,
  tryOfflineSend,
  type OfflineSendAttempt,
} from "./offlineSend";
import { stampBalanceRead } from "./apiKeyBalance";
import {
  getBalanceInSats,
  getAvailableBalanceInSats,
  isNetworkErrorMessage,
  selectMintWithBalance,
} from "./tokenUtils";

// routstr-core's /v1/wallet/info returns `sk-` plus the SHA-256 of the
// original Cashu bearer. Compare that row identity without storing proofs or
// rewriting the credential sent on the wire.
function refundKeyIdentity(key: string): string {
  return key.startsWith("cashu") ? `sk-${bytesToHex(sha256(utf8ToBytes(key)))}` : key;
}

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

  /** Maximum sats for the rounded deposit, including any merged contributions. */
  maxDepositSats?: number;

  /** Optional specific API key to top up (if not provided, uses stored token) */
  token?: string;
}

/** Automatic funding expresses a balance requirement, never an additive deposit. */
export interface EnsureBalanceOptions {
  mintUrl: string;
  baseUrl: string;
  token: string;
  requiredSats: number;
  targetSats: number;
  minimumDeposit: number;
  minimumFraction: number;
  shortfallMultiplier?: number;
  /** Optional cap on the rounded deposit; zero permits only already-funded keys. */
  maxDepositSats?: number;
  signal?: AbortSignal;
}

export interface CreateProviderTokenOptions {
  signal?: AbortSignal;
  mintUrl: string;
  baseUrl: string;
  amount: number;
  p2pkPubkey?: string;
  excludeMints?: string[];
  retryCount?: number;
  /** Optional maximum rounded amount passed to the mint adapter. */
  maxDepositSats?: number;
  /**
   * Override the no-swap policy for this spend. The default is the wallet
   * rule: hand over whole proofs only while 3x the request stays under half of
   * the largest mint balance, and swap for the exact amount otherwise.
   */
  offline?: OfflineSendPolicy;
}

/** An earlier top-up may already have been credited; retries/failover must not fund again. */
export class ProviderTopUpUnresolvedError extends Error {
  constructor(
    readonly baseUrl: string,
    readonly requestId?: string,
    readonly parsedError?: ParsedCoreError,
  ) {
    super("Provider top-up outcome unresolved; refusing another deposit until recovery");
    this.name = "ProviderTopUpUnresolvedError";
  }
}

function validDepositCap(maxDepositSats: number | undefined): boolean {
  return maxDepositSats === undefined || (Number.isSafeInteger(maxDepositSats) && maxDepositSats >= 0);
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

function depositCapError(roundedAmount: number, maxDepositSats: number | undefined): string | undefined {
  if (!validDepositCap(maxDepositSats)) return "Invalid maxDepositSats";
  if (maxDepositSats !== undefined && (!Number.isFinite(roundedAmount) || roundedAmount > maxDepositSats)) {
    return `Provider deposit exceeds maxDepositSats (${maxDepositSats})`;
  }
}

export interface ProviderTokenResult {
  success: boolean;
  token?: string;
  error?: string;
  selectedMintUrl?: string;
  amountSpent?: number;
  /** Amount asked for, before any whole-proof overpay. */
  requestedAmount?: number;
  /** `offline` = the token was created without a swap. */
  mode?: "offline" | "online";
  /** Unsettled no-swap operation behind `token`; absent for a swap. */
  offline?: OfflineTokenRef;
  /** True when the wallet is funded, but not on a mint this provider accepts. */
  providerMintsShort?: boolean;
  /** Provider the token was requested for (when providerMintsShort). */
  providerBaseUrl?: string;
  /** Mints the provider advertises as accepted (when providerMintsShort). */
  acceptedMints?: string[];
  /** Amount the provider-mint shortfall needed. */
  requiredAmount?: number;
  /** Total wallet balance at the time of the shortfall. */
  availableBalance?: number;
  /** Largest balance among the provider's accepted mints. */
  maxMintBalance?: number;
  /** Mint URL of `maxMintBalance`. */
  maxMintUrl?: string;
}

export interface BalanceState {
  totalBalance: number;
  providerBalances: Record<string, number>;
  mintBalances: Record<string, number>;
}

/**
 * Sends from one wallet run one at a time. A send holds its proofs while the
 * swap is at the mint, and the wallet reports only proofs nobody holds, so an
 * overlapping send would read a funded wallet as empty. Keyed by the adapter
 * because routstrd builds a new BalanceManager for every request.
 */
const walletSendQueues = new WeakMap<WalletAdapter, Promise<unknown>>();

const RATE_LIMITED_MINT_SKIP_MS = 60_000;
const rateLimitedMints = new WeakMap<WalletAdapter, Map<string, number>>();

function runWalletSend<T>(
  walletAdapter: WalletAdapter,
  send: () => Promise<T>
): Promise<T> {
  const previous = walletSendQueues.get(walletAdapter) ?? Promise.resolve();
  const current = previous.then(send);
  walletSendQueues.set(walletAdapter, current.catch(() => {}));
  return current;
}

type ResolvedTopUpOptions = TopUpOptions & { token: string };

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
const queuedTopUps = new WeakMap<WalletAdapter, WeakMap<ProviderFetchResolver, Map<string, QueuedTopUp>>>();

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

  constructor(
    private walletAdapter: WalletAdapter,
    private storageAdapter: StorageAdapter,
    private discoveryAdapter?: DiscoveryAdapter,
    cashuSpender?: CashuSpender,
    logger?: SdkLogger,
    private readonly providerFetch: ProviderFetchResolver = ambientProviderFetch,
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

  private fetchWallet(baseUrl: string, url: string, init: RequestInit): Promise<Response> {
    return guardedProviderFetch(baseUrl, this.providerFetch(baseUrl))(url, init);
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
      const run = () => this._refundApiKeyImpl({ mintUrl, baseUrl, apiKey, forceRefund });
      const current = previous ? previous.then(run) : run();
      const tail = current.catch(() => {});
      settlements.set(key, tail);
      void tail.then(() => { if (settlements.get(key) === tail) settlements.delete(key); });
      const result = await current;
      skipped = result.skipped === true;
      return result;
    } catch (error) {
      // A proven pre-write failure, unlike a lost reply, did not start a claim.
      skipped = error instanceof ProviderPrewriteError;
      throw error;
    } finally {
      this._endProviderWalletOperation(baseUrl, "refund", operationId, skipped);
    }
  }

  private async _refundApiKeyImpl(options: RefundApiKeyOptions): Promise<RefundResult> {
    const { mintUrl, baseUrl, apiKey, forceRefund } = options;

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
        fetchResult = await this.fetchRefundToken(baseUrl, apiKey);
      } catch (error) {
        if (!wasPending && error instanceof ProviderPrewriteError) await this._clearUnsentRefundMarker(baseUrl, apiKey);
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
      if (!fetchResult && error instanceof ProviderPrewriteError) throw error;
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
    xCashu: boolean = false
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

    let requestId: string | undefined;
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (xCashu) {
        headers["X-Cashu"] = apiKeyOrToken;
      } else {
        headers["Authorization"] = `Bearer ${apiKeyOrToken}`;
      }

      const { response, responseBody } = await withWalletDeadline(30_000, async (signal) => {
        const response = await this.fetchWallet(baseUrl, url, { method: "POST", headers, signal });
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
      if (error instanceof ProviderPrewriteError) throw error;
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

  /** Recover a top-up, or finish its ledger cleanup, without racing dispatch. */
  recoverPendingTopUp(baseUrl: string, token: string): Promise<{ success: boolean; message?: string }> {
    return this._settleTopUp(baseUrl, async () => {
      const state = this.getTopUpRecoveryState(baseUrl, token);
      if (!state) return { success: false, message: "Top-up recovery is no longer pending" };
      if (state === "settled_cleanup_pending") {
        await this._clearSettledTopUp(baseUrl, token);
        return { success: true };
      }
      const entry = this.storageAdapter
        .getXcashuTokensForBaseUrl(baseUrl)
        .find((row) => row.token === token);
      const received = await this.cashuSpender.recoverOutgoingToken(
        token,
        entry?.offline
      );
      if (received.success) await this._clearSettledTopUp(baseUrl, token);
      return received;
    });
  }

  /** Abort funding while the ledger still owns a possibly submitted or unflushed top-up. */
  assertNoUnresolvedTopUp(baseUrl: string): void {
    const ledger = this.storageAdapter.getXcashuTokensForBaseUrl?.(baseUrl) ?? [];
    const local = topUpStates.get(this.storageScope)?.get(walletEndpointBaseUrl(baseUrl));
    const blocksFunding = (state?: TopUpRecoveryState) => state === "pending" || state === "settled_cleanup_pending";
    if ([...(local?.values() ?? [])].some(blocksFunding) ||
        ledger.some(entry => blocksFunding(this.getTopUpRecoveryState(baseUrl, entry.token)))) {
      throw new ProviderTopUpUnresolvedError(baseUrl);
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

  /** Ensure available balance for automatic inference funding. Manual topUp stays additive. */
  async ensureBalance(options: EnsureBalanceOptions): Promise<TopUpResult> {
    throwIfFundingAborted(options.signal);
    // Hard stop: funding a key with an unresolved refund claim strands the
    // payout the node may already have issued for it.
    const refundPending = this._refundPendingTopUp(options.baseUrl, options.token);
    if (refundPending) return refundPending;
    if (!validDepositCap(options.maxDepositSats)) return { success: false, message: "Invalid maxDepositSats" };
    if (![options.requiredSats, options.targetSats, options.minimumDeposit,
      options.minimumFraction, options.shortfallMultiplier ?? 1].every(Number.isFinite) ||
      options.requiredSats <= 0 || options.targetSats < options.requiredSats ||
      options.minimumDeposit < 0 || options.minimumFraction < 0 ||
      (options.shortfallMultiplier ?? 1) <= 0) {
      return { success: false, message: "Invalid balance requirement" };
    }
    return this._settleTopUp(options.baseUrl, async () => {
      // Hold the settlement barrier across reading, sizing and posting. Mint
      // operations have their own queue; do not re-enter the top-up barrier.
      await walletSendQueues.get(this.walletAdapter);
      throwIfFundingAborted(options.signal);
      const balance = await this.getTokenBalance(options.token, options.baseUrl);
      throwIfFundingAborted(options.signal);
      const available = getAvailableBalanceInSats(balance.amount, balance.unit);
      if (balance.balanceUnknown || balance.isInvalidApiKey || !Number.isFinite(available)) {
        return { success: false, message: "Cannot ensure unknown API-key balance" };
      }
      if (available >= options.targetSats) {
        return { success: true, toppedUpAmount: 0, message: "Fresh balance sufficient" };
      }
      const amount = Math.max(
        (options.targetSats - available) * (options.shortfallMultiplier ?? 1),
        options.minimumFraction * options.requiredSats,
        options.minimumDeposit,
      );
      const capError = depositCapError(Math.ceil(amount), options.maxDepositSats);
      if (capError) return { success: false, message: capError };
      const guard = this._canRunProviderWalletOperation(options.baseUrl, "topup");
      if (!guard.allowed) return { success: false, message: guard.reason };
      const operationId = this._beginProviderWalletOperation(options.baseUrl, "topup");
      let skipped = false;
      try {
        return await this._topUpImpl({
          baseUrl: options.baseUrl, mintUrl: options.mintUrl, token: options.token, amount, signal: options.signal,
          ...(options.maxDepositSats === undefined ? {} : { maxDepositSats: options.maxDepositSats }),
        });
      } catch (error) {
        skipped = error instanceof ProviderPrewriteError;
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
    throwIfFundingAborted(options.signal);
    const { mintUrl, baseUrl, amount, token: providedToken } = options;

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

    const capError = depositCapError(Math.ceil(amount), options.maxDepositSats);
    if (capError) return { success: false, message: capError };

    if (!apiKey) {
      return { success: false, message: "No API key available for top up" };
    }

    const operationId = this._beginProviderWalletOperation(baseUrl, "topup");

    let skipped = false;
    try {
      return await this._queueTopUp({ ...options, token: apiKey });
    } catch (error) {
      skipped = error instanceof ProviderPrewriteError;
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
    const key = JSON.stringify([options.baseUrl, options.token, options.maxDepositSats]);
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
          await walletSendQueues.get(this.walletAdapter);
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
      result.message?.includes("Insufficient balance")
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

  private async _topUpImpl(
    options: ResolvedTopUpOptions,
    excludeMints: string[] = []
  ): Promise<TopUpResult> {
    throwIfFundingAborted(options.signal);
    const { mintUrl, baseUrl, amount, token: apiKey } = options;

    // Re-checked here because a queued or retried batch can reach this point
    // after the key was quarantined by a concurrent refund.
    const refundPending = this._refundPendingTopUp(baseUrl, apiKey);
    if (refundPending) return refundPending;
    this.assertNoUnresolvedTopUp(baseUrl);

    let cashuToken: string | null = null;
    let offlineRef: OfflineTokenRef | undefined;
    let dispatchPossible = false;
    let requestId: string | undefined;

    try {
      const now = Date.now();
      const rateLimited = [...(rateLimitedMints.get(this.walletAdapter) ?? [])]
        .filter(([key, until]) => until > now && key.startsWith(`${baseUrl}|`))
        .map(([key]) => key.slice(baseUrl.length + 1))
        .filter((mint) => !excludeMints.includes(mint));
      const tokenResult = await this.createProviderToken({
        mintUrl,
        baseUrl,
        amount,
        excludeMints: [...excludeMints, ...rateLimited],
        signal: options.signal,
        maxDepositSats: options.maxDepositSats,
      }, true);

      if (!tokenResult.success || !tokenResult.token) {
        return {
          success: false,
          message: tokenResult.error || "Unable to create top up token",
          providerMintsShort: tokenResult.providerMintsShort,
          providerBaseUrl: tokenResult.providerBaseUrl,
          acceptedMints: tokenResult.acceptedMints,
          required: tokenResult.requiredAmount,
          available: tokenResult.availableBalance,
          maxMintBalance: tokenResult.maxMintBalance,
          maxMintUrl: tokenResult.maxMintUrl,
        };
      }

      cashuToken = tokenResult.token;
      offlineRef = tokenResult.offline;
      // The wallet no longer holds these proofs. Store the token until the
      // outcome is known, so a refund sweep can still recover it when both the
      // top-up and the direct recovery below fail.
      this.storageAdapter.addXcashuToken(baseUrl, cashuToken, offlineRef);
      this._setTopUpState(baseUrl, cashuToken, "pending");
      await this.storageAdapter.flush?.();
      this._forgetDurableTopUpState(baseUrl, cashuToken, "pending");

      dispatchPossible = true;
      const topUpResult = await this._postTopUp(baseUrl, apiKey, cashuToken);
      requestId = topUpResult.requestId;
      this.logger.log("topUpResult:", topUpResult);

      if (!topUpResult.success) {
        // If the cashu token sent for topup was already spent, there's no
        // point trying to receive it back — it's permanently gone.
        const canRecover =
          topUpResult.parsedError?.type !== CoreErrorType.TOKEN_ALREADY_SPENT;
        const recovery = canRecover
          ? await this._recoverFailedTopUp(cashuToken, offlineRef)
          : "delivered";
        const recoveredToken = recovery === "recovered";
        if (recovery === "unresolved") {
          throw new ProviderTopUpUnresolvedError(baseUrl, requestId, topUpResult.parsedError);
        }
        if (!canRecover) {
          // The provider says the proofs are gone: settle a no-swap operation
          // behind them and stop tracking the token.
          await this.cashuSpender.settleOfflineSend(offlineRef);
          this.logger.warn(
            `topUp: cashu token already spent for ${baseUrl}; skipping recovery`
          );
          await this._clearSettledTopUp(baseUrl, cashuToken, requestId);
        } else if (recovery === "delivered" && offlineRef) {
          // The proofs are gone but the provider may still owe the credit.
          // Keep the record claimable without blocking the next deposit.
          await this._keepDeliveredOfflineToken(baseUrl, cashuToken);
        } else {
          await this._clearSettledTopUp(baseUrl, cashuToken, requestId);
        }
        cashuToken = null;

        if (
          tokenResult.selectedMintUrl &&
          topUpResult.parsedError?.type === CoreErrorType.MINT_RATE_LIMITED
        ) {
          const skip = rateLimitedMints.get(this.walletAdapter) ?? new Map();
          const skipMs = topUpResult.retryAfterSeconds ? topUpResult.retryAfterSeconds * 1000 : RATE_LIMITED_MINT_SKIP_MS;
          skip.set(`${baseUrl}|${tokenResult.selectedMintUrl}`, Date.now() + skipMs);
          rateLimitedMints.set(this.walletAdapter, skip);
        }

        // A foreign-mint swap failure / untrusted source mint can be retried
        // against the same provider with another mint it advertises only after
        // the failed token has been successfully recovered. The recovery gate
        // is deliberate: a failed recovery means the token's fate is unknown
        // (the proofs may still be in flight), so spending a second token
        // could double-charge, even with a different provider. Keep the
        // exclusion local to this topup operation; fee/amount and unknown mint
        // errors do not qualify.
        if (
          recoveredToken &&
          tokenResult.selectedMintUrl &&
          topUpResult.parsedError &&
          shouldFailoverToAnotherMint(topUpResult.parsedError) &&
          !excludeMints.includes(tokenResult.selectedMintUrl)
        ) {
          this.logger.warn(
            `topUp: mint ${tokenResult.selectedMintUrl} failed for ${baseUrl}; retrying with another supported mint`
          );
          return this._topUpImpl(options, [
            ...excludeMints,
            tokenResult.selectedMintUrl,
          ]);
        }

        return {
          success: false,
          message: topUpResult.error || "Top up failed",
          requestId,
          recoveredToken,
          parsedError: topUpResult.parsedError,
        };
      }

      // The provider accepted the token, so a no-swap operation is delivered.
      await this.cashuSpender.settleOfflineSend(offlineRef);
      await this._clearSettledTopUp(baseUrl, cashuToken, requestId);
      return {
        success: true,
        toppedUpAmount: tokenResult.amountSpent ?? Math.ceil(amount),
        requestId,
        ...(tokenResult.mode ? { mode: tokenResult.mode } : {}),
      };
    } catch (error) {
      if (error instanceof ProviderTopUpUnresolvedError) throw error;
      if (!cashuToken && (error as Error)?.name === "AbortError") throw error;
      this.logger.log(`topup error for ${baseUrl}: ${error}`);
      if (cashuToken) {
        const recovery = await this._recoverFailedTopUp(cashuToken, offlineRef);
        if (recovery === "delivered" && offlineRef) {
          await this._keepDeliveredOfflineToken(baseUrl, cashuToken);
          cashuToken = null;
        } else if (recovery === "recovered") {
          await this._clearSettledTopUp(baseUrl, cashuToken, requestId, dispatchPossible && !(error instanceof ProviderPrewriteError));
        } else if (dispatchPossible && !(error instanceof ProviderPrewriteError)) {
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

      if (error instanceof ProviderPrewriteError) throw error;
      return this._handleTopUpError(error, mintUrl, requestId);
    }
  }

  async createProviderToken(
    options: CreateProviderTokenOptions,
    forTopUp = false
  ): Promise<ProviderTokenResult> {
    return runWalletSend(this.walletAdapter, () => {
      throwIfFundingAborted(options.signal);
      return this._createProviderToken(options, forTopUp);
    });
  }

  private async _createProviderToken(
    options: CreateProviderTokenOptions,
    forTopUp: boolean
  ): Promise<ProviderTokenResult> {
    const {
      mintUrl,
      baseUrl,
      amount,
      retryCount = 0,
      excludeMints = [],
      p2pkPubkey,
    } = options;

    throwIfFundingAborted(options.signal);
    const adjustedAmount = Math.ceil(amount);
    // Check the merged, rounded total here before refund/recovery side effects
    // or a wallet send. Every mint candidate receives this exact amount.
    const capError = depositCapError(adjustedAmount, options.maxDepositSats);
    if (capError) return { success: false, error: capError };
    this.logger.log(`createProviderToken: baseUrl=${baseUrl} mintUrl=${mintUrl} amount=${amount} adjustedAmount=${adjustedAmount} retryCount=${retryCount}`);
    if (!adjustedAmount || isNaN(adjustedAmount)) {
      this.logger.error(`createProviderToken: invalid amount=${amount}`);
      return { success: false, error: "Invalid top up amount" };
    }

    // Clear the timed-out set on a fresh (top-level) call so that providers
    // that were unreachable during a previous createProviderToken run get a
    // fresh chance.
    if (retryCount === 0) this._refundTimedOutProviders.clear();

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

    if (
      totalMintBalance < adjustedAmount &&
      totalMintBalance + refundableProviderBalance >= adjustedAmount &&
      retryCount < 3
    ) {
      const canFund = async () => {
        throwIfFundingAborted(options.signal);
        return (
          this._selectCandidateMints({
            balances: await this.walletAdapter.getBalances(),
            units: this.walletAdapter.getMintUnits(),
            amount: adjustedAmount,
            preferredMintUrl: mintUrl,
            excludeMints,
            allowedMints: supportedMintsOnly ? providerMints : undefined,
          }).length > 0
        );
      };
      await this._refundOtherProvidersForTopUp(
        baseUrl,
        mintUrl,
        retryCount,
        canFund,
        options.signal
      );
      return this._createProviderToken({
        ...options,
        retryCount: retryCount + 1,
      }, forTopUp);
    }

    if (totalMintBalance < adjustedAmount) {
      const error = new InsufficientBalanceError(
        adjustedAmount,
        totalMintBalance,
        totalMintBalance,
        Object.entries(balanceState.mintBalances).reduce(
          (max, [url, balance]) =>
            balance > max.balance ? { url, balance } : max,
          { url: "", balance: 0 }
        ).url
      );
      this.logger.error(`createProviderToken: insufficient balance required=${adjustedAmount} available=${totalMintBalance}`);
      return { success: false, error: error.message };
    }

    const requiredAmount = adjustedAmount;

    // A no-swap token is worth whole proofs, so its face value can exceed the
    // request. The SDK only risks that while the worst case (3x) stays under
    // half of the largest mint balance; above that the spend swaps for the
    // exact amount and the overpay never happens.
    const offlinePolicy =
      options.offline ??
      offlineSendPolicyFor(
        requiredAmount,
        Object.values(balanceState.mintBalances).reduce(
          (max, balance) => (balance > max ? balance : max),
          0
        )
      );

    let candidates = this._selectCandidateMints({
      balances,
      units,
      amount: requiredAmount,
      preferredMintUrl: mintUrl,
      excludeMints,
      allowedMints: supportedMintsOnly ? providerMints : undefined,
    });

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
        } else if (balanceInSats > fundedOutsideBalance) {
          fundedOutsideBalance = balanceInSats;
        }
      }

      // A funded mint outside the provider's advertised set that could cover
      // the request means this is a provider-mint shortfall, not wallet
      // exhaustion: another provider may accept that mint.
      const providerMintsShort =
        supportedMintsOnly && fundedOutsideBalance >= requiredAmount;

      if (providerMintsShort) {
        this.logger.error(
          `createProviderToken: no mint accepted by provider required=${requiredAmount} baseUrl=${baseUrl} accepted=[${providerMints.join(", ")}] fundedOutside=${fundedOutsideBalance} acceptableMax=${acceptableMaxBalance}`
        );
        const error = new ProviderMintBalanceError(
          requiredAmount,
          totalMintBalance,
          baseUrl,
          providerMints,
          acceptableMaxBalance,
          acceptableMaxMintUrl
        );
        return {
          success: false,
          error: error.message,
          providerMintsShort: true,
          providerBaseUrl: baseUrl,
          acceptedMints: providerMints,
          requiredAmount,
          availableBalance: totalMintBalance,
          maxMintBalance: acceptableMaxBalance,
          maxMintUrl: acceptableMaxMintUrl,
        };
      }

      this.logger.error(`createProviderToken: no candidate mints required=${requiredAmount} totalMint=${totalMintBalance} maxBalance=${maxBalance} maxMint=${maxMintUrl}`);
      const error = new InsufficientBalanceError(
        adjustedAmount,
        totalMintBalance,
        maxBalance,
        maxMintUrl
      );

      return { success: false, error: error.message };
    }

    let lastError: string | undefined;
    for (const candidateMint of candidates) {
      throwIfFundingAborted(options.signal);
      try {
        this.logger.log(`createProviderToken: attempting mint=${candidateMint} amount=${requiredAmount}`);
        const offline = await this._sendOfflineToken({
          walletAdapter: this.walletAdapter,
          mintUrl: candidateMint,
          amount: requiredAmount,
          policy: offlinePolicy,
          ...(p2pkPubkey ? { p2pkPubkey } : {}),
          ...(units[candidateMint] ? { unit: units[candidateMint] } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
          logger: this.logger,
        }, { baseUrl, forTopUp });
        if (offline) {
          this.logger.log(
            `createProviderToken: ${offline.mode} success from mint=${candidateMint} requested=${requiredAmount} actual=${offline.amount}`
          );
          const ref = offlineRefOf(offline);
          return {
            success: true,
            token: offline.token,
            selectedMintUrl: candidateMint,
            amountSpent: offline.amount,
            requestedAmount: requiredAmount,
            mode: offline.mode,
            ...(ref ? { offline: ref } : {}),
          };
        }
        const token = await this.walletAdapter.sendToken(
          candidateMint,
          requiredAmount,
          p2pkPubkey,
          async (sentToken) => {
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
          requestedAmount: requiredAmount,
          mode: "online",
        };
      } catch (error) {
        // Only the adapter's explicit pre-send cancellation is retryable for
        // surviving batch callers. An in-flight send failure stays a failure.
        if (options.signal?.aborted && (error as Error)?.name === "AbortError") throw error;
        const errorMsg = error instanceof Error ? error.message : String(error);
        this.logger.error(`createProviderToken: mint=${candidateMint} failed: ${errorMsg}`);
        if (error instanceof Error) {
          lastError = errorMsg;

          if (isNetworkErrorMessage(error.message)) {
            this.logger.warn(`createProviderToken: network error from ${candidateMint}, trying next mint...`);
            continue;
          }
        }

        return {
          success: false,
          error: lastError || "Failed to create top up token",
        };
      }
    }

    this.logger.error(`createProviderToken: all candidate mints exhausted lastError=${lastError}`);
    return {
      success: false,
      error:
        lastError || "All candidate mints failed while creating top up token",
    };
  }

  /**
   * Create a spend's token without a swap when the wallet supports it and the
   * policy allows the overpay. Registers the recovery owner before the token
   * is handed back, the same way the swap path's `persistToken` does.
   */
  /**
   * Keep a delivered no-swap token claimable by a refund sweep without marking
   * it as an unresolved deposit (the proofs are provably gone, so the next
   * deposit cannot double-spend them).
   */
  private async _keepDeliveredOfflineToken(
    baseUrl: string,
    token: string
  ): Promise<void> {
    try {
      this._setTopUpState(baseUrl, token, "unsent");
      await this.storageAdapter.flush?.();
      this._forgetDurableTopUpState(baseUrl, token, "unsent");
    } catch (error) {
      this.logger.error(
        "topUp: could not record a delivered no-swap token for refund",
        error
      );
    }
  }

  private async _sendOfflineToken(
    attempt: OfflineSendAttempt,
    options: { baseUrl: string; forTopUp: boolean }
  ): Promise<OfflineSendOutcome | null> {
    const outcome = await tryOfflineSend(attempt);
    if (!outcome) return null;

    const ref = offlineRefOf(outcome);
    this.storageAdapter.addXcashuToken(options.baseUrl, outcome.token, ref);
    try {
      if (options.forTopUp) this._setTopUpState(options.baseUrl, outcome.token, "unsent");
      await this.storageAdapter.flush?.();
      if (options.forTopUp) this._forgetDurableTopUpState(options.baseUrl, outcome.token, "unsent");
    } catch (error) {
      // The token is real and the wallet still owns whatever backs it, so keep
      // it and its in-memory record instead of failing the spend and losing it.
      this.logger.error(
        "createProviderToken: could not persist the no-swap token; keeping it in memory",
        error
      );
      if (options.forTopUp) this._rememberTopUpState(options.baseUrl, outcome.token);
    }
    return outcome;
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
    signal?: AbortSignal
  ): Promise<void> {
    const apiKeyDistribution = this.storageAdapter.getApiKeyDistribution();

    // If retryCount >= 2, force refund even if API keys were used recently
    const forceRefund = retryCount >= 2;

    // Build full candidate list sorted by lastUsed, oldest first.
    // This way providers outside the 5-min window are tried first (natural
    // refund succeeds), and if we must force-refund, we target the oldest
    // (closest to expiring) locked providers first.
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
      .filter((c) => c.key != null && !this._refundTimedOutProviders.has(c.baseUrl))
      .sort((a, b) => a.lastUsed - b.lastUsed); // oldest first

    throwIfFundingAborted(signal);
    if (candidates.length === 0) return;

    if (forceRefund) {
      // Sequential: refund one at a time until we have enough liquid balance
      // for the target provider, so we only force-refund as few providers as
      // necessary.
      //
      // NOTE: refundApiKey() already calls removeApiKey() on success, so we
      // don't need to update the balance here — the key is gone.
      for (const candidate of candidates) {
        throwIfFundingAborted(signal);
        try {
          const refundResult = await this.refundApiKey({
            mintUrl,
            baseUrl: candidate.baseUrl,
            apiKey: candidate.key!,
            forceRefund: true,
          });
          if (!refundResult.success && refundResult.message?.includes("timed out")) {
            this._refundTimedOutProviders.add(candidate.baseUrl);
          }
        } catch (error) {
          if (!(error instanceof ProviderPrewriteError)) throw error;
          // A blocked refund belongs to this donor, not to the provider being funded.
          this._refundTimedOutProviders.add(candidate.baseUrl);
        }

        // Check whether the top-up can be paid now, from any mint this
        // provider accepts — not just the preferred one, and never counting
        // the target key's own sats, which cannot pay for its own top-up.
        if (await canFund()) {
          this.logger.log(
            "_refundOtherProvidersForTopUp: the top-up can be paid now, stopping early"
          );
          return;
        }
      }
    } else {
      // Non-force: try all in parallel (existing behavior, now sorted by
      // lastUsed for determinism). Providers outside the 5-min window will
      // succeed and be cleaned up by refundApiKey; recently-used ones are
      // skipped without side effects.
      const results = await Promise.allSettled(
        candidates.map((candidate) =>
          this.refundApiKey({
            mintUrl,
            baseUrl: candidate.baseUrl,
            apiKey: candidate.key!,
            forceRefund: false,
          })
        )
      );

      // Track which providers timed out so we skip them on subsequent retry
      // rounds.
      results.forEach((r, i) => {
        if (
          (r.status === "fulfilled" && !r.value.success && r.value.message?.includes("timed out")) ||
          (r.status === "rejected" && r.reason instanceof ProviderPrewriteError)
        ) {
          this._refundTimedOutProviders.add(candidates[i].baseUrl);
        }
      });
    }
  }

  /**
   * Post topup request to provider API
   */
  private async _postTopUp(
    baseUrl: string,
    storedToken: string,
    cashuToken: string
  ): Promise<{
    success: boolean;
    requestId?: string;
    error?: string;
    parsedError?: ParsedCoreError;
    retryAfterSeconds?: number;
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
        });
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
          retryAfterSeconds: Number(response.headers.get("retry-after")) || undefined,
        };
      }

      return { success: true, requestId };
    } catch (error) {
      if (error instanceof ProviderPrewriteError) throw error;
      this.logger.error("_postTopUp fetch error", error);

      if (error instanceof Error) return { success: false, requestId, error: error.message };

      return {
        success: false,
        error: "Unknown error occurred during top up request",
      };
    }
  }

  /**
   * Attempt to receive token back after failed top up
   */
  /**
   * Bring a failed top-up token back into the wallet.
   *
   * `recovered` — the value is back; the caller may clear its record.
   * `delivered` — a no-swap token's proofs provably left the wallet, so the
   *   value is with the provider. The record stays (a refund sweep can still
   *   claim it) but nothing is uncertain, so funding is not blocked.
   * `unresolved` — the token's fate is unknown; the caller must not spend
   *   another one.
   */
  private async _recoverFailedTopUp(
    cashuToken: string,
    offline?: OfflineTokenRef
  ): Promise<"recovered" | "delivered" | "unresolved"> {
    try {
      const result = await this.cashuSpender.recoverOutgoingToken(cashuToken, offline);
      if (result.success) return "recovered";
      if (offline && /already spent/i.test(result.message ?? "")) {
        return "delivered";
      }
      this.logger.warn(
        `_recoverFailedTopUp: receive failed: ${result.message ?? "unknown error"}`
      );
      // The pre-POST xcashu record owns recovery for this token.
      return "unresolved";
    } catch (error) {
      this.logger.error("_recoverFailedTopUp: failed to recover token", error);
      // Keep the existing xcashu record; do not create a second recovery owner.
      return "unresolved";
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
    baseUrl: string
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
  }> {
    // Taken before the request goes out, so a read issued later always wins
    // even when it settles first.
    const readSeq = stampBalanceRead();
    try {
      const { response, responseBody } = await withWalletDeadline(10_000,
        async (signal) => {
          const response = await this.fetchWallet(baseUrl, `${walletEndpointBaseUrl(baseUrl)}v1/wallet/info`, {
            headers: {
              Authorization: `Bearer ${token}`,
            },
            signal,
          });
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
        };
      }
    } catch (error) {
      if (error instanceof ProviderPrewriteError) throw error;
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
