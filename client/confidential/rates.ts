/**
 * The rates of a chat model in a signed offer (msat per 1000 tokens) and what
 * they make of a prompt (PROTOCOL-V3.md §12.1, §12.10). Pure: no imports.
 */

export interface ConfidentialRates {
  /** msats per 1k input tokens. */
  in: number;
  /** msats per 1k cached input tokens. */
  cached_in?: number;
  /** msats per 1k prompt tokens written to the provider's prompt cache. */
  cache_write?: number;
  /** msats per 1k output tokens. */
  out: number;
}

/** The rates of a whole request whose prompt has more than `above` tokens (§12.1). */
export interface ConfidentialPriceTier extends Required<ConfidentialRates> {
  above: number;
}

export interface ConfidentialPriceEntry extends ConfidentialRates {
  /** Higher rates of long prompts, by rising `above`; absent when one set of rates holds. */
  tiers?: ConfidentialPriceTier[];
}

/** The lowest threshold a tier may have: an ordinary conversation is billed at the entry's own rates. */
export const MIN_TIER_ABOVE = 32_000;
export const MAX_TIERS = 4;

/**
 * The rates a request with `promptTokens` prompt tokens (the provider's
 * count, cached reads and writes included) is billed at, all its tokens:
 * those of the last tier with `above` < `promptTokens`, else the entry's own.
 */
export function ratesForPrompt(entry: ConfidentialPriceEntry, promptTokens: number): ConfidentialRates & { above?: number } {
  let rates: ConfidentialRates & { above?: number } = entry;
  for (const t of entry.tiers ?? []) if (promptTokens > t.above) rates = t;
  return rates;
}

/**
 * The usage part of a chat reservation (msat, §12.10): a prompt of `limit`
 * tokens, all of it possibly cache writes, and `completionTokens` output, at
 * the entry's rates; with `tiers` the dearest of the entry's own rates and
 * each tier's, with the longest prompt those rates cover.
 */
export function reservationUsageMsats(entry: ConfidentialPriceEntry, limit: number, completionTokens: number): number {
  const rows: ConfidentialRates[] = [entry];
  const ends: number[] = [];
  for (const t of entry.tiers ?? []) {
    if (!(t.above < limit)) break;
    ends.push(t.above);
    rows.push(t);
  }
  ends.push(limit);
  return Math.max(
    ...rows.map((r, i) => Math.ceil((ends[i]! * Math.max(r.in, r.cache_write ?? 0) + completionTokens * r.out) / 1000)),
  );
}
