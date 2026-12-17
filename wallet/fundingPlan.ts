import { validFeeCap, lightningFeeReserveSats, maxLightningInvoiceSats } from "./topupSizing";

/** Plan pinned deposits without wallet I/O. Only split for a real shortfall. */
/** How a deposit reaches the provider key. */
export type FundingRail = "cashu" | "lightning";

/** One funded mint, as the caller currently sees it. */
export interface FundingSource {
  mintUrl: string;
  /**
   * Spendable balance in whole sats: the mint's unit already converted to sats
   * and floored. The planner never reads the wallet itself.
   */
  balanceSats: number;
  /** The whole source is unusable for this operation (failover ban, operator exclusion). */
  excluded?: boolean;
  /**
   * The provider accepts Cashu tokens minted here. Defaults to `true`, which is
   * what an unknown provider mint list means in this SDK: any funded mint may
   * be offered.
   */
  cashuAccepted?: boolean;
  /**
   * Cashu from this mint is throttled upstream. Melt payment from it is
   * unaffected, so only the Cashu rail is disabled.
   */
  cashuRateLimited?: boolean;
  /**
   * A BOLT11 melt may be paid from this mint (the wallet adapter supports
   * `sendBolt11`). Defaults to `false`: Lightning funding is opt-in.
   */
  lightningAvailable?: boolean;
}

export interface FundingPlanInput {
  /** Sats that must be credited for this request. Positive; rounded up. */
  requiredSats: number;
  /**
   * Total the caller would like credited when affordable (bootstrap margin, a
   * proportional target, ...). Defaults to `requiredSats`. Values below
   * `requiredSats` are raised to it: a buffer is optional, the requirement is
   * not.
   */
  preferredSats?: number;
  /**
   * Mint the caller would like used when it can cover the deposit (the active
   * mint, or the mint the request already selected). Only a tie-breaker.
   */
  preferredMintUrl?: string;
  /**
   * Smallest deposit worth a Lightning melt, in sats. When the final leg is
   * smaller, sats are shifted back into the preceding leg if both stay valid.
   */
  minimumLegSats?: number;
  /**
   * Fee ceiling that must fit on the paying mint for each Lightning leg, and
   * the `maxFee` its melt is dispatched with. Defaults to the amount-scaled upstream reserve.
   */
  lightningFeeReserveSats?: number;
  /** Upper bound on deposits; extra sources are ignored. */
  maxLegs?: number;
  sources: FundingSource[];
}

/** A single pinned deposit the caller must execute in order. */
export interface FundingLeg {
  rail: FundingRail;
  /** The mint the deposit must be spent/melted from. Pin it: do not re-select. */
  mintUrl: string;
  /** Sats this leg credits to the provider key. */
  amountSats: number;
  /**
   * Lightning only: fee ceiling reserved on `mintUrl` on top of the amount.
   *
   * An explicit `0` is a real ceiling and is preserved.
   */
  maxFeeSats?: number;
}

export type FundingPlanFailureReason =
  /** `requiredSats` was not a positive, finite number. */
  | "invalid-request"
  /** The usable balances cannot cover `requiredSats`. */
  | "insufficient-balance"
  /** No source may be spent at all (all excluded, or every rail unavailable). */
  | "no-fundable-source";

export type FundingPlan =
  | {
      feasible: true;
      legs: FundingLeg[];
      /** Sats the legs credit in total (fees excluded; the paying mint charges those). */
      totalSats: number;
      /** True when the plan deposits the preferred total rather than the bare requirement. */
      includesPreferredBuffer: boolean;
    }
  | {
      feasible: false;
      reason: FundingPlanFailureReason;
      requiredSats: number;
      /** Upper bound of usable sats across all sources (net of Lightning reserves). */
      spendableSats: number;
      /** Largest spendable Cashu balance among the provider's accepted mints. */
      largestCashuSats: number;
      largestCashuMintUrl: string;
      /** Mints the caller said the provider accepts. */
      acceptedMints: string[];
    };

interface Candidate {
  mintUrl: string;
  rail: FundingRail;
  capacity: number;
}

