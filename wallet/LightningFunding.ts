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
  amountSats: number;
  /** Optional cap passed through to `sendBolt11`; no default cap is invented. */
  maxFee?: number;
  /** Optional per-call provider transport (Enclava attested fetch or guarded provider fetch). */
  fetcher?: LightningFetcher;
  /**
   * Checked before creating an invoice and before dispatching a melt. Abort
   * never interrupts a melt already in flight; it returns a `failed` result
   * with the stored invoice left intact for a later call.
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
/** Statuses that mean a payment is in progress or may already have landed. */
const IN_FLIGHT_STATUSES = new Set(["settlement_pending"]);

/**
 * Coordinates provider-key funding over Lightning when Cashu cannot fund the
 * provider. Creates a provider invoice, pays it once as a Cashu NUT-05 melt
 * through the wallet adapter, confirms settlement with the provider, then lets
 * the provider key be stored or its balance refreshed.
 *
 * One open invoice per `(baseUrl, purpose)`. Invoice records live in the SDK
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
    const { baseUrl, purpose, amountSats, maxFee, signal, fetcher } = options;

    if (signal?.aborted) {
      return this.aborted(baseUrl, purpose);
    }
    if (!this.validMaxFee(maxFee)) {
      return {
        state: "failed",
        baseUrl,
        purpose,
        reason: "maxFee must be a finite non-negative number",
      };
    }

    const entries = this.listEntries(baseUrl, purpose);
    const pendingMelts = entries
      .filter((entry) => entry.paymentPendingAt !== undefined)
      .sort((a, b) => a.createdAt - b.createdAt);
    const freshEntries = entries
      .filter((entry) => entry.paymentPendingAt === undefined)
      .sort((a, b) => a.createdAt - b.createdAt);

    // An unresolved melt takes precedence over fresh records: it must only be
    // confirmed with the provider, never re-paid. Any never-dispatched fresh
    // duplicate for the same purpose is stale and is pruned so it cannot be
    // paid later after this melt resolves.
    if (pendingMelts.length > 0) {
      if (freshEntries.length > 0) {
        for (const fresh of freshEntries) {
          this.removeEntry(baseUrl, fresh.invoiceId);
        }
        await this.flushStorageQuietly();
      }
      // Additional pending melts, if any exist from an older race, stay queued
      // and are handled on later calls in creation order.
      const pendingMelt = pendingMelts[0];
      return (await this.recoverEntry(baseUrl, purpose, pendingMelt, true, { maxFee, signal, fetcher }))!;
    }

    // Confirming an already-dispatched melt only needs provider HTTP, never
    // another wallet payment. Check capability here so a wallet without
    // sendBolt11 can still settle/clear a persisted pending invoice instead of
    // wedging funding forever.
    if (!this.walletAdapter.sendBolt11) {
      return this.unavailable(baseUrl, purpose, "adapter-cannot-pay");
    }

    // Process fresh records in creation order. `null` means a never-dispatched
    // record was removed (expired or stale); continue to the next one.
    if (freshEntries.length > 0) {
      for (let i = 0; i < freshEntries.length; i++) {
        const freshEntry = freshEntries[i];
        const recovered = await this.recoverEntry(baseUrl, purpose, freshEntry, false, {
          maxFee,
          signal,
          fetcher,
        });
        if (recovered) {
          // This record is now the single live one for `(baseUrl, purpose)`;
          // drop remaining never-dispatched duplicates so they cannot be paid
          // later.
          let pruned = false;
          for (const duplicate of freshEntries.slice(i + 1)) {
            if (duplicate.invoiceId !== freshEntry.invoiceId) {
              this.removeEntry(baseUrl, duplicate.invoiceId);
              pruned = true;
            }
          }
          if (pruned) await this.flushStorageQuietly();
          return recovered;
        }
      }
    }

    if (signal?.aborted) {
      return this.aborted(baseUrl, purpose);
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

    const prepared = await this.preparePayer(baseUrl, purpose, amountSats, maxFee);
    if ("state" in prepared) return prepared;
    const mintUrl = prepared.mintUrl;

    if (signal?.aborted) {
      return this.aborted(baseUrl, purpose);
    }

    let invoice: LightningInvoice;
    try {
      invoice = await this.payments.createInvoice({
        baseUrl,
        amountSats,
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
      amountSats,
      paymentHash: invoice.payment_hash,
      expiresAt: invoice.expires_at,
      createdAt: Date.now(),
      ...(purpose === "topup" && stored?.key
        ? { targetKeyFingerprint: keyFingerprint(stored.key) }
        : {}),
    };
    // Persist before any melt can be dispatched.
    this.addEntry(baseUrl, entry);

    if (signal?.aborted) {
      // Keep the stored record for a later call, but make the failure durable.
      await this.flushStorageQuietly();
      return {
        state: "failed",
        baseUrl,
        purpose,
        invoice: entryToInvoice(entry),
        reason: "Aborted before Lightning payment dispatch",
        recoverable: true,
      };
    }

    return this.payEntry(baseUrl, purpose, entry, { mintUrl, maxFee, signal, fetcher });
  }

  /**
   * Handle an existing record for `(baseUrl, purpose)`.
   * Returns `null` only for a never-dispatched fresh record that was removed
   * (expired or stale) so the caller can create a replacement invoice.
   */
  private async recoverEntry(
    baseUrl: string,
    purpose: LightningFundingPurpose,
    entry: LightningInvoiceEntry,
    hadDispatchedMelt: boolean,
    options: { maxFee?: number; signal?: AbortSignal; fetcher?: LightningFetcher },
  ): Promise<LightningFundingResult | null> {
    const nowSeconds = Date.now() / 1000;

    // A never-dispatched top-up record is only usable for the key that still
    // owns this provider. A replaced or missing key means the record is stale:
    // drop it so the caller creates one for the current key (or reports
    // no-stored-key). Never pay it here.
    if (!hadDispatchedMelt && purpose === "topup") {
      const stored = this.storageAdapter.getApiKey(baseUrl);
      if (!stored?.key) {
        this.removeEntry(baseUrl, entry.invoiceId);
        await this.flushStorageQuietly();
        return null;
      }
      if (!this.matchesTargetKey(entry, stored.key)) {
        this.removeEntry(baseUrl, entry.invoiceId);
        await this.flushStorageQuietly();
        return null;
      }
      if (stored.refundPendingAt !== undefined) {
        return this.unavailable(baseUrl, purpose, "refund-pending");
      }
    }

    const lookup = await this.lookupStatus(baseUrl, entry, false, options.fetcher);

    if (!lookup.ok) {
      if (hadDispatchedMelt) {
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

    if (statusName === "paid") {
      return this.settle(baseUrl, purpose, entry, status, undefined, options.fetcher);
    }

    if (hadDispatchedMelt) {
      // The provider is the settlement authority for a dispatched melt. Local
      // expiry is not evidence the payment failed: providers keep settling for
      // 24 h past `expires_at`, and `settlement_pending` means it is already
      // being claimed. Only a terminal unpaid status that the provider itself
      // reports can retire the record.
      if (statusName === "pending" && nowSeconds >= entry.expiresAt) {
        // Ask the mint directly: `recoverInvoice` ignores the grace window
        // while `getInvoiceStatus` may stop re-checking.
        const recovered = await this.lookupStatus(baseUrl, entry, true, options.fetcher);
        if (recovered.ok) {
          if (recovered.status.status === "paid") {
            return this.settle(baseUrl, purpose, entry, recovered.status, undefined, options.fetcher);
          }
          if (TERMINAL_UNPAID_STATUSES.has(recovered.status.status)) {
            return this.expireDispatchedEntry(baseUrl, purpose, entry, recovered.status.status);
          }
        }
        return {
          state: "pending",
          baseUrl,
          purpose,
          invoice: entryToInvoice(entry),
          reason: "Provider invoice status is still pending after local expiry",
        };
      }
      if (TERMINAL_UNPAID_STATUSES.has(statusName)) {
        return this.expireDispatchedEntry(baseUrl, purpose, entry, statusName);
      }
      return {
        state: "pending",
        baseUrl,
        purpose,
        invoice: entryToInvoice(entry),
        reason: `Provider reports invoice status "${statusName}"`,
      };
    }

    // Never-dispatched record: terminal statuses and local expiry both mean the
    // invoice cannot be used, so drop it and let the caller mint a fresh one.
    if (TERMINAL_UNPAID_STATUSES.has(statusName) || entry.expiresAt <= nowSeconds) {
      this.removeEntry(baseUrl, entry.invoiceId);
      await this.flushStorageQuietly();
      return null;
    }

    // The provider is already claiming this invoice (paid out of band, or a
    // crash before the pending marker landed). Never melt into it; mark it as
    // dispatched/pending so future calls only confirm it.
    if (IN_FLIGHT_STATUSES.has(statusName)) {
      this.updateEntry(baseUrl, entry, { paymentPendingAt: Date.now() });
      await this.flushStorageQuietly();
      return {
        state: "pending",
        baseUrl,
        purpose,
        invoice: entryToInvoice(entry),
        reason: `Provider reports invoice status "${statusName}"`,
      };
    }

    if (statusName !== "pending") {
      return {
        state: "failed",
        baseUrl,
        purpose,
        invoice: entryToInvoice(entry),
        reason: `Unknown provider invoice status "${statusName}"`,
        recoverable: true,
      };
    }

    // A fresh record was created but never dispatched. Pay this same invoice
    // instead of creating another.
    const stored = this.storageAdapter.getApiKey(baseUrl);
    if (purpose === "create" && stored) {
      // Never dispatched: drop the stale invoice rather than paying over an
      // existing key.
      this.removeEntry(baseUrl, entry.invoiceId);
      await this.flushStorageQuietly();
      return this.unavailable(baseUrl, purpose, "key-already-stored");
    }
    if (purpose === "topup") {
      if (!stored?.key) {
        this.removeEntry(baseUrl, entry.invoiceId);
        await this.flushStorageQuietly();
        return this.unavailable(baseUrl, purpose, "no-stored-key");
      }
      if (!this.matchesTargetKey(entry, stored.key)) {
        // The key was replaced while the status call was in flight. Drop this
        // invoice and let the caller mint one for the current key.
        this.removeEntry(baseUrl, entry.invoiceId);
        await this.flushStorageQuietly();
        return null;
      }
      if (stored.refundPendingAt !== undefined) {
        return this.unavailable(baseUrl, purpose, "refund-pending");
      }
    }
    if (options.signal?.aborted) {
      return {
        state: "failed",
        baseUrl,
        purpose,
        invoice: entryToInvoice(entry),
        reason: "Aborted before Lightning payment dispatch",
        recoverable: true,
      };
    }

    const prepared = await this.preparePayer(
      baseUrl,
      purpose,
      entry.amountSats,
      options.maxFee,
    );
    if ("state" in prepared) return prepared;
    return this.payEntry(baseUrl, purpose, entry, {
      mintUrl: prepared.mintUrl,
      maxFee: options.maxFee,
      signal: options.signal,
      fetcher: options.fetcher,
    });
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

  private validMaxFee(maxFee: number | undefined): boolean {
    return maxFee === undefined ||
      (typeof maxFee === "number" && Number.isFinite(maxFee) && maxFee >= 0);
  }

  private async preparePayer(
    baseUrl: string,
    purpose: LightningFundingPurpose,
    amountSats: number,
    maxFee?: number,
  ): Promise<{ mintUrl: string } | LightningFundingResult> {
    const mintUrl = this.walletAdapter.getActiveMintUrl();
    if (!mintUrl) return this.unavailable(baseUrl, purpose, "no-active-mint");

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
    const units = this.walletAdapter.getMintUnits();
    const availableSats = getBalanceInSats(balances[mintUrl] ?? 0, units[mintUrl]);
    // `maxFee` is the caller's ceiling on the melt quote reserve. The reserve
    // is unknown before quoting, so the pre-check treats it as a floor on what
    // the wallet must hold: amount + maxFee. Lower it only by passing a lower
    // (or no) maxFee.
    const requiredSats = amountSats + (maxFee ?? 0);
    if (availableSats < requiredSats) {
      return this.unavailable(baseUrl, purpose, "insufficient-balance");
    }
    return { mintUrl };
  }

  private async payEntry(
    baseUrl: string,
    purpose: LightningFundingPurpose,
    entry: LightningInvoiceEntry,
    options: { mintUrl: string; maxFee?: number; signal?: AbortSignal; fetcher?: LightningFetcher },
  ): Promise<LightningFundingResult> {
    if (!this.walletAdapter.sendBolt11) {
      return this.unavailable(baseUrl, purpose, "adapter-cannot-pay");
    }
    if (options.signal?.aborted) {
      return {
        state: "failed",
        baseUrl,
        purpose,
        invoice: entryToInvoice(entry),
        reason: "Aborted before Lightning payment dispatch",
        recoverable: true,
      };
    }

    // Re-check the key binding and refund quarantine at the dispatch boundary:
    // a key could have been removed, replaced, or quarantined while this call
    // was checking the provider.
    if (purpose === "topup") {
      const stored = this.storageAdapter.getApiKey(baseUrl);
      if (!stored?.key) {
        return this.unavailable(baseUrl, purpose, "no-stored-key");
      }
      if (!this.matchesTargetKey(entry, stored.key)) {
        this.removeEntry(baseUrl, entry.invoiceId);
        await this.flushStorageQuietly();
        return {
          state: "failed",
          baseUrl,
          purpose,
          invoice: entryToInvoice(entry),
          reason: "Stored provider key changed before the top-up melt was dispatched",
          recoverable: false,
        };
      }
      if (stored.refundPendingAt !== undefined) {
        return this.unavailable(baseUrl, purpose, "refund-pending");
      }
    }

    // Older or custom storage can contain unchecked invoices. Only validate
    // here when about to pay; an already-dispatched melt must still reconcile.
    const { bolt11, amountSats } = entry;
    if (!bolt11MatchesAmount(bolt11, amountSats)) {
      this.removeEntry(baseUrl, entry.invoiceId);
      await this.flushStorageQuietly();
      return {
        state: "failed",
        baseUrl,
        purpose,
        reason: INVALID_BOLT11_AMOUNT,
        recoverable: false,
      };
    }

    // Mark before dispatch and flush it, so a crash mid-melt cannot lead to a
    // second payment of the same invoice.
    let pendingEntry = this.updateEntry(baseUrl, entry, { paymentPendingAt: Date.now() });
    try {
      await this.storageAdapter.flush?.();
    } catch (error) {
      // Nothing has melted yet; clear the marker so a later call can retry.
      pendingEntry = this.updateEntry(baseUrl, pendingEntry, { paymentPendingAt: undefined });
      await this.flushStorageQuietly();
      this.logger.warn("LightningFunding: could not persist the pending-payment marker; refusing to melt");
      return {
        state: "failed",
        baseUrl,
        purpose,
        invoice: entryToInvoice(entry),
        reason: "Could not persist the pending-payment marker before melting",
        recoverable: true,
      };
    }

    let result: Bolt11PaymentResult;
    try {
      const sendBolt11 = this.walletAdapter.sendBolt11;
      result = await runWalletSend(this.walletAdapter, () =>
        sendBolt11.call(this.walletAdapter, bolt11, {
          mintUrl: options.mintUrl,
          maxFee: options.maxFee,
          expectedAmountSats: amountSats,
        })
      );
    } catch (error) {
      // By contract a throw means the melt did not execute and no proofs remain reserved.
      // Clear the marker but keep the invoice so a later call can pay it.
      this.updateEntry(baseUrl, pendingEntry, { paymentPendingAt: undefined });
      await this.flushStorageQuietly();
      this.logger.warn("LightningFunding: wallet adapter refused the Lightning payment before melting");
      return {
        state: "failed",
        baseUrl,
        purpose,
        invoice: entryToInvoice(entry),
        reason: describeError(error),
        recoverable: true,
      };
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
        return {
          state: "pending",
          baseUrl,
          purpose,
          invoice: entryToInvoice(entry),
          reason: "Paid melt could not be confirmed at the provider yet",
        };
      }
      if (lookup.status.status !== "paid") {
        this.logger.log("LightningFunding: paid melt reported, provider has not settled the invoice yet");
        return {
          state: "pending",
          baseUrl,
          purpose,
          invoice: entryToInvoice(entry),
          reason: `Provider reports invoice status "${lookup.status.status}" after a paid melt`,
        };
      }
      return this.settle(baseUrl, purpose, paidEntry, lookup.status, result, options.fetcher);
    }

    if (result.state === "pending") {
      const patch: Partial<LightningInvoiceEntry> = {};
      if (result.quoteId !== undefined) patch.quoteId = result.quoteId;
      if (result.operationId !== undefined) patch.operationId = result.operationId;
      if (Object.keys(patch).length > 0) {
        this.updateEntry(baseUrl, pendingEntry, patch);
        await this.flushStorageQuietly();
      }
      return {
        state: "pending",
        baseUrl,
        purpose,
        invoice: entryToInvoice(entry),
      };
    }

    // `failed`: the mint ended the quote UNPAID and proofs were reclaimed.
    this.removeEntry(baseUrl, entry.invoiceId);
    await this.flushStorageQuietly();
    return {
      state: "failed",
      baseUrl,
      purpose,
      invoice: entryToInvoice(entry),
      reason: result.reason,
      recoverable: false,
    };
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
        await this.payments.acceptPaidInvoice(baseUrl, status, this.storageAdapter, fetcher);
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
    };
  }
}
