import { bech32, bech32m } from "@scure/base";
import { describe, expect, it } from "vitest";
import { bolt11MatchesAmount } from "../../wallet/bolt11Amount";
import { bolt11WithHrp } from "../fixtures/bolt11";

// Signed "cup of coffee" vector from BOLT #11.
const COFFEE = "lnbc2500u1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpu9qrsgquk0rl77nj30yxdy8j9vdx85fkpmdla2087ne0xh8nhedh8w27kyke0lp53ut353s06fv3qfegext0eh0ymjpf39tuven09sam30g4vgpfna3rh";

const EXACT = bolt11WithHrp("lnbc1u");

describe("BOLT11 amount authorization", () => {
  it("accepts a signed BOLT11 spec vector in either Bech32 case", () => {
    expect(bolt11MatchesAmount(COFFEE, 250_000)).toBe(true);
    expect(bolt11MatchesAmount(COFFEE.toUpperCase(), 250_000)).toBe(true);
  });

  it.each([
    ["lnbc1", 100_000_000],
    ["lntb1m", 100_000],
    ["lntbs101u", 10_100],
    ["lnbcrt1010n", 101],
    ["lnbc1010000p", 101],
  ])("matches the exact whole-satoshi amount in %s", (hrp, sats) => {
    const invoice = bolt11WithHrp(hrp);
    expect(bolt11MatchesAmount(invoice, sats)).toBe(true);
    expect(bolt11MatchesAmount(invoice, sats + 1)).toBe(false);
  });

  it.each([
    ["amountless", bolt11WithHrp("lnbc")],
    ["zero", bolt11WithHrp("lnbc0u")],
    ["leading zero", bolt11WithHrp("lnbc01u")],
    ["unknown network", bolt11WithHrp("lnfake1u")],
    ["unknown multiplier", bolt11WithHrp("lnbc1x")],
    ["fractional sat", bolt11WithHrp("lnbc1000010p")], // 100_001 msat
    ["fractional msat", bolt11WithHrp("lnbc1000001p")], // never truncate to 100_000 msat
    ["wrong checksum", `${EXACT.slice(0, -1)}${EXACT.endsWith("q") ? "p" : "q"}`],
    ["wrong encoding", bech32m.encode("lnbc1u", bech32.decode(EXACT, false).words, false)],
    ["truncated envelope", bech32.encode("lnbc1u", [0], false)],
    ["mixed case", `L${EXACT.slice(1)}`],
    ["trailing newline", `${EXACT}\n`],
  ])("rejects a BOLT11 with %s", (_label, invoice) => {
    expect(bolt11MatchesAmount(invoice, 100)).toBe(false);
  });

  it.each([NaN, Infinity, -100, 0, 0.1, Number.MAX_SAFE_INTEGER + 1])(
    "rejects an invalid authorized sat amount: %s",
    (sats) => expect(bolt11MatchesAmount(EXACT, sats)).toBe(false),
  );
});
