import { isProviderMintUnavailable, type ParsedCoreError } from "../core/errorTypes";

/** One provider attempt owns these lists, including its probes, top-ups and inference retries. */
export interface MintExclusions {
  /** Hard rejections block both Cashu and Lightning. */
  excludeMints: string[];
  /** Temporary failures block Cashu even if the provider's cooldown has already expired. */
  cashuExcludeMints: string[];
}

/** Preserve the request's lists across async continuations, never the caller's other fields. */
export function mintExclusions({ excludeMints = [], cashuExcludeMints = [] }: Partial<MintExclusions> = {}): MintExclusions {
  return { excludeMints, cashuExcludeMints };
}

/** Record a recovered rejection once. Only a new exclusion can authorize another rotation. */
export function excludeRejectedMint(scope: MintExclusions, mint: string, error: ParsedCoreError): boolean {
  const blocked = isProviderMintUnavailable(error) ? scope.cashuExcludeMints : scope.excludeMints;
  if (scope.excludeMints.includes(mint) || blocked.includes(mint)) return false;
  blocked.push(mint);
  return true;
}

/**
 * Record a timed-out mint once as a Cashu-only exclusion. An unanswered deposit
 * is evidence about the mint, not a hard rejection: the same mint may still pay
 * a Lightning melt, so only the Cashu rail is blocked for this attempt.
 */
export function excludeTimedOutMint(scope: MintExclusions, mint: string): boolean {
  if (scope.excludeMints.includes(mint) || scope.cashuExcludeMints.includes(mint)) return false;
  scope.cashuExcludeMints.push(mint);
  return true;
}
