import { describe, expect, it, vi } from "vitest";
import type { Bolt11PaymentResult, WalletAdapter } from "../../wallet/interfaces";

const mintUrl = "https://mint.invalid";
const quoteId = "01a2697f-0526-744d-8ab8-f503f511510d";

/** The minimum an adapter must implement; `sendBolt11` is deliberately absent. */
const cashuOnly: WalletAdapter = {
  getBalances: async () => ({ [mintUrl]: 1000 }),
  getMintUnits: () => ({ [mintUrl]: "sat" }),
  getActiveMintUrl: () => mintUrl,
  sendToken: async () => "cashu_test",
  receiveToken: async () => ({ success: true, amount: 1, unit: "sat" }),
};

// Real shapes, not wishful ones. The melt behind `rout history -i 15510` settled
// on a `PAID` quote; its preimage lived on the operation, not the history row.
// Both variants therefore have to be representable.
const paidWithoutPreimage = {
  state: "paid",
  mintUrl,
  quoteId,
  amount: 50,
  unit: "sat",
  feePaid: 2,
  changeAmount: 0,
} satisfies Bolt11PaymentResult;

const paidWithPreimage = {
  ...paidWithoutPreimage,
  preimage: "63678a4a7f20f10bd2ce280445ad426674ca7ce19e6fc9f1c631cce300f8c2eb",
  operationId: "orEnkTQruu5nb7UjFy5i2g",
} satisfies Bolt11PaymentResult;

const pendingWithQuote = { state: "pending", mintUrl, quoteId } satisfies Bolt11PaymentResult;
const pendingWithoutQuote = { state: "pending", mintUrl } satisfies Bolt11PaymentResult;
const failedMelt = {
  state: "failed",
  mintUrl,
  quoteId,
  reason: "Recovered: Swap never executed, released original proofs",
} satisfies Bolt11PaymentResult;

describe("Bolt11PaymentResult", () => {
  it("carries the ids and units a settled melt is reconciled by", () => {
    expect(paidWithoutPreimage).toMatchObject({
      state: "paid",
      mintUrl,
      quoteId,
      amount: 50,
      unit: "sat",
      feePaid: 2,
    });
    expect(pendingWithoutQuote.quoteId).toBeUndefined();
    // A preimage is a receipt, never the success signal.
    expect("preimage" in paidWithoutPreimage).toBe(false);
    expect(paidWithPreimage.preimage).toBeTypeOf("string");
  });

  it("keeps fee off every outcome that is not a settlement", () => {
    const fee = (result: Bolt11PaymentResult) =>
      result.state === "paid" ? result.feePaid : undefined;

    expect(fee(paidWithoutPreimage)).toBe(2);
    expect(fee(pendingWithQuote)).toBeUndefined();
    expect(fee(failedMelt)).toBeUndefined();
    // @ts-expect-error `feePaid` only exists on the paid branch.
    expect(pendingWithQuote.feePaid).toBeUndefined();
    // @ts-expect-error a failed melt reclaimed its proofs and paid no fee.
    expect(failedMelt.feePaid).toBeUndefined();
  });
});

describe("WalletAdapter.sendBolt11", () => {
  it("stays optional so a Cashu-only adapter still satisfies the interface", () => {
    expect(cashuOnly.sendBolt11).toBeUndefined();
    // The caller has to notice the capability is missing; absence is the signal.
    // @ts-expect-error an optional member cannot be called without a guard.
    expect(() => cashuOnly.sendBolt11("lnbc1")).toThrow(TypeError);
  });

  it("takes options instead of a positional mint, so more options can follow", async () => {
    const sendBolt11 = vi.fn(
      async (
        _invoice: string,
        _options?: Parameters<NonNullable<WalletAdapter["sendBolt11"]>>[1],
      ): Promise<Bolt11PaymentResult> => paidWithoutPreimage,
    );
    const wallet: WalletAdapter = { ...cashuOnly, sendBolt11 };

    await wallet.sendBolt11!("lnbc1");
    await wallet.sendBolt11!("lnbc1", { mintUrl, maxFee: 5, expectedAmountSats: 100 });
    // @ts-expect-error a positional mint URL is not an options object.
    await wallet.sendBolt11!("lnbc1", mintUrl);

    expect(sendBolt11).toHaveBeenNthCalledWith(1, "lnbc1");
    expect(sendBolt11).toHaveBeenNthCalledWith(2, "lnbc1", { mintUrl, maxFee: 5, expectedAmountSats: 100 });
  });
});

describe("Bolt11PaymentResult shape", () => {
  it("rejects a settlement that cannot be reconciled", () => {
    // @ts-expect-error a paid melt without its mint cannot be recorded.
    const noMint: Bolt11PaymentResult = { state: "paid", quoteId, amount: 1, unit: "sat" };
    // @ts-expect-error a paid melt without its quote cannot be queried at the mint.
    const noQuote: Bolt11PaymentResult = { state: "paid", mintUrl, amount: 1, unit: "sat" };
    // @ts-expect-error the unit is the melt unit, not an arbitrary string.
    const badUnit: Bolt11PaymentResult = { state: "paid", mintUrl, quoteId, amount: 1, unit: "usd" };
    // @ts-expect-error the old millisat-named fee field is gone.
    const oldFee: Bolt11PaymentResult = { ...paidWithoutPreimage, feePaidMsats: 2000 };

    expect([noMint, noQuote, badUnit, oldFee].every((r) => r.state === "paid")).toBe(true);
  });
});
