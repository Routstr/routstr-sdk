/**
 * Interfaces for the Routstr SDK wallet abstraction layer
 * These interfaces allow the SDK to be framework-agnostic
 */

import type { Message, TransactionHistory } from "../core/types";
import type { ProviderInfo } from "../core/types";
import type { DiscoveryAdapter } from "../discovery/interfaces";
export { ProviderInfo };

/**
 * Outcome of a BOLT11 melt (NUT-05). Settlement is the quote's `PAID` state,
 * not the preimage: NUT-05 makes `payment_preimage` nullable, so an absent
 * preimage is a missing receipt, not evidence the invoice went unpaid.
 * `pending` covers a `PENDING` quote or an unresolved outcome, including
 * unconfirmed release of reserved proofs. Do not treat it as success or retry.
 */
export type Bolt11PaymentResult =
  | {
      /** The mint reported the quote `PAID`. Settled; never re-pay. */
      state: "paid";
      /** The mint actually charged, even when the call did not pin one. */
      mintUrl: string;
      /** NUT-05 melt quote id. */
      quoteId: string;
      /** Melted amount, in `unit`. */
      amount: number;
      /** Unit of `amount`, `feePaid` and `changeAmount`. */
      unit: "sat" | "msat";
      /** Effective fee in `unit`: inputs spent minus amount minus change. */
      feePaid?: number;
      /** NUT-08 change returned, in `unit`. */
      changeAmount?: number;
      /** Payment preimage when the mint supplies one; absence is not failure. */
      preimage?: string;
      /** Wallet-side operation id, for polling. */
      operationId?: string;
    }
  | {
      /** Quote `PENDING` or outcome unresolved. */
      state: "pending";
      /** The mint handling the payment attempt. */
      mintUrl: string;
      /** Melt quote id, if one arrived before the response was lost. */
      quoteId?: string;
      /** Wallet-side operation id, for polling. */
      operationId?: string;
    }
  | {
      /** Quote ended `UNPAID` and proofs were reclaimed; no sats moved. */
      state: "failed";
      /** The mint that refused or expired the quote. */
      mintUrl?: string;
      /** Melt quote id, when one was created. */
      quoteId?: string;
      /** Wallet-side operation id, for logs. */
      operationId?: string;
      /** Mint- or wallet-reported reason, for logs. */
      reason?: string;
    };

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
   * Decode the token with the wallet's keysets and check each proof with the mint (NUT-07).
   * Return only the secrets the mint reports as SPENT. Throw if the check fails
   * or the response is incomplete; an empty set means no proofs were reported spent.
   */
  checkTokenProofsSpent?(
    mintUrl: string,
    token: string,
  ): Promise<ReadonlySet<string>>;

  /**
   * Pay a BOLT11 invoice from this wallet's mint as a Cashu melt (NUT-05).
   * Funds a provider key over Lightning; not used for ordinary spending.
   *
   * One attempt: no retries, no automatic top-up. Cost is at least the invoice
   * amount plus `fee_reserve` plus input fees; NUT-08 change returns the unused
   * reserve, so report the effective fee as `feePaid` in the quote's unit.
   * `maxFee` refuses a quote whose reserve exceeds it, before anything melts.
   * If `expectedAmountSats` is set, refuse a prepared quote whose actual
   * amount (converted to sats) differs, before executing the melt.
   *
   * Melt from `options.mintUrl` or `getActiveMintUrl()`, and throw
   * `"No trusted mint available for Lightning payment"` when neither exists.
   * The invoice's own mint is irrelevant: the node may settle from any of its
   * mints or its own Lightning node.
   *
   * Return `paid` when the mint reports the quote `PAID` (`preimage` only when
   * supplied), `pending` for a `PENDING` quote or unknown outcome, and
   * `failed` when the quote ends `UNPAID` and the proofs are reclaimed. Throw
   * only for pre-execution refusals with no unresolved proof reservations;
   * if release of reserved proofs is unconfirmed, return `pending` instead.
   *
   * Optional: absence means Lightning funding is unavailable to this adapter.
   */
  sendBolt11?(
    invoice: string,
    options?: { mintUrl?: string; maxFee?: number; expectedAmountSats?: number },
  ): Promise<Bolt11PaymentResult>;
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

/** Recovery only. Never dispatch a payment from a stored invoice, even without a marker. */
export interface LightningInvoiceEntry {
  baseUrl: string;
  purpose: "create" | "topup";
  invoiceId: string;
  bolt11: string;
  amountSats: number;
  paymentHash: string;
  /** Provider invoice expiry, unix seconds (the provider's `expires_at`). */
  expiresAt: number;
  /** Local creation time, milliseconds (`Date.now()`). */
  createdAt: number;
  /** Set before dispatch or when a legacy invoice is found paid or settling. */
  paymentPendingAt?: number;
  /** SHA-256 hex of the canonical `sk-` key a `topup` invoice credits.
   *  Absent for `create` invoices and legacy records. */
  targetKeyFingerprint?: string;
  quoteId?: string;
  operationId?: string;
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

  // ========== Lightning Funding Invoices (multiple per baseUrl) ==========

  /** Get all stored Lightning funding invoice records grouped by provider. */
  getLightningInvoices?(): Record<string, LightningInvoiceEntry[]>;

  /** Get Lightning funding invoice records for a provider. */
  getLightningInvoicesForBaseUrl?(baseUrl: string): LightningInvoiceEntry[];

  /** Add an invoice record, upserting by `invoiceId` for the same provider. */
  addLightningInvoice?(baseUrl: string, entry: LightningInvoiceEntry): void;

  /** Patch a recovery record, e.g. to attach `quoteId` / `operationId` after dispatch. */
  updateLightningInvoice?(
    baseUrl: string,
    invoiceId: string,
    patch: Partial<LightningInvoiceEntry>
  ): void;

  /** Remove an invoice record after settlement, definitive failure or expiry. */
  removeLightningInvoice?(baseUrl: string, invoiceId: string): void;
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
