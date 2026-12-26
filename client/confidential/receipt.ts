/**
 * Receipt / attestation verification helpers.
 *
 * Kept separate from the session driver so the money checks are unit-testable
 * without a live TLS session: a receipt is only accepted when its Schnorr
 * signature verifies against the node key, its usage equals our own disclosed
 * usage event, and its cost does not exceed that usage at the signed rates.
 */

import { hex, sha256 } from "./advice";
import { verifySchnorrSignature } from "./canonical";
import { ReceiptVerificationError } from "./errors";
import { ratesForPrompt, type ConfidentialPriceEntry } from "./rates";
import type { ConfidentialReceipt } from "./wire";
import type { UpstreamUsageEvent } from "./suffix";
import type { Refusal } from "./h2";

export interface ReceiptVerificationInput {
  receipt: ConfidentialReceipt;
  /** Exact signed bytes when the node shipped them; else canonical/stringify. */
  receiptJson?: string;
  /** BIP-340 Schnorr signature hex. */
  sig?: string;
  /** Node notary pubkey hex. */
  pubkey?: string;
  /** Our own usage event parsed from the π_C3 disclosure. */
  ownUsage: UpstreamUsageEvent;
  /**
   * The model the request pinned (π_WIN over the suffix proves it). The node settles at this
   * model's rates and names it in the receipt even when the provider's usage
   * event spells the model differently (an alias, a canonical id, a case
   * change); a receipt naming either is accepted.
   */
  pinnedModel?: string;
  /** The model's rates from the *signed* offer. */
  priceEntry?: ConfidentialPriceEntry;
  /** The signed offer's session fee (msats); 0 or absent when none. */
  sessionFeeMsat?: number;
  /** The signed offer's abandon fee (msats); a receipt may not name more. */
  abandonFeeMsat?: number;
}

export interface ReceiptVerificationResult {
  receiptSigOk: boolean;
  usageMatch: boolean;
  /**
   * cost_msats ≤ usage priced at the signed offer's rates + the signed session
   * fee (false if no rates were given: an unpriced model has no bound), and
   * any fee the receipt names is at most the signed one.
   */
  costWithinOffer: boolean;
}

/**
 * The most a node may charge for a usage at the signed offer's terms: the
 * usage priced at the signed rates (below; those of the tier its prompt
 * selects, `ratesForPrompt`) + the session fee. The rates
 * already include any surcharge (the node signs the surcharged price list).
 *
 * The node computes its charge from the same disclosed usage as
 * ceil((in·(prompt−cached−written) + min(cached_in, in)·cached
 *       + cache_write·written + out·completion)/1000)
 * in floating point (routstr-core `frozen_cost_msats`): cached prompt tokens
 * at `cached_in` (never above `in`), prompt-cache writes at `cache_write`
 * (`in` when the offer has none), `written` being the first positive count of
 * `prompt_tokens_details.{cache_creation_input_tokens, cache_write_tokens,
 * cache_creation_tokens}` or the top-level `cache_creation_input_tokens`
 * (at most prompt−cached).
 *
 * The bound is exactly that formula, computed in the same order from our own
 * decrypted usage, whether `cache_write` is above `in` or below it. It is
 * never the uncached price for a usage that reports cached reads, nor the
 * price at `in` for writes the offer prices lower: the node reads the same
 * usage, so a charge that ignores either rate is an overcharge. A rate that
 * is not a finite number is not applied (its tokens are priced at `in`),
 * which never raises the bound above the formula without it.
 */
export function maxChargeMsats(
  priceEntry: ConfidentialPriceEntry,
  usage: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: unknown;
    [k: string]: unknown;
  },
  sessionFeeMsat = 0,
): number {
  const prompt = usage.prompt_tokens ?? 0;
  const rates = ratesForPrompt(priceEntry, prompt);
  const inRate = Number(rates.in);
  const outRate = Number(rates.out);
  const completion = usage.completion_tokens ?? 0;
  const uncached = Math.ceil((inRate * prompt + outRate * completion) / 1000);
  const details = usage.prompt_tokens_details as { cached_tokens?: unknown } | undefined;
  const cached = Math.min(tokenCount(details?.cached_tokens), prompt);
  const cachedRate = Math.min(Number(rates.cached_in ?? inRate), inRate);
  const withCached =
    cached > 0 && Number.isFinite(cachedRate)
      ? Math.ceil((inRate * (prompt - cached) + cachedRate * cached + outRate * completion) / 1000)
      : uncached;
  const written = Math.min(cacheWriteTokens(usage, details), prompt - cached);
  const writeRate = Number(rates.cache_write ?? inRate);
  const withWrites =
    written > 0 && Number.isFinite(writeRate) && Number.isFinite(cachedRate)
      ? Math.ceil(
          (inRate * (prompt - cached - written) +
            cachedRate * cached +
            writeRate * written +
            outRate * completion) /
            1000,
        )
      : withCached;
  // `withWrites` is `withCached` when no writes are reported, and that the
  // uncached price when no cached reads are.
  return withWrites + Math.max(0, sessionFeeMsat);
}

