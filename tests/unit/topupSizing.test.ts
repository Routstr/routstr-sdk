import { describe, expect, it } from "vitest";
import {
  computeTopupSizing,
  maxLightningInvoiceSats,
  PROPORTIONAL_TOPUP_POLICY,
  REACTIVE_TOPUP_POLICY,
} from "../../wallet/topupSizing";

describe("proportional top-up sizing", () => {
  const base = {
    requiredSats: 100,
    providerKeyAvailableSats: 0,
    policy: PROPORTIONAL_TOPUP_POLICY,
  };

  it("caps the total target at 3x when the wallet can afford it", () => {
    const sizing = computeTopupSizing({ ...base, walletSpendableSats: 4000 });
    expect(sizing.targetTotalSats).toBe(300);
    expect(sizing.depositSats).toBe(300);
    expect(sizing.sufficient).toBe(true);
  });

  it("never commits more than 20% of available when that is below the base floor", () => {
    const sizing = computeTopupSizing({ ...base, walletSpendableSats: 400 });
    // 20% = 80 → base floor 140 dominates
    expect(sizing.targetTotalSats).toBe(140);
    expect(sizing.depositSats).toBe(140);
  });

  it("clamps a 150-sat wallet to the 140-sat base target", () => {
    const sizing = computeTopupSizing({ ...base, walletSpendableSats: 150 });
    expect(sizing.targetTotalSats).toBe(140);
    expect(sizing.depositSats).toBe(140);
    expect(sizing.sufficient).toBe(true);
  });

  it("allows draining a 120-sat wallet for a 100-sat request", () => {
    const sizing = computeTopupSizing({ ...base, walletSpendableSats: 120 });
    expect(sizing.desiredDepositSats).toBe(140);
    expect(sizing.depositSats).toBe(120);
    expect(sizing.sufficient).toBe(true);
  });

  it("keeps the 7-sat minimum dominant over 3x for tiny requests", () => {
    const sizing = computeTopupSizing({
      ...base,
      requiredSats: 1,
      walletSpendableSats: 100,
    });
    expect(sizing.targetTotalSats).toBe(3);
    expect(sizing.depositSats).toBe(7);
    expect(sizing.sufficient).toBe(true);
  });

  it("reports insufficient without clamping below the needed request amount", () => {
    const sizing = computeTopupSizing({ ...base, walletSpendableSats: 50 });
    expect(sizing.neededDepositSats).toBe(100);
    expect(sizing.sufficient).toBe(false);
    expect(sizing.depositSats).toBe(sizing.desiredDepositSats);
    expect(sizing.depositSats).toBeGreaterThan(50);
    // The Cashu probe uses the minimum useful requirement, not the 1.4x target.
    expect(sizing.cashuAttemptSats).toBe(100);
  });

  it("accounts for an existing provider-key balance when targeting the total", () => {
    const sizing = computeTopupSizing({
      ...base,
      providerKeyAvailableSats: 90,
      walletSpendableSats: 400,
    });
    // target 140 − available 90 = 50
    expect(sizing.targetTotalSats).toBe(140);
    expect(sizing.depositSats).toBe(50);
  });

  it("keeps a negative over-reserved balance from shrinking the deposit", () => {
    const sizing = computeTopupSizing({
      ...base,
      providerKeyAvailableSats: -6.297,
      walletSpendableSats: 0,
    });
    expect(sizing.depositSats).toBe(147); // ceil(140 - (-6.297))
  });

  it("computes the largest Lightning invoice that fits balance plus fee", () => {
    expect(maxLightningInvoiceSats(103)).toBe(99); // 99 + 4 = 103
    expect(maxLightningInvoiceSats(104)).toBe(100); // 100 + 4 = 104
    expect(maxLightningInvoiceSats(130)).toBe(126); // 126 + 4 = 130
    expect(maxLightningInvoiceSats(1_000, 10)).toBe(990);
    expect(maxLightningInvoiceSats(0)).toBe(0);
  });

  it("uses the reactive policy's 0.21 × 1.4 small-deposit floor", () => {
    const sizing = computeTopupSizing({
      requiredSats: 100,
      providerKeyAvailableSats: 139,
      walletSpendableSats: 0,
      policy: REACTIVE_TOPUP_POLICY,
    });
    expect(sizing.depositSats).toBe(Math.ceil(0.21 * 1.4 * 100));
  });
});
