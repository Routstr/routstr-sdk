import { getTokenMetadata } from "@cashu/cashu-ts";
import type {
  OfflineSendOutcome,
  OfflineSendPolicy,
  OfflineTokenRef,
  WalletAdapter,
} from "./interfaces";
import type { SdkLogger } from "../core/types";

/**
 * A no-swap send hands over whole proofs, so the token can be worth more than
 * the amount asked for. The overpay is only acceptable while it stays small
 * against the wallet it comes out of: at 3x the cap, the worst case is three
 * times the requested amount, and the SDK only allows it while that worst case
 * is under half of the largest mint balance. Above that it stays online and
 * pays the requested amount exactly.
 */
export const OFFLINE_OVERPAY_CAP = 3;

/** The 3x token must stay strictly below this share of the largest balance. */
export const OFFLINE_BALANCE_SHARE = 0.5;

/** No no-swap send: the spend goes through the normal swap. */
export const ONLINE_ONLY: OfflineSendPolicy = { enabled: false, overpayCap: 1 };

/**
 * Decide whether a spend of `amount` may hand over up to 3x in whole proofs.
 *
 * `maxMintBalance` is the largest single-mint balance, in sats. The rule is
 * deliberately conservative: a wallet that would spend a large share of its
 * biggest balance on one token swaps for the exact amount instead.
 */
export function offlineSendPolicyFor(
  amount: number,
  maxMintBalance: number
): OfflineSendPolicy {
  if (!Number.isFinite(amount) || amount <= 0) return ONLINE_ONLY;
  if (!Number.isFinite(maxMintBalance) || maxMintBalance <= 0) {
    return ONLINE_ONLY;
  }
  const worstCase = amount * OFFLINE_OVERPAY_CAP;
  return worstCase < maxMintBalance * OFFLINE_BALANCE_SHARE
    ? { enabled: true, overpayCap: OFFLINE_OVERPAY_CAP }
    : ONLINE_ONLY;
}

/** Face value and mint of an encoded token, or null when it cannot be read. */
export function readTokenFaceValue(
  token: string
): { amount: number; mint?: string } | null {
  try {
    const metadata = getTokenMetadata(token);
    return { amount: metadata.amount.toNumber(), mint: metadata.mint };
  } catch {
    return null;
  }
}

export interface OfflineSendAttempt {
  walletAdapter: WalletAdapter;
  mintUrl: string;
  /** Requested amount in the mint's unit (sats; offline sends are sat-only). */
  amount: number;
  policy: OfflineSendPolicy;
  p2pkPubkey?: string;
  /** Unit of the selected mint, when known. */
  unit?: "sat" | "msat";
  signal?: AbortSignal;
  logger?: SdkLogger;
}

/**
 * Ask the wallet for a no-swap token. Returns `null` when the caller must use
 * the normal send instead: the policy is off, the wallet cannot do it, or the
 * request cannot be honoured without a swap.
 *
 * A token that comes back is always returned to the caller — including one
 * above the cap — because discarding a token that already exists loses money.
 * A cap violation is logged and flagged so the caller can report it.
 */
export async function tryOfflineSend(
  attempt: OfflineSendAttempt
): Promise<OfflineSendOutcome | null> {
  const {
    walletAdapter: adapter,
    mintUrl,
    amount,
    policy,
    p2pkPubkey,
    unit,
    signal,
    logger,
  } = attempt;

  if (!policy.enabled) return null;
  // Locking a token to a pubkey needs mint-issued P2PK proofs.
  if (p2pkPubkey) return null;
  // Whole-proof selection here is sats; msat wallets keep the swap path.
  if (unit === "msat") return null;

  const send = adapter.sendTokenOffline;
  if (typeof send !== "function") return null;
  if (adapter.supportsOfflineSend && !adapter.supportsOfflineSend()) return null;

  const outcome = await send.call(adapter, mintUrl, amount, {
    overpayCap: policy.overpayCap,
    ...(signal ? { signal } : {}),
  });

  if (!outcome || typeof outcome.token !== "string" || !outcome.token) {
    throw new Error("Offline send returned no token");
  }

  const decoded = readTokenFaceValue(outcome.token);
  const mode: "offline" | "online" =
    outcome.mode ?? (outcome.operationId ? "offline" : "online");
  const faceValue = decoded?.amount ?? outcome.amount;

  if (!Number.isSafeInteger(faceValue) || faceValue <= 0) {
    throw new Error("Offline send returned a token with an unreadable amount");
  }

  if (mode === "online") {
    // The adapter swapped instead. Nothing to settle; the token is exact.
    return {
      token: outcome.token,
      mintUrl: outcome.mintUrl || mintUrl,
      amount: faceValue,
      mode,
    };
  }

  if (!outcome.operationId) {
    throw new Error(
      "Offline send returned no operation id, so it cannot be settled"
    );
  }

  if (decoded?.mint && !sameMint(decoded.mint, mintUrl)) {
    throw new Error(
      `Offline send returned a token from ${decoded.mint}, not ${mintUrl}`
    );
  }

  const cap = Math.floor(amount * policy.overpayCap);
  const capViolated = Number.isSafeInteger(cap) && faceValue > cap;
  if (capViolated) {
    logger?.error(
      `Offline send returned ${faceValue} sats for a ${amount} sat request, above the ${policy.overpayCap}x cap (${cap} sats); keeping the token`,
      { mintUrl, operationId: outcome.operationId }
    );
  }

  return {
    token: outcome.token,
    mintUrl: outcome.mintUrl || mintUrl,
    amount: faceValue,
    mode,
    operationId: outcome.operationId,
    ...(capViolated ? { capViolated: true as const } : {}),
  };
}

/** Trailing slashes are the only difference mints reliably disagree on. */
function sameMint(a: string, b: string): boolean {
  return a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
}

/** The unsettled operation behind an offline token, if there is one. */
export function offlineRefOf(
  outcome: OfflineSendOutcome | undefined
): OfflineTokenRef | undefined {
  if (!outcome?.operationId || outcome.mode !== "offline") return undefined;
  return { operationId: outcome.operationId, mintUrl: outcome.mintUrl };
}
