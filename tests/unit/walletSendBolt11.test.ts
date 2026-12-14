import { describe, expect, it, vi } from "vitest";
import type { Bolt11PaymentResult, WalletAdapter } from "../../wallet/interfaces";

const mintUrl = "https://mint.invalid";

/** The minimum an adapter must implement; `sendBolt11` is deliberately absent. */
const cashuOnly: WalletAdapter = {
  getBalances: async () => ({ [mintUrl]: 1000 }),
  getMintUnits: () => ({ [mintUrl]: "sat" }),
  getActiveMintUrl: () => mintUrl,
  sendToken: async () => "cashu_test",
  receiveToken: async () => ({ success: true, amount: 1, unit: "sat" }),
};

describe("WalletAdapter.sendBolt11", () => {
  it("stays optional so a Cashu-only adapter still satisfies the interface", () => {
    expect(cashuOnly.sendBolt11).toBeUndefined();
    // The caller has to notice the capability is missing; absence is the signal.
    // @ts-expect-error an optional member cannot be called without a guard.
    expect(() => cashuOnly.sendBolt11("lnbc1")).toThrow(TypeError);
  });

  it("is callable with an invoice, or with an explicit mint", async () => {
    const sendBolt11 = vi.fn(async (_invoice: string, _mint?: string): Promise<Bolt11PaymentResult> => ({
      state: "paid",
      feePaidMsats: 3,
    }));
    const wallet: WalletAdapter = { ...cashuOnly, sendBolt11 };

    await wallet.sendBolt11!("lnbc1");
    await wallet.sendBolt11!("lnbc1", mintUrl);

    expect(sendBolt11).toHaveBeenNthCalledWith(1, "lnbc1");
    expect(sendBolt11).toHaveBeenNthCalledWith(2, "lnbc1", mintUrl);
  });

  it("keeps paid and pending distinguishable", () => {
    const paid: Bolt11PaymentResult = { state: "paid", feePaidMsats: 3, operationId: "op-1" };
    const pending: Bolt11PaymentResult = { state: "pending", operationId: "op-2" };
    const fee = (result: Bolt11PaymentResult) =>
      result.state === "paid" ? result.feePaidMsats : undefined;

    expect(fee(paid)).toBe(3);
    expect(fee(pending)).toBeUndefined();
    // A pending melt carries no fee, so no caller can mistake it for a settle.
    // @ts-expect-error `feePaidMsats` only exists on the paid branch.
    expect(pending.feePaidMsats).toBeUndefined();
  });
});