/** Prompt-cache writes as the node reads them: nested names first, then
 *  Anthropic's top-level one; the first positive count. */
function cacheWriteTokens(usage: Record<string, unknown>, details: unknown): number {
  const d = (details && typeof details === "object" ? details : {}) as Record<string, unknown>;
  for (const v of [
    d.cache_creation_input_tokens,
    d.cache_write_tokens,
    d.cache_creation_tokens,
    usage.cache_creation_input_tokens,
  ]) {
    const n = tokenCount(v);
    if (n > 0) return n;
  }
  return 0;
}

/** A receipt amount: a non-negative whole number of msats (never absent). */
function isMsatAmount(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/** A token count as the node reads one (non-negative integer, else 0). */
function tokenCount(v: unknown): number {
  if (typeof v === "boolean") return 0;
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

/**
 * A charge without usage: at most the given signed fee (the session fee for a
 * provider refusal, 429/503/401/402/403; the abandon fee for a session that ended without
 * a request reaching the provider).
 */
export function feeOnlyChargeOk(costMsats: number | undefined, sessionFeeMsat = 0): boolean {
  return (costMsats ?? 0) <= Math.max(0, sessionFeeMsat);
}

/**
 * What a provider error costs, by status: a refusal for capacity (429, 503) or
 * for the node's own key or account (401, 402, 403) costs the session fee; any
 * other 4xx is a request the provider refused for its own content, so the
 * client pays the abandon fee (the node ran the 2PC for it); any other error
 * the session's reservation, unless it came before `body_released` (the
 * provider never had the whole request, so no inference ran): then the
 * abandon fee.
 */
export function errorStatusCharge(status: number, bodyReleased = true): "abandon_fee" | "session_fee" | "reservation" {
  if ([401, 402, 403, 429, 503].includes(status)) return "session_fee";
  if (status >= 400 && status < 500) return "abandon_fee";
  if (!bodyReleased) return "abandon_fee";
  return "reservation";
}

/**
 * A receipt for an upstream HTTP error (no usage event to price). It must name
 * the status we saw ourselves (returned as the usage match), and cost at most
 * what that status is billed (`errorStatusCharge`, at the signed fees). For an
 * image session the receipt must also carry the session's image terms, and
 * even the reservation is bounded by them: price × count plus the larger fee.
 *
 * A status billed at the reservation is never bounded by the receipt's own
 * `reserved_msats` alone (the node signs that number too): a charge above the
 * session fee still due needs the reservation the node announced in
 * `request_ok` (`reservationMsat` with `reservationAnnounced`), and the
 * receipt must name exactly that reservation (PROTOCOL-V3.md §12.4, §12.10).
 * Without an announcement the charge is at most the session fee still due,
 * for chat and images alike: neither the caller's ceiling nor the image terms
 * widen it. A charge outside these bounds throws.
 */
export function checkUpstreamErrorReceipt(
  receipt: ConfidentialReceipt,
  status: number,
  sessionFeeMsat = 0,
  options: {
    abandonFeeMsat?: number;
    image?: { model: string; variant: string; count: number; msatPerImage: number };
    /** The reservation the node announced for the request (`request_ok.reserved_msats`, msat). */
    reservationMsat?: number;
    /**
     * `reservationMsat` is the node's own announcement. Only then does it bound
     * a charge above the session fee; any other number (a caller's ceiling) does not.
     */
    reservationAnnounced?: boolean;
    /** The node reported `body_released` for the request (default: it did). */
    bodyReleased?: boolean;
  } = {},
): boolean {
  const ru = receipt.usage as unknown as { error_status?: unknown } | undefined;
  const usageMatch = ru?.error_status === status;
  const fee = Math.max(0, sessionFeeMsat);
  const abandon = Math.max(fee, options.abandonFeeMsat ?? 0);
  if (typeof receipt.session_fee_msat === "number" && receipt.session_fee_msat > fee) {
    throw new ReceiptVerificationError(
      `receipt names a session fee of ${receipt.session_fee_msat} msats, the signed offer ${fee} msats`,
    );
  }
  if (typeof receipt.abandon_fee_msat === "number" && receipt.abandon_fee_msat > abandon) {
    throw new ReceiptVerificationError(
      `receipt names an abandon fee of ${receipt.abandon_fee_msat} msats, more than the signed one`,
    );
  }
  const cost = receipt.cost_msats;
  if (!isMsatAmount(cost)) {
    throw new ReceiptVerificationError(`receipt cost ${String(receipt.cost_msats)} is not a valid amount`);
  }
  const image = options.image;
  if (image) {
    const fail = (what: string): never => {
      throw new ReceiptVerificationError(`image error receipt: ${what}`);
    };
    if (receipt.kind !== "images") fail(`kind ${String(receipt.kind)} is not images`);
    if (receipt.model !== image.model) fail(`model ${String(receipt.model)} is not ${image.model}`);
    if (receipt.variant !== image.variant) fail(`variant ${String(receipt.variant)} is not ${image.variant}`);
    if (receipt.count !== image.count) fail(`count ${String(receipt.count)} is not ${image.count}`);
    const imageCeiling = Math.ceil(image.msatPerImage * image.count + abandon);
    if (cost > imageCeiling) fail(`cost ${cost} msats exceeds price × count plus the abandon fee (${imageCeiling} msats)`);
  }
  const known = options.reservationMsat;
  if (known !== undefined && !isMsatAmount(known)) {
    throw new ReceiptVerificationError(`the request's reservation bound ${String(known)} is not a valid amount`);
  }
  const charge = errorStatusCharge(status, options.bodyReleased ?? true);
  if (charge !== "reservation") {
    const bound = charge === "abandon_fee" ? abandon : fee;
    if (cost > bound) {
      throw new ReceiptVerificationError(
        `node charged ${cost} msats for upstream error ${status}, more than the ${charge.replace("_", " ")} (${bound} msats)`,
      );
    }
  } else if (cost > fee) {
    if (!options.reservationAnnounced || known === undefined) {
      throw new ReceiptVerificationError(
        `node charged ${cost} msats for upstream error ${status}, and no reservation was announced for the request: ` +
          `at most the session fee still due (${fee} msats)`,
      );
    }
    const reserved = receipt.reserved_msats;
    if (typeof reserved !== "number" || !Number.isFinite(reserved)) {
      throw new ReceiptVerificationError(
        `node charged ${cost} msats for upstream error ${status} without naming its reservation`,
      );
    }
    if (reserved !== known) {
      throw new ReceiptVerificationError(
        `receipt names a reservation of ${reserved} msats, the node announced ${known} msats`,
      );
    }
    if (cost > reserved) {
      throw new ReceiptVerificationError(
        `node charged ${cost} msats for upstream error ${status}, more than its reservation (${reserved} msats)`,
      );
    }
  }
  return usageMatch;
}

/**
 * A receipt for a refusal the client proved (`disclose_reset`, PROTOCOL-V3.md
 * §12.8): the provider refused the stream without processing it, and the node
 * settles it like a 429: at most the session fee still due on the connection,
 * nothing for the request. Its usage must name exactly the refusal we saw. An
 * image request's receipt must also name its terms (kind, model, variant,
 * count), as an error receipt does. Throws on any mismatch.
 */
export function checkRefusalReceipt(
  receipt: ConfidentialReceipt,
  refusal: Refusal,
  sessionFeeMsat = 0,
  abandonFeeMsat = 0,
  image?: { model: string; variant: string; count: number },
): void {
  const fail = (what: string): never => {
    throw new ReceiptVerificationError(`refusal receipt: ${what}`);
  };
  if (image) {
    if (receipt.kind !== "images") fail(`kind ${String(receipt.kind)} is not images`);
    if (receipt.model !== image.model) fail(`model ${String(receipt.model)} is not ${image.model}`);
    if (receipt.variant !== image.variant) fail(`variant ${String(receipt.variant)} is not ${image.variant}`);
    if (receipt.count !== image.count) fail(`count ${String(receipt.count)} is not ${image.count}`);
  }
  const u = receipt.usage as unknown as Record<string, unknown> | undefined;
  if (!u || u.refused !== refusal.refused || u.error_code !== refusal.error_code) {
    fail(`usage ${JSON.stringify(u ?? null).slice(0, 120)} does not name the ${refusal.refused} we saw`);
  }
  if (refusal.refused === "goaway" && u!.last_stream_id !== refusal.last_stream_id) {
    fail(`last stream ${String(u!.last_stream_id).slice(0, 16)} is not ${refusal.last_stream_id}`);
  }
  if (!Array.isArray(u!.choices) || (u!.choices as unknown[]).length !== 0) fail("usage carries choices");
  const fee = Math.max(0, sessionFeeMsat);
  if (typeof receipt.session_fee_msat === "number" && receipt.session_fee_msat > fee) {
    fail(`session fee ${receipt.session_fee_msat} msats exceeds the one due (${fee} msats)`);
  }
  if (typeof receipt.abandon_fee_msat === "number" && receipt.abandon_fee_msat > Math.max(fee, abandonFeeMsat)) {
    fail(`abandon fee ${receipt.abandon_fee_msat} msats exceeds the signed one`);
  }
  if (!isMsatAmount(receipt.cost_msats)) fail(`cost ${String(receipt.cost_msats)} is not a valid amount`);
  if (receipt.cost_msats! > fee) {
    fail(`node charged ${receipt.cost_msats} msats for a refused stream, more than the session fee due (${fee} msats)`);
  }
}

/**
 * A receipt of a request for which `request_ok` announced a reservation: it
 * names exactly that reservation, and it charges at most that (PROTOCOL-V3.md
 * §12.4, §12.10: the reservation is the most any settlement of the request
 * costs, the session fee included). A node that announced none (a sidecar
 * without a node) is not held to one. Throws.
 */
export function checkAnnouncedReservation(receipt: ConfidentialReceipt, announcedMsat: number | undefined): void {
  if (announcedMsat === undefined) return;
  const reserved = (receipt as { reserved_msats?: unknown }).reserved_msats;
  if (reserved !== announcedMsat) {
    throw new ReceiptVerificationError(
      reserved === undefined
        ? `receipt names no reservation, the node announced ${announcedMsat} msats in request_ok`
        : `receipt names a reservation of ${String(reserved).slice(0, 32)} msats, the node announced ${announcedMsat} msats in request_ok`,
    );
  }
  const cost = receipt.cost_msats;
  if (!isMsatAmount(cost)) {
    throw new ReceiptVerificationError(`receipt cost ${String(cost).slice(0, 32)} is not a valid amount`);
  }
  if (cost > announcedMsat) {
    throw new ReceiptVerificationError(
      `node charged ${cost} msats, more than the ${announcedMsat} msats the node announced as the request's reservation`,
    );
  }
}

/**
 * A flat-priced (image) receipt: the charge is fixed at setup by the signed
 * offer, so everything is checked for equality: the model, variant and count
 * we pinned, the signed price per image, and the cost
 * `msat_per_image × count + session fee`. Throws on any mismatch.
 */
export function verifyFlatReceipt(
  receipt: ConfidentialReceipt,
  own: {
    model: string;
    variant: string;
    count: number;
    /** From the signed offer we verified. */
    msatPerImage: number;
    sessionFeeMsat?: number;
    abandonFeeMsat?: number;
  },
): void {
  const fee = Math.max(0, own.sessionFeeMsat ?? 0);
  const fail = (what: string): never => {
    throw new ReceiptVerificationError(`flat receipt: ${what}`);
  };
  if (receipt.kind !== "images") fail(`kind ${String(receipt.kind)} is not images`);
  if ((receipt.usage as unknown as { flat?: unknown } | undefined)?.flat !== true) fail("usage is not flat");
  if (receipt.model !== own.model) fail(`model ${String(receipt.model)} is not ${own.model}`);
  if (receipt.variant !== own.variant) fail(`variant ${String(receipt.variant)} is not ${own.variant}`);
  if (receipt.count !== own.count) fail(`count ${String(receipt.count)} is not ${own.count}`);
  if (receipt.msat_per_image !== own.msatPerImage) {
    fail(`price ${String(receipt.msat_per_image)} msats per image is not the signed ${own.msatPerImage}`);
  }
  if (typeof receipt.session_fee_msat === "number" && receipt.session_fee_msat > fee) {
    fail(`session fee ${receipt.session_fee_msat} msats exceeds the signed ${fee}`);
  }
  if (
    typeof receipt.abandon_fee_msat === "number" &&
    receipt.abandon_fee_msat > Math.max(fee, own.abandonFeeMsat ?? 0)
  ) {
    fail(`abandon fee ${receipt.abandon_fee_msat} msats exceeds the signed one`);
  }
  // The node charges the price × count plus the fee, rounded up to whole msats.
  const want = Math.ceil(own.msatPerImage * own.count + fee);
  if (!isMsatAmount(receipt.cost_msats) || receipt.cost_msats !== want) {
    fail(`cost ${String(receipt.cost_msats)} msats is not ${want} (price × count + session fee)`);
  }
}

export function verifyReceipt(input: ReceiptVerificationInput): ReceiptVerificationResult {
  const { receipt, ownUsage } = input;
  const receiptJson = input.receiptJson ?? JSON.stringify(receipt);
  const receiptSigOk = verifySchnorrSignature(receiptJson, input.sig, input.pubkey);

  const rUsage = receipt.usage as unknown as {
    usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: unknown };
  };
  const cachedTokens = (u: Record<string, unknown> | undefined) =>
    tokenCount((u?.prompt_tokens_details as { cached_tokens?: unknown } | undefined)?.cached_tokens);
  const cacheWrites = (u: Record<string, unknown> | undefined) => cacheWriteTokens(u ?? {}, u?.prompt_tokens_details);
  const usageMatch =
    rUsage?.usage?.prompt_tokens === ownUsage.usage.prompt_tokens &&
    rUsage?.usage?.completion_tokens === ownUsage.usage.completion_tokens &&
    cachedTokens(rUsage?.usage as Record<string, unknown> | undefined) === cachedTokens(ownUsage.usage) &&
    cacheWrites(rUsage?.usage as Record<string, unknown> | undefined) === cacheWrites(ownUsage.usage) &&
    (receipt.model === ownUsage.model || (input.pinnedModel !== undefined && receipt.model === input.pinnedModel));

  // The node may charge less than its signed terms (cached input), never more.
  // Without a signed rate for the model there is no bound to check against,
  // so the cost cannot be accepted.
  const fee = Math.max(0, input.sessionFeeMsat ?? 0);
  let costWithinOffer = false;
  if (input.priceEntry && isMsatAmount(receipt.cost_msats)) {
    const maxMsats = maxChargeMsats(input.priceEntry, ownUsage.usage, fee);
    costWithinOffer = receipt.cost_msats <= maxMsats;
  }
  if (typeof receipt.session_fee_msat === "number" && receipt.session_fee_msat > fee) {
    costWithinOffer = false;
  }
  if (
    typeof receipt.abandon_fee_msat === "number" &&
    receipt.abandon_fee_msat > Math.max(fee, input.abandonFeeMsat ?? 0)
  ) {
    costWithinOffer = false;
  }
  return { receiptSigOk, usageMatch, costWithinOffer };
}

/**
 * A node-signed receipt as the client accepts it: the signature must verify
 * over the exact signed bytes, those bytes (not any unsigned envelope) are the
 * receipt, and it must name this session and this session's attestation.
 */
export function parseSignedReceipt(input: {
  receiptJson: string;
  sig?: string;
  pubkey?: string;
  sid: string;
  /** The attestation bytes the node signed (`a_json`, or the attestation as
   * the client serialized and verified it). The receipt must hash them. */
  attestationJson: string;
}): ConfidentialReceipt {
  if (!verifySchnorrSignature(input.receiptJson, input.sig, input.pubkey)) {
    throw new ReceiptVerificationError("receipt signature invalid");
  }
  let receipt: ConfidentialReceipt;
  try {
    receipt = JSON.parse(input.receiptJson) as ConfidentialReceipt;
  } catch {
    throw new ReceiptVerificationError("receipt_json is not valid JSON");
  }
  if (receipt.sid !== input.sid) {
    throw new ReceiptVerificationError(`receipt is for session ${receipt.sid}, not ${input.sid}`);
  }
  if (
    typeof receipt.attestation_hash !== "string" ||
    receipt.attestation_hash !== hex(sha256(new TextEncoder().encode(input.attestationJson)))
  ) {
    throw new ReceiptVerificationError("receipt is not bound to this session's attestation");
  }
  return receipt;
}

/**
 * The attestation's own fields must name this session: its sid and the two
 * handshake transcript hashes we computed ourselves. A validly signed
 * attestation of another session is not evidence about this one.
 *
 * The head-record commitment (`c_commit`) must be the one π_NK proved to us.
 * The other fields we can recompute from our own records are checked as well,
 * each when we have it: the hash of the certificate list the provider sent,
 * and the count and hash of every upstream byte the node relayed to us. A node cannot then sign one
 * account of the session for us and another for anyone it shows the
 * attestation to.
 */
export function checkAttestationBinding(
  attestationJson: string,
  own: {
    sid: string;
    thSH?: Uint8Array;
    thSF?: Uint8Array;
    /** Hex `c_commit` of the π_NK statement we verified (required). */
    cCommit?: string;
    /** SHA-256 of the provider's certificate DERs, concatenated in order. */
    certChainHash?: Uint8Array;
    /** Complete TLS records received from upstream (all content types). */
    serverRecords?: number;
    /** SHA-256 of every upstream byte received. */
    recvSha256?: Uint8Array;
  },
): void {
  let a: {
    sid?: unknown;
    th_sh?: unknown;
    th_sf?: unknown;
    c_commit?: unknown;
    cert_chain_hash?: unknown;
    server_records?: unknown;
    sha256_recv?: unknown;
  };
  try {
    a = JSON.parse(attestationJson) as typeof a;
  } catch {
    throw new ReceiptVerificationError("attestation is not valid JSON");
  }
  if (a === null || typeof a !== "object") {
    throw new ReceiptVerificationError("attestation is not an object");
  }
  if (a.sid !== own.sid) {
    throw new ReceiptVerificationError(`attestation is for session ${String(a.sid)}, not ${own.sid}`);
  }
  if (!own.thSH || !own.thSF) {
    throw new ReceiptVerificationError("no handshake transcript to check the attestation against");
  }
  if (a.th_sh !== hex(own.thSH) || a.th_sf !== hex(own.thSF)) {
    throw new ReceiptVerificationError("attestation names a different TLS handshake");
  }
  if (!own.cCommit) {
    throw new ReceiptVerificationError("no head-record commitment to check the attestation against");
  }
  if (a.c_commit !== own.cCommit) {
    throw new ReceiptVerificationError("attestation names a different head-record commitment");
  }
  if (!own.certChainHash) {
    throw new ReceiptVerificationError("no certificate chain hash to check the attestation against");
  }
  if (a.cert_chain_hash !== hex(own.certChainHash)) {
    throw new ReceiptVerificationError("attestation names a different certificate chain");
  }
  if (own.serverRecords !== undefined && a.server_records !== own.serverRecords) {
    throw new ReceiptVerificationError(
      `attestation counts ${String(a.server_records)} upstream records, we received ${own.serverRecords}`,
    );
  }
  if (own.recvSha256 && a.sha256_recv !== hex(own.recvSha256)) {
    throw new ReceiptVerificationError("attestation hashes different upstream bytes than we received");
  }
}

/**
 * The most a request outcome may cost under each reason, as the node computes
 * it (routstr-core `confidential_ws.py`: `_finalize_unsettled`, `_settle`,
 * `_refuse_unattested`). `before`: no `body_released` arrived for the request;
 * `after`: one did. `null`: the node never names that reason then.
 * `zero` nothing; `session_fee` the offer's session fee if still due (none
 * once the connection settled a request); `abandon_fee` max(the abandon fee,
 * the session fee if still due); `reservation` the announced reservation;
 * `disclosure` what the client's own disclosure implies (`disclosureCeiling`;
 * when the client tracks none, the abandon fee before `body_released` and
 * the reservation after it). `disclosed`: only after the client disclosed
 * (or accepted) the request's answer. The same table is in `tests/unit/fixtures/request-outcome-vectors.json`
 * (a copy of routstr-confidential `crypto/conformance`).
 */
export type Ceiling = "zero" | "session_fee" | "abandon_fee" | "reservation" | "disclosure" | null;
export const REQUEST_OUTCOME_RULES: Record<string, { before: Ceiling; after: Ceiling; disclosed?: boolean }> = {
  request_received: { before: null, after: "reservation" },
  settlement_failed: { before: "zero", after: "reservation" },
  settled_without_receipt: { before: "disclosure", after: "disclosure", disclosed: true },
  unattested: { before: "zero", after: "zero" },
  node_stopping: { before: "zero", after: "zero" },
  provider_refused: { before: "session_fee", after: null },
  provider_unreachable: { before: "zero", after: null },
  // The sidecar failed under the request: released in full, also after `body_released`.
  sidecar_failure: { before: "zero", after: "zero" },
  evicted: { before: "abandon_fee", after: null },
  request_abandoned: { before: "abandon_fee", after: null },
  not_started: { before: "zero", after: null },
};

/** The reasons a node names in a `request_outcome` (PROTOCOL-V3.md §12.10). */
export const REQUEST_OUTCOME_REASONS = new Set(Object.keys(REQUEST_OUTCOME_RULES));

/**
 * What the client disclosed (or accepted) for a request, as it saw it
 * itself. `refusal`: a `disclose_reset`; `error_head`: a `disclose_head` of
 * that status (`imagesMsat`: an image request's `msat_per_image × count`);
 * `usage`: the `disclose` of a chat 2xx, `usageMsat` its usage priced at the
 * frozen rates, no fee (`maxChargeMsats`); `images`: the `accept` of an image
 * 2xx, `imagesMsat` its `msat_per_image × count`.
 */
export type Disclosure =
  | { kind: "refusal" }
  | { kind: "error_head"; status: number; imagesMsat?: number }
  | { kind: "usage"; usageMsat: number }
  | { kind: "images"; imagesMsat: number };

/**
 * The most a settlement of the request may cost after the client's own
 * disclosure, by §12.10's table: a refusal the session fee if still due; an
 * error head 429/503/401/402/403 the session fee if still due, any other 4xx
 * the abandon fee, a 5xx the announced reservation (none announced: the
 * session fee if still due), the abandon fee before `body_released` (an image
 * request never more than its images and the abandon fee); a chat 2xx its
 * usage at the frozen rates, an image 2xx its images, each plus the session
 * fee if still due. Never above the abandon fee before `body_released`.
 * Undefined for a disclosure the client cannot price (the caller falls back).
 */
export function disclosureCeiling(
  d: Disclosure,
  bodyReleased: boolean,
  reservedMsats: number | undefined,
  sessionFeeMsat: number,
  abandonFeeMsat: number,
): number | undefined {
  const amount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
  let max: number;
  if (d.kind === "refusal") max = sessionFeeMsat;
  else if (d.kind === "error_head") {
    const s = d.status;
    if (!Number.isSafeInteger(s) || s < 400 || s > 599) return undefined;
    if ([401, 402, 403, 429, 503].includes(s)) max = sessionFeeMsat;
    else if (s < 500 || !bodyReleased) max = abandonFeeMsat;
    else max = reservedMsats ?? sessionFeeMsat;
    if (amount(d.imagesMsat)) max = Math.min(max, Math.ceil(d.imagesMsat + abandonFeeMsat));
  } else if (d.kind === "usage") {
    if (!amount(d.usageMsat)) return undefined;
    max = d.usageMsat + sessionFeeMsat;
  } else if (d.kind === "images") {
    if (!amount(d.imagesMsat)) return undefined;
    max = Math.ceil(d.imagesMsat + sessionFeeMsat);
  } else return undefined;
  return bodyReleased ? max : Math.min(max, abandonFeeMsat);
}

/** The request a client had open (neither refused nor settled) when the connection's last frame arrived. */
export interface OpenRequestView {
  n: number;
  /** The node accepted it (`request_ok`). */
  accepted: boolean;
  /** `request_ok.reserved_msats`, when the node announced it. */
  reservedMsats?: number;
  /** A `body_released` for it arrived. */
  bodyReleased: boolean;
  /** The client sent `disclose`, `disclose_head`, `disclose_reset` or `accept` for it (undefined: not tracked). */
  disclosed?: boolean;
  /** What it disclosed (undefined: not tracked). */
  disclosure?: Disclosure;
}

export interface RequestOutcomeContext {
  sid: string;
  framing: string;
  open?: OpenRequestView;
  /** The session fee if still due for this request (0 once the connection settled one). */
  sessionFeeMsat: number;
  /** max(the offer's abandon fee, the session fee if still due). */
  abandonFeeMsat: number;
  /** The last frame that carries the outcome (`closed` or `error`), when judged. */
  frame?: { type?: unknown; reason?: unknown; fault?: unknown };
  /** The deposit outcome on the same frame (parsed), when there is one. */
  deposit?: { outcome?: unknown; reason?: unknown };
}

/**
 * Why a node's signed outcome of a request it finalized without a receipt
 * (`request_outcome` on the connection's last frame, §12.9) deviates from
 * what the client saw, one entry per rule. `o` is the parsed
 * `request_outcome_json` (undefined: the frame carries none), `signed`
 * whether the node's signature over it verified. Detection only.
 */
export function requestOutcomeProblems(o: any, signed: boolean, c: RequestOutcomeContext): string[] {
  const open = c.open;
  if (o === undefined || o === null) {
    return open?.accepted ? [`no signed outcome for request ${open.n}, which the node accepted and did not settle`] : [];
  }
  const p: string[] = [];
  const shown = (v: unknown) => JSON.stringify(v ?? null).slice(0, 64);
  if (!signed) p.push("without a valid signature of the node");
  if (o.sid !== c.sid) p.push(`it names connection ${shown(o.sid)}`);
  if (o.http !== c.framing) p.push(`it names framing ${shown(o.http)}`);
  if (!open) p.push(`an outcome for request ${shown(o.n)}, though no request was open`);
  else if (o.n !== open.n) p.push(`it names request ${shown(o.n)}, the open one is ${open.n}`);
  if (o.outcome !== "charged" && o.outcome !== "released") p.push(`an outcome ${shown(o.outcome)}`);
  const rule =
    typeof o.reason === "string" && Object.prototype.hasOwnProperty.call(REQUEST_OUTCOME_RULES, o.reason)
      ? REQUEST_OUTCOME_RULES[o.reason]
      : undefined;
  if (!rule) p.push(`a reason ${shown(o.reason)}`);
  const cost = o.cost_msats;
  if (!(Number.isSafeInteger(cost) && cost >= 0)) {
    p.push(`a cost of ${shown(cost)}`);
    return p;
  }
  if ((o.outcome === "charged") !== cost > 0) p.push(`outcome ${shown(o.outcome)} with a cost of ${cost} msat`);
  let reserved: number | undefined;
  if (open?.reservedMsats !== undefined) {
    reserved = open.reservedMsats;
    if (o.reserved_msats !== open.reservedMsats) p.push(`reserved_msats ${shown(o.reserved_msats)}, request_ok announced ${open.reservedMsats}`);
    if (cost > open.reservedMsats) p.push(`a cost of ${cost} msat above the announced reservation of ${open.reservedMsats}`);
  } else if (Number.isSafeInteger(o.reserved_msats) && o.reserved_msats >= 0) {
    reserved = o.reserved_msats;
    if (cost > o.reserved_msats) p.push(`a cost of ${cost} msat above its own reservation of ${o.reserved_msats}`);
  }
  if (open && rule) {
    const ceiling = open.bodyReleased ? rule.after : rule.before;
    if (ceiling === null) {
      p.push(open.bodyReleased ? `reason ${shown(o.reason)} after body_released` : `reason ${shown(o.reason)}, though no body_released arrived`);
    } else {
      let max: number | undefined;
      if (ceiling === "zero") max = 0;
      else if (ceiling === "session_fee") max = c.sessionFeeMsat;
      else if (ceiling === "abandon_fee") max = c.abandonFeeMsat;
      else if (ceiling === "reservation") max = reserved;
      else {
        // What the client's own disclosure implies; untracked, the outer bound.
        max = open.disclosure
          ? disclosureCeiling(open.disclosure, open.bodyReleased, open.reservedMsats, c.sessionFeeMsat, c.abandonFeeMsat)
          : undefined;
        if (max === undefined) max = open.bodyReleased ? reserved : c.abandonFeeMsat;
      }
      if (max !== undefined && cost > max) p.push(`a cost of ${cost} msat with reason ${shown(o.reason)} (at most ${max} msat)`);
    }
    if (rule.disclosed && open.disclosed === false) p.push(`reason ${shown(o.reason)}, though the client disclosed nothing for request ${open.n}`);
  }
  // The outcome against the frame that carries it.
  if (cost > 0 && c.deposit?.outcome === "charged") {
    p.push("a charge on the same frame as a charged deposit (the deposit is the price of the request it abandoned)");
  }
  const f = c.frame;
  if (f && cost > 0 && o.reason === "request_abandoned" && f.type === "error" && (f.fault === "node" || f.fault === "upstream")) {
    p.push(`the abandon fee after a fault of the ${f.fault === "node" ? "node" : "provider"}`);
  }
  if (f) {
    const evictedFrame = f.type === "closed" && f.reason === "evicted";
    if (evictedFrame && o.reason !== "evicted") p.push(`reason ${shown(o.reason)} on an eviction (the request of an evicted connection is released as "evicted")`);
    if (!evictedFrame && o.reason === "evicted") p.push('reason "evicted", but the last frame is not `closed` `evicted`');
  }
  return p;
}
