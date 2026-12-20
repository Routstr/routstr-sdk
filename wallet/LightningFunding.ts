import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import type { SdkLogger } from "../core/types";
import { consoleLogger } from "../core/types";
import type {
  Bolt11PaymentResult,
  LightningInvoiceEntry,
  StorageAdapter,
  WalletAdapter,
} from "./interfaces";
import type { LightningFetcher, LightningInvoice, LightningInvoiceStatus } from "./LightningPayments";
import { LightningPayments } from "./LightningPayments";
import { bolt11MatchesAmount, INVALID_BOLT11_AMOUNT } from "./bolt11Amount";
import { getBalanceInSats } from "./tokenUtils";
import { runWalletSend } from "./walletSendQueue";
import { isProviderPrewriteError } from "../client/ProviderFetch";
import {
  computeTopupSizing, validFeeCap,
  lightningFeeReserveSats,
  maxLightningInvoiceSats,
  type LightningSizingRequest,
} from "./topupSizing";

export type LightningFundingPurpose = "create" | "topup";

export type LightningFundingUnavailableReason =
  | "adapter-cannot-pay"
  | "no-active-mint"
  | "insufficient-balance"
  | "no-stored-key"
  | "key-already-stored"
  | "refund-pending";

export interface LightningFundingOptions {
  baseUrl: string;
  purpose: LightningFundingPurpose;
  /** Reconcile existing invoices only; never start a fresh payment. */
  recoveryOnly?: boolean;
  /** Exact invoice amount for manual funding or legacy callers. */
  amountSats?: number;
  /**
   * Automatic proportional sizing. When present, the invoice amount is sized
   * from the chosen mint's balance minus `maxFee`; ignored by recovery, which
   * confirms stored invoices using their own recorded amount.
   */
  sizing?: LightningSizingRequest;
  /**
   * Optional cap passed through to `sendBolt11`. When sizing is used and this
   * is omitted, a reserve/cap scaled to the invoice amount is derived instead
   * of a flat cap.
   */
  maxFee?: number;
  /**
   * Mint the melt must be paid from. Absent keeps the historical behaviour of
   * using the wallet's active mint. A pinned mint that cannot cover the invoice
   * plus `maxFee` is refused before any invoice is created, so a caller holding
   * a plan can fall back to its next leg without paying twice.
   */
  mintUrl?: string;
  /** Hard exclusions also apply to exact-amount payments without sizing. */
  excludeMints?: readonly string[];
  /** Optional per-call provider transport (Enclava attested fetch or guarded provider fetch). */
  fetcher?: LightningFetcher;
  /**
   * Checked before creating an invoice and before dispatching a melt. Abort
   * discards an unsent invoice but never interrupts a melt already in flight.
   */
  signal?: AbortSignal;
}

export type LightningFundingResult =
  | {
      /** Key stored (`create`) or balance refreshed (`topup`). */
      state: "funded";
      baseUrl: string;
      purpose: LightningFundingPurpose;
      /** WARNING: contains `bolt11` and `payment_hash`; treat as secrets, do not log. */
      invoice: LightningInvoice;
      /** The paid melt result when this call dispatched the melt that settled it. */
      payment?: Extract<Bolt11PaymentResult, { state: "paid" }>;
    }
  | {
      /** Invoice exists, but settlement is not confirmed yet. Never re-pay it. */
      state: "pending";
      baseUrl: string;
      purpose: LightningFundingPurpose;
      /** WARNING: contains `bolt11` and `payment_hash`; treat as secrets, do not log. */
      invoice: LightningInvoice;
      reason?: string;
    }
  | {
      /** Definitive refusal or a settled invoice that could not be accepted. */
      state: "failed";
      baseUrl: string;
      purpose: LightningFundingPurpose;
      /** WARNING: contains `bolt11` and `payment_hash`; treat as secrets, do not log. */
      invoice?: LightningInvoice;
      reason?: string;
      /** True when the invoice record was kept for a later retry/recovery. */
      recoverable?: boolean;
      /**
       * True when no invoice was created and no melt was dispatched: caller
       * abort, invalid request parameters, or a recovery-only probe with no
       * open invoice. Callers must not classify these as a failed funding
       * attempt or fail over on their account.
       */
      notAttempted?: true;
    }
  | {
      state: "unavailable";
      reason: LightningFundingUnavailableReason;
      baseUrl: string;
      purpose: LightningFundingPurpose;
    };

