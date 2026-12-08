/**
 * Interfaces for the Routstr SDK wallet abstraction layer
 * These interfaces allow the SDK to be framework-agnostic
 */

import type { Message, TransactionHistory } from "../core/types";
import type { ProviderInfo } from "../core/types";
import type { DiscoveryAdapter } from "../discovery/interfaces";
export { ProviderInfo };

/**
 * WalletAdapter - Abstracts wallet operations (NIP-60 or legacy)
 * The React app implements this using its hooks
 */
export interface WalletAdapter {
  /** Get balances for all mints (mintUrl -> balance in sats) */
  getBalances(): Promise<Record<string, number>>;

  /** Get unit type for each mint (mintUrl -> 'sat' | 'msat') */
  getMintUnits(): Record<string, "sat" | "msat">;

  /** Get the currently active mint URL */
  getActiveMintUrl(): string | null;

  /**
   * Create and send a cashu token from a mint
   * @param mintUrl The mint URL to send from
   * @param amount Amount in sats
   * @param p2pkPubkey Optional P2PK public key
   * @param persistToken Stores the token in the SDK. Await it before dropping
   *   the wallet's own copy of the sent proofs; keep that copy if it rejects.
   * @returns Encoded cashu token string
   */
  sendToken(
    mintUrl: string,
    amount: number,
    p2pkPubkey?: string,
    persistToken?: (token: string) => Promise<void>,
    /** Check after wallet recovery/queue waits, before starting a send. */
    signal?: AbortSignal
  ): Promise<string>;

  /**
   * Receive/store a cashu token
   * Handles both NIP-60 and legacy storage internally
   * @param token Encoded cashu token string
   * @returns Result with success flag and amount received
   */
  receiveToken(token: string): Promise<{
    success: boolean;
    amount: number;
    unit: "sat" | "msat";
    message?: string;
  }>;

  /**
   * Ask the mint which proofs of this encoded token it reports as SPENT.
   *
   * Recovery uses this to decide whether a top-up whose reclaim failed can
   * never be reclaimed again. It is the only acceptable source for that
   * decision: a swap error string is not evidence, and neither is a balance
   * delta on the provider key.
   *
   * The hook takes the **token**, not decoded proofs, because a valid token may
   * carry a short v2 keyset id that cannot be resolved without the mint's own
   * keyset list — which is wallet state, not SDK state. Decode with the
   * wallet's keysets (`wallet.decodeToken()` in cashu-ts), then check states.
   *
   * Contract:
   * - return a secret only when the mint explicitly answered SPENT for it.
   *   UNSPENT, PENDING, and missing answers must all be omitted.
   * - throw when the answer is incomplete or untrustworthy (mint unreachable,
   *   timeout, malformed response, unknown keyset) so the caller can log it.
   *   Returning nothing is also safe — it never clears a row — but it hides a
   *   mint that cannot answer.
   * - never infer a state from local wallet bookkeeping or a swap error string.
   *
   * The SDK checks the answer against every proof secret it reads from the
   * token offline, so a partial answer cannot clear a row.
   *
   * Optional: without it, recovery keeps the guard instead of clearing it.
   */
  checkTokenProofsSpent?(
    mintUrl: string,
    token: string,
  ): Promise<ReadonlySet<string>>;
}

/**
 * StorageAdapter - Abstracts local storage operations
 * Separates token storage from wallet operations
 */
