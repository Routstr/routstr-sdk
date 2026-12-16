import { bech32 } from "@scure/base";

/** Synthetic, checksummed BOLT11 envelope for mocked payment flows. Not payable. */
export function bolt11WithHrp(hrp: string, id = "test"): string {
  const description = bech32.toWords(new TextEncoder().encode(id));
  return bech32.encode(hrp, [
    ...Array<number>(7).fill(0), // timestamp
    1, 1, 20, ...Array<number>(52).fill(0), // payment hash
    16, 1, 20, ...Array<number>(52).fill(0), // payment secret
    13, description.length >> 5, description.length & 31, ...description,
    ...Array<number>(104).fill(0), // placeholder signature
  ], false);
}

export function bolt11Fixture(id: string, amountSats = 100): string {
  return bolt11WithHrp(`lnbc${amountSats * 10}n`, id);
}