type PaidMelt = Extract<Bolt11PaymentResult, { state: "paid" }>;

type StatusLookup =
  | { ok: true; status: LightningInvoiceStatus }
  | { ok: false };

const normalizeBaseUrl = (baseUrl: string): string =>
  baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;

const entryToInvoice = (entry: LightningInvoiceEntry): LightningInvoice => ({
  invoice_id: entry.invoiceId,
  bolt11: entry.bolt11,
  amount_sats: entry.amountSats,
  expires_at: entry.expiresAt,
  payment_hash: entry.paymentHash,
});

const describeError = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  return "Unknown error";
};

/** Stable, non-reversible identity of the `sk-` key a top-up credits. */
const keyFingerprint = (key: string): string =>
  bytesToHex(sha256(utf8ToBytes(key)));

/** Terminal statuses the provider uses for an invoice that will never settle. */
const TERMINAL_UNPAID_STATUSES = new Set(["expired", "failed", "cancelled"]);

/**
 * Coordinates provider-key funding over Lightning when Cashu cannot fund the
 * provider. Creates a provider invoice, pays it once as a Cashu NUT-05 melt
 * through the wallet adapter, confirms settlement with the provider, then lets
 * the provider key be stored or its balance refreshed.
 *
 * Stored invoices are for recovery only, never for payment. They live in SDK
 * storage adapter so a restart can recover them; `paymentPendingAt` is written
 * (and flushed) before a melt is dispatched, so a recorded melt outcome is
 * never paid a second time. The provider is the settlement authority. A paid
 * invoice never overwrites a different stored provider key.
 *
 * Concurrent `fund()` calls for the same `(baseUrl, purpose)` on one
 * coordinator share one in-flight run. Separate coordinator instances are not
 * serialized; callers creating more than one instance need their own lock.
 *
 * No provider invoice id, BOLT11 or API key is logged.
 */
export class LightningFunding {
  private readonly logger: SdkLogger;
  /** In-process fallback when a custom storage adapter lacks invoice methods. */
  private readonly memoryInvoices = new Map<string, LightningInvoiceEntry[]>();
  /** Coalesces concurrent funding runs for the same provider and purpose. */
  private readonly inflightFunds = new Map<string, Promise<LightningFundingResult>>();

  constructor(
    private readonly walletAdapter: WalletAdapter,
    private readonly storageAdapter: StorageAdapter,
    private readonly payments: LightningPayments = new LightningPayments(),
    logger?: SdkLogger,
  ) {
    this.logger = (logger ?? consoleLogger).child("LightningFunding");
  }

  /** True when this provider/purpose has a dispatched melt awaiting confirmation. */
  hasOpenPendingInvoice(baseUrl: string, purpose: LightningFundingPurpose): boolean {
    return this.listEntries(baseUrl, purpose).some(
      (entry) => entry.paymentPendingAt !== undefined
    );
  }

  async fund(options: LightningFundingOptions): Promise<LightningFundingResult> {
    const { baseUrl, purpose, signal } = options;
    if (signal?.aborted) return this.aborted(baseUrl, purpose);

    const key = `${normalizeBaseUrl(baseUrl)}|${purpose}`;
    const existing = this.inflightFunds.get(key);
    if (existing) return existing;

    const run = this.fundInternal(options);
    this.inflightFunds.set(key, run);
    try {
      return await run;
    } finally {
      if (this.inflightFunds.get(key) === run) {
        this.inflightFunds.delete(key);
      }
    }
  }

