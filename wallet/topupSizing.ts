/**
 * Proportional top-up sizing.
 *
 * Automatic funding fills a provider API key to a *total balance target*:
 * enough to cover the request, up to `maxMultiplier × required`, but never
 * more than `balanceFraction` of the spendable wallet can suggest. The wallet
 * budget is a soft target; the request minimum and the node's minimum deposit
 * stay hard floors.
 */

export interface TopupSizingPolicy {
  /** Base target multiplier and proactive safety margin (1.4). */
  margin: number;
  /** Hard ceiling for the total provider-key target (3). */
  maxMultiplier: number;
  /** Fraction of spendable wallet to aim for (0.20). */
  balanceFraction: number;
  /** Small-deposit floor as a fraction of the request price (0.21 or 0.21×1.4). */
  minimumFraction: number;
  /** Smallest deposit a token or melt is worth (7 sats). */
  minimumDeposit: number;
}

export const TOPUP_MARGIN = 1.4;
export const MAX_TOPUP_MULTIPLIER = 3;
export const BALANCE_FRACTION = 0.2;
export const PROACTIVE_TOPUP_MIN_FRACTION = 0.21;
/** The 402 path keeps its existing `0.21 × 1.4` small-deposit floor. */
export const REACTIVE_TOPUP_MIN_FRACTION = 0.21 * TOPUP_MARGIN;
export const MIN_DEPOSIT_SATS = 7;
/**
 * Lightning melt fee reserve/cap policy. Standard NUT-05 mints quote a
 * fee_reserve proportional to the invoice amount, so automatic sizing scales
 * it instead of using a flat cap that rejects larger melts. Mints commonly
 * quote a 4-sat floor for small invoices (e.g. 21mint.me), so the minimum
 * cap must cover that or every small top-up is refused before melting.
 */
export const LIGHTNING_FEE_RESERVE_RATE = 0.03;
export const LIGHTNING_MIN_FEE_RESERVE_SATS = 4;

export function validFeeCap(value: number | undefined): boolean {
  return value === undefined || (Number.isSafeInteger(value) && value >= 0);
}

export function lightningFeeReserveSats(amountSats: number): number {
  const amount = Number.isFinite(amountSats) ? Math.max(0, amountSats) : 0;
  return Math.max(LIGHTNING_MIN_FEE_RESERVE_SATS, Math.ceil(amount * LIGHTNING_FEE_RESERVE_RATE));
}

/**
 * Largest invoice amount whose amount + fee reserve fits in `walletBalanceSats`.
 * With a fixed `maxFee`, that cap is reserved up front; otherwise binary-search
 * the amount-scaled reserve so exact boundaries (e.g. 100 + 3 = 103) fit and
 * the fee/deposit calculation cannot oscillate.
 */
export function maxLightningInvoiceSats(
  walletBalanceSats: number,
  maxFee?: number,
): number {
  const balance = wholeSats(walletBalanceSats);
  if (maxFee !== undefined) return Math.max(0, balance - wholeSats(maxFee));
  let low = 0;
  let high = balance;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (mid + lightningFeeReserveSats(mid) <= balance) low = mid;
    else high = mid - 1;
  }
  return low;
}

export const PROPORTIONAL_TOPUP_POLICY: TopupSizingPolicy = {
  margin: TOPUP_MARGIN,
  maxMultiplier: MAX_TOPUP_MULTIPLIER,
  balanceFraction: BALANCE_FRACTION,
  minimumFraction: PROACTIVE_TOPUP_MIN_FRACTION,
  minimumDeposit: MIN_DEPOSIT_SATS,
};

export const REACTIVE_TOPUP_POLICY: TopupSizingPolicy = {
  ...PROPORTIONAL_TOPUP_POLICY,
  minimumFraction: REACTIVE_TOPUP_MIN_FRACTION,
};

export interface TopupSizingInput {
  requiredSats: number;
  /** Provider API-key balance, already net of reservations. */
  providerKeyAvailableSats: number;
  /** Eligible wallet liquidity after per-mint fee reserves. */
  walletSpendableSats: number;
  policy: TopupSizingPolicy;
}

/** Sizing context passed to Lightning funding when no exact amount is fixed. */
export interface LightningSizingRequest {
  /** Combined eligible funding budget; the payer still clamps each invoice to its own mint. */
  walletSpendableSats?: number;
  /** Mints excluded on every rail (hard rejection); Cashu-only exclusions may still pay a melt. */
  excludeMints?: string[];
  requiredSats: number;
  providerKeyAvailableSats: number;
  policy: TopupSizingPolicy;
}

export interface TopupSizingResult {
  /** Total provider-key balance target before clamping to the wallet. */
  targetTotalSats: number;
  /** Deposit implied by the target/floors, before clamping to the wallet. */
  desiredDepositSats: number;
  /** Deposit to use when `sufficient`; otherwise `desiredDepositSats`. */
  depositSats: number;
  /**
   * Amount to probe on the Cashu rail. When sufficient it equals the clamped
   * deposit; when insufficient and the request still needs funds it is the
   * minimum useful requirement so mint classification can report
   * rate-limited-mint / no-compatible-mint instead of early plain exhaustion.
   */
  cashuAttemptSats: number;
  /** Minimum deposit that covers this request (required − key available). */
  neededDepositSats: number;
  /** True when the wallet can cover the needed deposit and minimum deposit. */
  sufficient: boolean;
}

/** Floor `msat`/fraction math to whole sats before clamping to a budget. */
const wholeSats = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;

/** Deposit sats round up so a fraction of a sat never leaves the target short. */
const ceilSats = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.ceil(value)) : 0;

export function computeTopupSizing(input: TopupSizingInput): TopupSizingResult {
  const { policy } = input;
  const required = Number.isFinite(input.requiredSats)
    ? Math.max(0, input.requiredSats)
    : 0;
  // Keep a negative available balance: an over-reserved key needs more to
  // reach the target, and clamping it to 0 would shrink the deposit.
  const available = Number.isFinite(input.providerKeyAvailableSats)
    ? input.providerKeyAvailableSats
    : 0;
  const spendable = wholeSats(input.walletSpendableSats);

  const baseTarget = Math.ceil(required * policy.margin);
  const maxTarget = Math.max(baseTarget, Math.ceil(required * policy.maxMultiplier));
  const walletBudget = wholeSats(spendable * policy.balanceFraction);
  const targetTotalSats = Math.min(maxTarget, Math.max(baseTarget, walletBudget));

  const depositFloor = Math.max(
    Math.ceil(policy.minimumFraction * required),
    wholeSats(policy.minimumDeposit),
  );
  const neededDepositSats = Math.max(0, Math.ceil(required - available));

  if (available >= targetTotalSats) {
    return {
      targetTotalSats,
      desiredDepositSats: 0,
      depositSats: 0,
      cashuAttemptSats: 0,
      neededDepositSats,
      sufficient: true,
    };
  }

  const desiredDepositSats = ceilSats(
    Math.max(targetTotalSats - available, depositFloor),
  );
  const minimumUseful = Math.max(neededDepositSats, wholeSats(policy.minimumDeposit));
  const sufficient = spendable >= minimumUseful;
  const depositSats = sufficient
    ? Math.min(desiredDepositSats, spendable)
    : desiredDepositSats;
  const cashuAttemptSats = sufficient
    ? depositSats
    : neededDepositSats > 0
      ? minimumUseful
      : desiredDepositSats;

  return {
    targetTotalSats,
    desiredDepositSats,
    depositSats,
    cashuAttemptSats,
    neededDepositSats,
    sufficient,
  };
}
