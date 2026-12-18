import { bech32 } from "@scure/base";

/** Secret-safe failure reason for a provider invoice the SDK cannot authorize. */
export const INVALID_BOLT11_AMOUNT = "Provider BOLT11 invoice is invalid, amountless, or does not match the authorized amount";

// BOLT11 encodes the amount in BTC. Use integer msats for the comparison.
const MSATS_PER_UNIT = { "": 100_000_000_000n, m: 100_000_000n, u: 100_000n, n: 100n };

/** Checks the invoice envelope and amount; the wallet/mint validates the payment and signature. */
export function bolt11MatchesAmount(invoice: string, expectedAmountSats: number): boolean {
  if (!Number.isSafeInteger(expectedAmountSats) || expectedAmountSats <= 0) return false;

  // BOLT11 drops Bech32's standard 90-character limit. decodeUnsafe still checks the
  // checksum and case but suppresses decoder errors that can echo the invoice.
  const decoded = bech32.decodeUnsafe(invoice, false);
  // At minimum the data part has a 7-word timestamp and a 104-word signature.
  if (!decoded || decoded.words.length < 111) return false;
  const match = /^ln(?:bc|tb|tbs|bcrt)([1-9][0-9]*)([munp]?)$/.exec(decoded.prefix);
  if (!match) return false;

  const amount = BigInt(match[1]);
  const multiplier = match[2];
  // One pico-BTC is 0.1 msat; BOLT11 disallows sub-msat amounts.
  if (multiplier === "p" && amount % 10n !== 0n) return false;
  const amountMsats = multiplier === "p"
    ? amount / 10n
    : amount * MSATS_PER_UNIT[multiplier as keyof typeof MSATS_PER_UNIT];
  return amountMsats === BigInt(expectedAmountSats) * 1_000n;
}