  private async fundInternal(options: LightningFundingOptions): Promise<LightningFundingResult> {
    const { baseUrl, purpose, amountSats, sizing, maxFee, signal, fetcher } = options;

    if (signal?.aborted) {
      return this.aborted(baseUrl, purpose);
    }
    if (!validFeeCap(maxFee)) {
      return {
        state: "failed",
        baseUrl,
        purpose,
        reason: "maxFee must be a non-negative integer in sats",
        notAttempted: true,
      };
    }
    if (sizing === undefined && (!Number.isFinite(amountSats) || (amountSats as number) <= 0)) {
      return {
        state: "failed",
        baseUrl,
        purpose,
        reason: "amountSats or sizing is required",
        notAttempted: true,
      };
    }

    // Reconcile dispatched melts first, then legacy records in creation order.
    // Never prune unchecked duplicates: another invoice may also be settling.
    const entries = this.listEntries(baseUrl, purpose).sort((a, b) =>
      Number(a.paymentPendingAt === undefined) - Number(b.paymentPendingAt === undefined) ||
      a.createdAt - b.createdAt
    );
    for (const entry of entries) {
      const recovered = await this.recoverEntry(baseUrl, purpose, entry, fetcher);
      if (recovered) return recovered;
      if (signal?.aborted) return this.aborted(baseUrl, purpose);
    }

    if (options.recoveryOnly) {
      return { state: "failed", baseUrl, purpose, reason: "No open Lightning invoice", notAttempted: true };
    }
    // Recovery requires provider HTTP only, even after switching wallets.
    if (!this.walletAdapter.sendBolt11) {
      return this.unavailable(baseUrl, purpose, "adapter-cannot-pay");
    }

    const stored = this.storageAdapter.getApiKey(baseUrl);
    if (purpose === "create" && stored) {
      return this.unavailable(baseUrl, purpose, "key-already-stored");
    }
    if (purpose === "topup") {
      if (!stored?.key) return this.unavailable(baseUrl, purpose, "no-stored-key");
      // Never start new funding while a refund claim for this key is unresolved.
      if (stored.refundPendingAt !== undefined) {
        return this.unavailable(baseUrl, purpose, "refund-pending");
      }
    }

    const planned = await this.planPayer(options);
    if ("state" in planned) return planned;

    let lastFailure: Extract<LightningFundingResult, { state: "failed" }> | undefined;
    for (const attempt of planned.attempts) {
      if (signal?.aborted) return this.aborted(baseUrl, purpose);
      let invoice: LightningInvoice;
      try {
        invoice = await this.payments.createInvoice({
          baseUrl,
          amountSats: attempt.amountSats,
          purpose,
          apiKey: purpose === "topup" ? stored?.key : undefined,
          fetcher,
        });
      } catch (error) {
        this.logger.warn(`LightningFunding: invoice creation failed (purpose=${purpose})`);
        // Pre-write failures (e.g. Enclava attestation refusal) mean no byte was
        // written; preserve the typed error so routing/refund layers can
        // classify it instead of folding it into a generic funding failure.
        if (isProviderPrewriteError(error)) throw error;
        return {
          state: "failed",
          baseUrl,
          purpose,
          reason: describeError(error),
        };
      }

      const entry: LightningInvoiceEntry = {
        baseUrl: normalizeBaseUrl(baseUrl),
        purpose,
        invoiceId: invoice.invoice_id,
        bolt11: invoice.bolt11,
        amountSats: attempt.amountSats,
        paymentHash: invoice.payment_hash,
        expiresAt: invoice.expires_at,
        createdAt: Date.now(),
        ...(purpose === "topup" && stored?.key
          ? { targetKeyFingerprint: keyFingerprint(stored.key) }
          : {}),
      };
      const outcome = await this.payEntry(baseUrl, purpose, entry, {
        mintUrl: attempt.mintUrl,
        maxFee: attempt.maxFee,
        signal,
        fetcher,
      });
      if (outcome.retryNextMint) {
        lastFailure = outcome.result as Extract<LightningFundingResult, { state: "failed" }>;
        continue;
      }
      return outcome.result;
    }
    return lastFailure ?? this.unavailable(baseUrl, purpose, "insufficient-balance");
  }