export interface ApiKeyEntry {
  baseUrl: string;
  key: string;
  /** Provider-reported **available** sats (core's `total_balance`: already
   *  net of funds held for in-flight requests). Do not subtract `reserved`. */
  balance: number;
  /** Last known reserved balance in sats, diagnostics only — it is already
   *  reflected in `balance`. Optional for compatibility with existing custom
   *  storage adapters and records created before this field. */
  reserved?: number;
  lastUsed: number | null;
  /**
   * When a refund claim for this key was started but its outcome is unknown
   * (timeout, lost response, server error, an in-flight claim).
   *
   * While set, the key must not be funded again. A refund can pay out a token
   * that the node re-serves only while the key's balance is zero; a top-up
   * makes a later refund claim the new deposit instead, stranding the earlier
   * payout until the node's sweep. Removing the key is equally unsafe: the
   * node ties the persisted payout to it. Clear the marker only when the claim
   * is resolved (token received) or the node proves nothing is owed.
   *
   * Optional for compatibility with existing custom storage adapters and
   * records created before this field.
   */
  refundPendingAt?: number;
}

export interface ChildKeyEntry {
  parentBaseUrl: string;
  childKey: string;
  balance: number;
  balanceLimit?: number;
  validityDate?: number;
  createdAt: number;
}

export type TopUpRecoveryState = "unsent" | "pending" | "settled_cleanup_pending";

export interface XCashuTokenEntry {
  baseUrl: string;
  token: string;
  createdAt: number;
  tryCount: number;
  /** Top-up recovery state; absent on legacy X-Cashu claims and bootstrap handovers. */
  topUpState?: TopUpRecoveryState;
  /** @deprecated Compatibility for old persisted rows and storage adapters. */
  topUpPending?: true;
}

export interface RecoveryCredential {
  /** `"xcashu"` only appears in records persisted before that mode was
   *  removed; new credentials are always `"apikeys"`. */
  mode: "xcashu" | "apikeys";
  baseUrl: string;
  token: string;
}

export interface CachedReceiveToken {
  token: string;
  amount: number;
  unit: "sat" | "msat";
  createdAt: number;
  /** Credentials to remove if these proofs are received, even after restart. */
  cleanup?: RecoveryCredential[];
  /** Wallet receive finished; only credential cleanup may remain. */
  received?: true;
}

export type CachedReceiveTokenWrite = Omit<CachedReceiveToken, "createdAt"> & { createdAt?: number };

export interface StorageAdapter {
  /** Wait for API key and token writes to reach storage; rejects if one failed. */
  flush?(): Promise<void>;

  /** Replace the API key for a provider in one write. */
  replaceApiKey?(baseUrl: string, key: string): void;

  /** Save provider info to cache */
  saveProviderInfo(baseUrl: string, info: ProviderInfo): void;

  /** Get cached provider info */
  getProviderInfo(baseUrl: string): ProviderInfo | null;

  // ========== API Keys (for apikeys mode) ==========

  /** Get stored API key entry for a provider */
  getApiKey(baseUrl: string): ApiKeyEntry | null;

  /** Store API key for a provider */
  setApiKey(baseUrl: string, key: string): void;

  /** Update balance snapshots for an existing stored API key (based on a
   *  provider response). When `reserved` is omitted, preserve the previous
   *  reserved snapshot for backward compatibility. Does NOT touch `lastUsed`
   *  — call `touchApiKeyLastUsed()` separately when the key was used. */
  updateApiKeyBalance(
    baseUrl: string,
    balance: number,
    reserved?: number
  ): void;

  /** Mark an API key as recently used (sets `lastUsed = Date.now()`)
   *  without changing its balance.  Used for rate-limiting refund retries. */
  touchApiKeyLastUsed(baseUrl: string): void;

  /** Remove API key for a provider */
  removeApiKey(baseUrl: string): void;

  /** Record that a refund claim for `key` started but its outcome is unknown.
   *  Identity-guarded: does nothing when the stored key is no longer `key`. */
  markApiKeyRefundPending?(baseUrl: string, key: string): void;

  /** Clear the unresolved-refund marker for `key`. Identity-guarded. */
  clearApiKeyRefundPending?(baseUrl: string, key: string): void;

  /** Get all stored API keys */
  getAllApiKeys(): ApiKeyEntry[];

