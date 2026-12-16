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
 * Explicit Lightning melt fee reserve. The wallet must hold the invoice amount
 * plus this reserve; sizing subtracts it before computing the wallet fraction
 * and cap.
 */
export const DEFAULT_LIGHTNING_MAX_FEE_SATS = 10;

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
  /** What one deposit can actually draw from, per rail. */
  walletSpendableSats: number;
  policy: TopupSizingPolicy;
}

/** Sizing context passed to Lightning funding when no exact amount is fixed. */
export interface LightningSizingRequest {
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

  return {
    targetTotalSats,
    desiredDepositSats,
    depositSats,
    neededDepositSats,
    sufficient,
  };
}