  /** Only a confirmed unpaid legacy record can be skipped to start new funding. */
  private async recoverEntry(
    baseUrl: string,
    purpose: LightningFundingPurpose,
    entry: LightningInvoiceEntry,
    fetcher?: LightningFetcher,
  ): Promise<LightningFundingResult | null> {
    const lookup = await this.lookupStatus(baseUrl, entry, false, fetcher);
    if (!lookup.ok) {
      if (entry.paymentPendingAt !== undefined) {
        // The melt may have settled; keep the record and return pending.
        return {
          state: "pending",
          baseUrl,
          purpose,
          invoice: entryToInvoice(entry),
          reason: "Provider invoice status is unavailable",
        };
      }
      return {
        state: "failed",
        baseUrl,
        purpose,
        invoice: entryToInvoice(entry),
        reason: "Could not confirm provider invoice status; invoice kept for retry",
        recoverable: true,
      };
    }

    const status = lookup.status;
    const statusName = status.status;

    if (entry.paymentPendingAt === undefined) {
      // Older SDKs also stored invoices before dispatch was even attempted.
      // Plain pending means unpaid here, unlike pending after a possible melt.
      if (statusName === "pending" || TERMINAL_UNPAID_STATUSES.has(statusName)) {
        this.removeEntry(baseUrl, entry.invoiceId);
        await this.flushStorageQuietly();
        return null;
      }
      if (statusName !== "paid" && statusName !== "settlement_pending") {
        return {
          state: "failed",
          baseUrl,
          purpose,
          invoice: entryToInvoice(entry),
          reason: `Unknown provider invoice status "${statusName}"`,
          recoverable: true,
        };
      }
      // Preserve evidence of payment even if accepting the key fails or the
      // provider later reports plain pending. Local expiry cannot undo it.
      this.updateEntry(baseUrl, entry, { paymentPendingAt: Date.now() });
      await this.flushStorageQuietly();
    }

    if (statusName === "paid") {
      return this.settle(baseUrl, purpose, entry, status, undefined, fetcher);
    }
    if (TERMINAL_UNPAID_STATUSES.has(statusName)) {
      return this.expireDispatchedEntry(baseUrl, purpose, entry, statusName);
    }
    // Beyond local expiry the status endpoint may stop re-checking the mint.
    if (statusName === "pending" && Date.now() / 1000 >= entry.expiresAt) {
      const recovered = await this.lookupStatus(baseUrl, entry, true, fetcher);
      if (recovered.ok) {
        if (recovered.status.status === "paid") {
          return this.settle(baseUrl, purpose, entry, recovered.status, undefined, fetcher);
        }
        if (TERMINAL_UNPAID_STATUSES.has(recovered.status.status)) {
          return this.expireDispatchedEntry(baseUrl, purpose, entry, recovered.status.status);
        }
      }
    }
    return {
      state: "pending",
      baseUrl,
      purpose,
      invoice: entryToInvoice(entry),
      reason: `Provider reports invoice status "${statusName}"`,
    };
  }

  private async expireDispatchedEntry(
    baseUrl: string,
    purpose: LightningFundingPurpose,
    entry: LightningInvoiceEntry,
    status: string,
  ): Promise<LightningFundingResult> {
    this.removeEntry(baseUrl, entry.invoiceId);
    await this.flushStorageQuietly();
    return {
      state: "failed",
      baseUrl,
      purpose,
      invoice: entryToInvoice(entry),
      reason: `Lightning invoice ended ${status} before the melt was confirmed settled`,
      recoverable: false,
    };
  }

  private matchesTargetKey(entry: LightningInvoiceEntry, key: string): boolean {
    if (!entry.targetKeyFingerprint) return false;
    return entry.targetKeyFingerprint === keyFingerprint(key);
  }