  /** Get stored API-key snapshots grouped by provider. `amount` is the
   *  provider-reported **available** sats, i.e. already net of funds it holds
   *  for in-flight requests; `reserved` is the last known reserved sats for
   *  diagnostics and defaults to zero. Do not subtract it from `amount`. */
  getApiKeyDistribution(): Array<{
    baseUrl: string;
    amount: number;
    reserved?: number;
  }>;

  // ========== Child Keys (for apikeys mode) ==========

  /** Get stored child key for a parent provider */
  getChildKey(parentBaseUrl: string): ChildKeyEntry | null;

  /** Store a child key for a parent provider */
  setChildKey(
    parentBaseUrl: string,
    childKey: string,
    balance?: number,
    validityDate?: number,
    balanceLimit?: number
  ): void;

  /** Update balance for an existing child key */
  updateChildKeyBalance(parentBaseUrl: string, balance: number): void;

  /** Remove child key for a parent provider */
  removeChildKey(parentBaseUrl: string): void;

  /** Get all stored child keys */
  getAllChildKeys(): ChildKeyEntry[];

  /** Get tokens preserved for wallet recovery. */
  getCachedReceiveTokens(): CachedReceiveToken[];

  /** Set cached receive tokens */
  setCachedReceiveTokens(tokens: CachedReceiveTokenWrite[]): void;

  // ========== XCashu Tokens (multiple tokens per baseUrl) ==========

  /** Get all stored xcashu tokens */
  getXcashuTokens(): Record<string, XCashuTokenEntry[]>;

  /** Get xcashu tokens for a specific baseUrl */
  getXcashuTokensForBaseUrl(baseUrl: string): XCashuTokenEntry[];

  /** Add an xcashu token for a baseUrl */
  addXcashuToken(baseUrl: string, token: string): void;

  /** Persist the recovery state of an existing outgoing top-up token. */
  setXcashuTopUpState?(baseUrl: string, token: string, state: TopUpRecoveryState): void;

  /** @deprecated Implement setXcashuTopUpState for durable recovery classification. */
  setXcashuTopUpPending?(baseUrl: string, token: string, pending: boolean): void;

  /** Remove an xcashu token */
  removeXcashuToken(baseUrl: string, token: string): void;

  /** Clear all xcashu tokens for a baseUrl */
  clearXcashuTokensForBaseUrl(baseUrl: string): void;

  /** Update try count for a specific token */
  updateXcashuTokenTryCount(token: string, tryCount: number): void;
}

/**
 * StreamingCallbacks - Callbacks for real-time updates during API calls
 * Used by RoutstrClient to communicate with the UI
 */
export interface StreamingCallbacks {
  /** Called when new content arrives from the stream */
  onStreamingUpdate: (content: string) => void;

  /** Called when thinking/reasoning content arrives */
  onThinkingUpdate: (content: string) => void;

  /** Called when a complete message should be appended */
  onMessageAppend: (message: Message) => void;

  /** Called when balance changes */
  onBalanceUpdate: (balance: number) => void;

  /** Called when a transaction is recorded */
  onTransactionUpdate: (transaction: TransactionHistory) => void;

  /** Called when a new token is created (amount in sats) */
  onTokenCreated?: (amount: number) => void;

  /** Called when payment processing starts/stops */
  onPaymentProcessing?: (isProcessing: boolean) => void;

  /** Called when sats spent on the last message is known */
  onLastMessageSatsUpdate?: (satsSpent: number, estimatedCosts: number) => void;

  /** Called after the response is finalized with the routstr request ID */
  onRequestId?: (requestId: string) => void;
}

/**
 * Options for creating a RoutstrClient
 */
export interface RoutstrClientOptions {
  /** Wallet adapter for cashu operations */
  walletAdapter: WalletAdapter;

  /** Storage adapter for token management */
  storageAdapter: StorageAdapter;

  /** Discovery adapter for provider/model data and failover logic */
  discoveryAdapter: DiscoveryAdapter;

  /** Nostr relay URLs (for future nostr-based features) */
  relayUrls?: string[];
}