/** Cashu dominates a melt on the same mint: at least as much capacity, no melt fee. */
function candidates(sources: FundingSource[], maxFee?: number): Candidate[] {
  const seen = new Set<string>();
  const result: Candidate[] = [];
  for (const source of sources) {
    const { mintUrl, balanceSats } = source;
    if (!mintUrl || seen.has(mintUrl)) continue;
    seen.add(mintUrl);
    if (source.excluded || !Number.isFinite(balanceSats) || balanceSats < 1) continue;
    if (source.cashuAccepted !== false && !source.cashuRateLimited) {
      result.push({ mintUrl, rail: "cashu", capacity: Math.floor(balanceSats) });
    } else if (source.lightningAvailable) {
      const capacity = maxLightningInvoiceSats(balanceSats, maxFee);
      if (capacity > 0) result.push({ mintUrl, rail: "lightning", capacity });
    }
  }
  return result;
}

export function combinedSpendableSats(sources: FundingSource[], maxFee?: number): number {
  return candidates(sources, maxFee).reduce((sum, mint) => sum + mint.capacity, 0);
}

export function planFunding(input: FundingPlanInput): FundingPlan {
  const required = Math.ceil(input.requiredSats);
  const preferred = Math.max(required, Math.ceil(input.preferredSats ?? required));
  const maxFee = input.lightningFeeReserveSats;
  const limit = input.maxLegs ?? 4;
  const minimum = Math.max(1, Math.ceil(input.minimumLegSats ?? 7));
  const available = candidates(input.sources, maxFee).sort((a, b) =>
    b.capacity - a.capacity || Number(b.mintUrl === input.preferredMintUrl) - Number(a.mintUrl === input.preferredMintUrl));
  const cashu = available.filter(m => m.rail === "cashu");
  const lightning = available.filter(m => m.rail === "lightning");
  const failure = (reason: FundingPlanFailureReason): FundingPlan => ({
    feasible: false, reason, requiredSats: Number.isFinite(required) ? required : 0,
    spendableSats: available.reduce((sum, m) => sum + m.capacity, 0),
    largestCashuSats: cashu[0]?.capacity ?? 0,
    largestCashuMintUrl: cashu[0]?.mintUrl ?? "",
    acceptedMints: cashu.map(m => m.mintUrl),
  });
  if (!Number.isSafeInteger(required) || required < 1 || !Number.isSafeInteger(preferred) ||
      !Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(minimum) ||
      !validFeeCap(maxFee)) return failure("invalid-request");
  if (!available.length) return failure("no-fundable-source");

  const leg = ({ rail, mintUrl }: Candidate, amountSats: number): FundingLeg => ({
    rail, mintUrl, amountSats,
    ...(rail === "lightning" ? { maxFeeSats: maxFee ?? lightningFeeReserveSats(amountSats) } : {}),
  });
  // Never pay a melt fee solely to reach the optional buffer.
  for (const group of [cashu, lightning]) {
    for (const target of [preferred, required]) {
      const mint = group.find(m => m.mintUrl === input.preferredMintUrl && m.capacity >= preferred)
        ?? group.find(m => m.capacity >= target);
      if (mint) {
        const totalSats = Math.min(preferred, mint.capacity);
        return { feasible: true, legs: [leg(mint, totalSats)], totalSats, includesPreferredBuffer: totalSats === preferred };
      }
    }
  }

  // Largest capacities establish the minimum number of legs. For that count,
  // substitute Cashu for melts whenever the resulting plan still fits.
  const selected: Candidate[] = [];
  let capacity = 0;
  for (const mint of available) {
    if (capacity >= required || selected.length === limit) break;
    selected.push(mint);
    capacity += mint.capacity;
  }
  if (capacity < required) return failure("insufficient-balance");
  let cashCount = selected.filter(m => m.rail === "cashu").length;
  let meltCount = selected.length - cashCount;
  while (cashCount < cashu.length && meltCount > 0) {
    const next = capacity + cashu[cashCount].capacity - lightning[meltCount - 1].capacity;
    if (next < required) break;
    capacity = next;
    cashCount++;
    meltCount--;
  }
  const ordered = [...cashu.slice(0, cashCount), ...lightning.slice(0, meltCount)];
  const amounts = ordered.map(m => m.capacity);
  const last = amounts.length - 1;
  amounts[last] -= capacity - required;
  if (ordered[last].rail === "lightning" && amounts[last] < minimum) {
    const shift = Math.min(minimum - amounts[last], amounts[last - 1] - minimum, capacity - required);
    if (shift > 0) {
      amounts[last - 1] -= shift;
      amounts[last] += shift;
    }
  }
  return { feasible: true, legs: ordered.map((mint, i) => leg(mint, amounts[i])),
    totalSats: required, includesPreferredBuffer: false };
}