  private async planPayer(
    options: LightningFundingOptions,
  ): Promise<
    | { attempts: Array<{ mintUrl: string; amountSats: number; maxFee?: number }> }
    | LightningFundingResult
  > {
    const { baseUrl, purpose, amountSats, maxFee, sizing, signal, mintUrl: pinnedMintUrl } = options;
    let balances: Record<string, number>;
    try {
      // Read balances through the same per-wallet queue as sends: an
      // overlapping Cashu send holds its proofs and would look like empty.
      balances = await runWalletSend(this.walletAdapter, () => this.walletAdapter.getBalances());
    } catch (error) {
      return {
        state: "failed",
        baseUrl,
        purpose,
        reason: describeError(error),
      };
    }
    if (signal?.aborted) return this.aborted(baseUrl, purpose);
    const units = this.walletAdapter.getMintUnits();
    const active = this.walletAdapter.getActiveMintUrl();
    const others = Object.keys(balances)
      .filter((url) => url !== active && (balances[url] ?? 0) > 0)
      .sort((a, b) =>
        getBalanceInSats(balances[b] ?? 0, units[b]) -
        getBalanceInSats(balances[a] ?? 0, units[a]));
    const mintUrls: string[] = [];
    if (active) mintUrls.push(active);
    for (const url of others) if (!mintUrls.includes(url)) mintUrls.push(url);
    if (mintUrls.length === 0) {
      return this.unavailable(baseUrl, purpose, active ? "insufficient-balance" : "no-active-mint");
    }

    const attempts: Array<{ mintUrl: string; amountSats: number; maxFee?: number }> = [];
    for (const mintUrl of pinnedMintUrl ? [pinnedMintUrl] : mintUrls) {
      if (options.excludeMints?.includes(mintUrl) || sizing?.excludeMints?.includes(mintUrl)) continue;
      const balanceSats = Math.floor(
        getBalanceInSats(balances[mintUrl] ?? 0, units[mintUrl]),
      );
      if (sizing) {
        // Size against the largest invoice this mint can settle including its
        // fee reserve. A fixed maxFee reserves that cap up front; otherwise
        // the reserve scales with the invoice and is solved exactly.
        const maxInvoiceSats = maxLightningInvoiceSats(balanceSats, maxFee);
        const computed = computeTopupSizing({
          requiredSats: sizing.requiredSats,
          providerKeyAvailableSats: sizing.providerKeyAvailableSats,
          walletSpendableSats: sizing.walletSpendableSats ?? maxInvoiceSats,
          policy: sizing.policy,
        });
        if (!computed.sufficient || computed.depositSats <= 0) continue;
        const depositSats = Math.min(maxInvoiceSats, computed.depositSats);
        if (depositSats < Math.max(computed.neededDepositSats, sizing.policy.minimumDeposit)) continue;
        const feeReserve = maxFee ?? lightningFeeReserveSats(depositSats);
        if (balanceSats < depositSats + feeReserve) continue;
        attempts.push({ mintUrl, amountSats: depositSats, maxFee: feeReserve });
      } else {
        const depositSats = Math.ceil(amountSats as number);
        const feeReserve = maxFee ?? 0;
        if (depositSats <= 0 || balanceSats < depositSats + feeReserve) continue;
        attempts.push({ mintUrl, amountSats: depositSats, maxFee });
      }
    }

    if (attempts.length === 0) {
      const hasFundedMint = mintUrls.some((url) =>
        Math.floor(getBalanceInSats(balances[url] ?? 0, units[url])) > 0,
      );
      return this.unavailable(
        baseUrl,
        purpose,
        !active && !hasFundedMint ? "no-active-mint" : "insufficient-balance",
      );
    }
    return { attempts };
  }

  private async payEntry(
    baseUrl: string,
    purpose: LightningFundingPurpose,
    entry: LightningInvoiceEntry,
    options: { mintUrl: string; maxFee?: number; signal?: AbortSignal; fetcher?: LightningFetcher },
  ): Promise<{ result: LightningFundingResult; retryNextMint: boolean }> {
    const done = (result: LightningFundingResult, retryNextMint = false) => ({
      result,
      retryNextMint,
    });
    if (!this.walletAdapter.sendBolt11) {
      return done(this.unavailable(baseUrl, purpose, "adapter-cannot-pay"));
    }
    if (options.signal?.aborted) return done(this.aborted(baseUrl, purpose));

    // Re-check the key binding and refund quarantine at the dispatch boundary:
    // a key could have been removed, replaced, or quarantined while this call
    // was checking the provider.
    if (purpose === "topup") {
      const stored = this.storageAdapter.getApiKey(baseUrl);
      if (!stored?.key) {
        return done(this.unavailable(baseUrl, purpose, "no-stored-key"));
      }
      if (!this.matchesTargetKey(entry, stored.key)) {
        return done({
          state: "failed",
          baseUrl,
          purpose,
          invoice: entryToInvoice(entry),
          reason: "Stored provider key changed before the top-up melt was dispatched",
          recoverable: false,
        });
      }
      if (stored.refundPendingAt !== undefined) {
        return done(this.unavailable(baseUrl, purpose, "refund-pending"));
      }
    }

    // Recheck the new invoice against this request before marking it pending.
    const { bolt11, amountSats } = entry;
    if (!bolt11MatchesAmount(bolt11, amountSats)) {
      return done({
        state: "failed",
        baseUrl,
        purpose,
        reason: INVALID_BOLT11_AMOUNT,
        recoverable: false,
      });
    }

    // Mark before dispatch and flush it, so a crash mid-melt cannot lead to a
    // second payment of the same invoice.
    const pendingEntry = { ...entry, paymentPendingAt: Date.now() };
    this.addEntry(baseUrl, pendingEntry);
    try {
      await this.storageAdapter.flush?.();
    } catch (error) {
      this.removeEntry(baseUrl, entry.invoiceId);
      await this.flushStorageQuietly();
      this.logger.warn("LightningFunding: could not persist the pending-payment marker; refusing to melt");
      return done({
        state: "failed",
        baseUrl,
        purpose,
        invoice: entryToInvoice(entry),
        reason: "Could not persist the pending-payment marker before melting",
        recoverable: false,
      });
    }

    let result: Bolt11PaymentResult;
    try {
      const sendBolt11 = this.walletAdapter.sendBolt11;
      result = await runWalletSend(this.walletAdapter, async () => {
        // Cancellation can race the marker flush or another queued send.
        if (options.signal?.aborted) throw new Error("Aborted before Lightning payment dispatch");
        return sendBolt11.call(this.walletAdapter, bolt11, {
          mintUrl: options.mintUrl,
          maxFee: options.maxFee,
          expectedAmountSats: amountSats,
        });
      });
    } catch (error) {
      // By contract a throw means the melt did not execute and no proofs remain reserved.
      this.removeEntry(baseUrl, entry.invoiceId);
      await this.flushStorageQuietly();
      if (error instanceof Error && error.message === "Aborted before Lightning payment dispatch") {
        return done(this.aborted(baseUrl, purpose));
      }
      this.logger.warn("LightningFunding: wallet adapter refused the Lightning payment before melting");
      return done({
        state: "failed",
        baseUrl,
        purpose,
        invoice: entryToInvoice(entry),
        reason: describeError(error),
        recoverable: false,
      }, true);
    }

    if (result.state === "paid") {
      // Provider is the settlement authority; confirm before storing/refreshing.
      const paidEntry = this.updateEntry(baseUrl, pendingEntry, {
        quoteId: result.quoteId,
        operationId: result.operationId,
      });
      await this.flushStorageQuietly();

      const lookup = await this.lookupStatus(baseUrl, paidEntry, false, options.fetcher);
      if (!lookup.ok) {
        this.logger.warn("LightningFunding: paid melt could not be confirmed at the provider; keeping invoice pending");
        return done({
          state: "pending",
          baseUrl,
          purpose,
          invoice: entryToInvoice(entry),
          reason: "Paid melt could not be confirmed at the provider yet",
        });
      }
      if (lookup.status.status !== "paid") {
        this.logger.log("LightningFunding: paid melt reported, provider has not settled the invoice yet");
        return done({
          state: "pending",
          baseUrl,
          purpose,
          invoice: entryToInvoice(entry),
          reason: `Provider reports invoice status "${lookup.status.status}" after a paid melt`,
        });
      }
      return done(await this.settle(baseUrl, purpose, paidEntry, lookup.status, result, options.fetcher));
    }

    if (result.state === "pending") {
      const patch: Partial<LightningInvoiceEntry> = {};
      if (result.quoteId !== undefined) patch.quoteId = result.quoteId;
      if (result.operationId !== undefined) patch.operationId = result.operationId;
      if (Object.keys(patch).length > 0) {
        this.updateEntry(baseUrl, pendingEntry, patch);
        await this.flushStorageQuietly();
      }
      return done({
        state: "pending",
        baseUrl,
        purpose,
        invoice: entryToInvoice(entry),
      });
    }

    // `failed`: the mint ended the quote UNPAID and proofs were reclaimed.
    this.removeEntry(baseUrl, entry.invoiceId);
    await this.flushStorageQuietly();
    return done({
      state: "failed",
      baseUrl,
      purpose,
      invoice: entryToInvoice(entry),
      reason: result.reason,
      recoverable: false,
    }, true);
  }

  private async settle(
    baseUrl: string,
    purpose: LightningFundingPurpose,
    entry: LightningInvoiceEntry,
    status: LightningInvoiceStatus,
    payment?: PaidMelt,
    fetcher?: LightningFetcher,
  ): Promise<LightningFundingResult> {
    if (purpose === "create") {
      try {
        if (status.status !== "paid") throw new Error("Invoice is not settled");
        if (!status.api_key) throw new Error("Paid create invoice did not include a provider API key");
        const key = status.api_key;
        const existing = this.storageAdapter.getApiKey(baseUrl);
        if (existing && existing.key !== key) throw new Error("A different provider key is already stored; keep the paid invoice for recovery");
        if (!existing) this.storageAdapter.setApiKey(baseUrl, key);
        await this.payments.refreshKeyBalance(baseUrl, key, this.storageAdapter, fetcher);
      } catch (error) {
        // Includes refusing to overwrite a different stored provider key.
        // Keep the paid invoice record recoverable.
        this.logger.warn("LightningFunding: could not accept a paid create invoice; keeping it for recovery");
        return {
          state: "failed",
          baseUrl,
          purpose,
          invoice: entryToInvoice(entry),
          reason: describeError(error),
          recoverable: true,
        };
      }
      // The newly stored key must reach storage before the recovery record is
      // removed: a failed `api_keys` write must not lose both.
      try {
        await this.storageAdapter.flush?.();
      } catch (error) {
        this.logger.warn("LightningFunding: stored the new provider key but its flush failed; keeping the invoice record for recovery");
        return {
          state: "failed",
          baseUrl,
          purpose,
          invoice: entryToInvoice(entry),
          reason: "Could not persist the newly stored provider key; invoice kept for recovery",
          recoverable: true,
        };
      }
    } else {
      const stored = this.storageAdapter.getApiKey(baseUrl);
      if (!stored?.key) {
        this.logger.warn("LightningFunding: paid top-up invoice has no stored provider key; keeping it for recovery");
        return {
          state: "failed",
          baseUrl,
          purpose,
          invoice: entryToInvoice(entry),
          reason: "No stored provider key for a paid top-up invoice",
          recoverable: true,
        };
      }
      if (entry.targetKeyFingerprint && !this.matchesTargetKey(entry, stored.key)) {
        // The invoice credited a key that is no longer stored; refreshing the
        // replacement would misreport someone else's balance as this payment.
        this.logger.warn("LightningFunding: paid top-up invoice credited a replaced provider key; keeping the record for recovery");
        return {
          state: "failed",
          baseUrl,
          purpose,
          invoice: entryToInvoice(entry),
          reason: "Paid top-up invoice credited a different provider key than the one now stored",
          recoverable: true,
        };
      }
      try {
        await this.payments.refreshKeyBalance(baseUrl, stored.key, this.storageAdapter, fetcher);
      } catch (error) {
        this.logger.warn("LightningFunding: could not refresh balance after a paid top-up invoice; keeping it for recovery");
        return {
          state: "failed",
          baseUrl,
          purpose,
          invoice: entryToInvoice(entry),
          reason: describeError(error),
          recoverable: true,
        };
      }
    }

    this.removeEntry(baseUrl, entry.invoiceId);
    await this.flushStorageQuietly();
    this.logger.log(
      `LightningFunding: provider funding settled over Lightning (purpose=${purpose}, amount=${entry.amountSats} sats)`
    );
    return {
      state: "funded",
      baseUrl,
      purpose,
      invoice: entryToInvoice(entry),
      ...(payment ? { payment } : {}),
    };
  }

  private async lookupStatus(
    baseUrl: string,
    entry: LightningInvoiceEntry,
    recoverOnly = false,
    fetcher?: LightningFetcher,
  ): Promise<StatusLookup> {
    if (!recoverOnly) {
      try {
        return { ok: true, status: await this.payments.getInvoiceStatus(baseUrl, entry.invoiceId, fetcher) };
      } catch (error) {
        if (isProviderPrewriteError(error)) throw error;
        this.logger.warn("LightningFunding: invoice status lookup failed; trying BOLT11 recovery");
      }
    }
    try {
      return { ok: true, status: await this.payments.recoverInvoice(baseUrl, entry.bolt11, fetcher) };
    } catch (error) {
      if (isProviderPrewriteError(error)) throw error;
      this.logger.warn("LightningFunding: BOLT11 recovery failed; provider status remains unknown");
      return { ok: false };
    }
  }

  private listEntries(
    baseUrl: string,
    purpose: LightningFundingPurpose,
  ): LightningInvoiceEntry[] {
    let entries: LightningInvoiceEntry[];
    if (this.storageAdapter.getLightningInvoicesForBaseUrl) {
      entries = this.storageAdapter.getLightningInvoicesForBaseUrl(baseUrl) ?? [];
    } else if (this.storageAdapter.getLightningInvoices) {
      const all = this.storageAdapter.getLightningInvoices() ?? {};
      const normalized = normalizeBaseUrl(baseUrl);
      entries = Object.entries(all).flatMap(([key, list]) =>
        normalizeBaseUrl(key) === normalized ? (list ?? []) : []
      );
    } else {
      // No persisted read path: keep the one-open-invoice and never-re-pay
      // invariants within this process, without cross-restart recovery.
      entries = this.memoryInvoices.get(normalizeBaseUrl(baseUrl)) ?? [];
    }
    return entries.filter((entry) => entry.purpose === purpose);
  }

  private addEntry(baseUrl: string, entry: LightningInvoiceEntry): void {
    const normalized = normalizeBaseUrl(baseUrl);
    const key = normalizeBaseUrl(entry.baseUrl || baseUrl);
    const existing = this.memoryInvoices.get(normalized) ?? [];
    const index = existing.findIndex((candidate) => candidate.invoiceId === entry.invoiceId);
    const storedEntry = { ...entry, baseUrl: key };
    this.memoryInvoices.set(
      normalized,
      index >= 0
        ? existing.map((candidate, i) => (i === index ? storedEntry : candidate))
        : [...existing, storedEntry],
    );
    this.storageAdapter.addLightningInvoice?.(baseUrl, entry);
  }

  private mirrorUpdate(
    baseUrl: string,
    invoiceId: string,
    patch: Partial<LightningInvoiceEntry>,
  ): void {
    const normalized = normalizeBaseUrl(baseUrl);
    const existing = this.memoryInvoices.get(normalized);
    if (!existing) return;
    this.memoryInvoices.set(
      normalized,
      existing.map((entry) => {
        if (entry.invoiceId !== invoiceId) return entry;
        const updated: LightningInvoiceEntry = { ...entry, ...patch };
        for (const key of Object.keys(patch) as Array<keyof LightningInvoiceEntry>) {
          if (patch[key] === undefined) delete updated[key];
        }
        return updated;
      }),
    );
  }

  private updateEntry(
    baseUrl: string,
    entry: LightningInvoiceEntry,
    patch: Partial<LightningInvoiceEntry>,
  ): LightningInvoiceEntry {
    const updated: LightningInvoiceEntry = { ...entry, ...patch };
    for (const key of Object.keys(patch) as Array<keyof LightningInvoiceEntry>) {
      if (patch[key] === undefined) delete updated[key];
    }
    this.mirrorUpdate(baseUrl, entry.invoiceId, patch);
    if (this.storageAdapter.updateLightningInvoice) {
      this.storageAdapter.updateLightningInvoice(baseUrl, entry.invoiceId, patch);
    } else if (this.storageAdapter.addLightningInvoice) {
      // Custom adapters may only implement the upsert method.
      this.storageAdapter.addLightningInvoice(baseUrl, updated);
    }
    return updated;
  }

  private removeEntry(baseUrl: string, invoiceId: string): void {
    const normalized = normalizeBaseUrl(baseUrl);
    const existing = this.memoryInvoices.get(normalized);
    if (existing) {
      const remaining = existing.filter((entry) => entry.invoiceId !== invoiceId);
      if (remaining.length === 0) {
        this.memoryInvoices.delete(normalized);
      } else {
        this.memoryInvoices.set(normalized, remaining);
      }
    }
    this.storageAdapter.removeLightningInvoice?.(baseUrl, invoiceId);
  }

  private async flushStorageQuietly(): Promise<void> {
    try {
      await this.storageAdapter.flush?.();
    } catch (error) {
      this.logger.warn("LightningFunding: storage flush failed");
    }
  }

  private unavailable(
    baseUrl: string,
    purpose: LightningFundingPurpose,
    reason: LightningFundingUnavailableReason,
  ): LightningFundingResult {
    return { state: "unavailable", reason, baseUrl, purpose };
  }

  private aborted(baseUrl: string, purpose: LightningFundingPurpose): LightningFundingResult {
    return {
      state: "failed",
      baseUrl,
      purpose,
      reason: "Aborted before Lightning funding dispatch",
      notAttempted: true,
    };
  }
}
