import { describe, expect, it } from "vitest";
import { combinedSpendableSats, planFunding, type FundingSource } from "../../wallet/fundingPlan";

const cashu = (mintUrl: string, balanceSats: number, extra: Partial<FundingSource> = {}): FundingSource => ({
  mintUrl,
  balanceSats,
  cashuAccepted: true,
  ...extra,
});

const melt = (mintUrl: string, balanceSats: number, extra: Partial<FundingSource> = {}): FundingSource => ({
  mintUrl,
  balanceSats,
  cashuAccepted: false,
  lightningAvailable: true,
  ...extra,
});

describe("funding plan: single source", () => {
  it("deposits the preferred total from one accepted cashu mint", () => {
    const plan = planFunding({ requiredSats: 100, preferredSats: 140, sources: [cashu("mint-a", 200)] });
    expect(plan).toMatchObject({
      feasible: true,
      totalSats: 140,
      includesPreferredBuffer: true,
      legs: [{ rail: "cashu", mintUrl: "mint-a", amountSats: 140 }],
    });
  });

  it("prefers a cashu deposit over a melt even when the melt mint is larger", () => {
    const plan = planFunding({
      requiredSats: 100,
      preferredSats: 140,
      lightningFeeReserveSats: 2,
      sources: [melt("mint-melt", 10_000), cashu("mint-cashu", 150)],
    });
    expect(plan).toMatchObject({ feasible: true, legs: [{ rail: "cashu", mintUrl: "mint-cashu" }] });
  });

  it("honours the preferred mint only when it can cover the deposit", () => {
    const plan = planFunding({
      requiredSats: 100,
      preferredSats: 100,
      preferredMintUrl: "mint-small",
      sources: [cashu("mint-small", 20), cashu("mint-big", 500)],
    });
    expect(plan).toMatchObject({ feasible: true, legs: [{ mintUrl: "mint-big", amountSats: 100 }] });
  });

  it("raises a preferred total below the requirement to the requirement", () => {
    const plan = planFunding({ requiredSats: 100, preferredSats: 10, sources: [cashu("mint-a", 200)] });
    expect(plan).toMatchObject({ feasible: true, totalSats: 100, includesPreferredBuffer: true });
  });
});

describe("funding plan: melt fee cap", () => {
  it("reserves the upstream fee when the caller configured none", () => {
    const plan = planFunding({
      requiredSats: 100,
      preferredSats: 140,
      sources: [melt("mint-a", 500)],
    });
    expect(plan.feasible && plan.legs).toEqual([
      { rail: "lightning", mintUrl: "mint-a", amountSats: 140, maxFeeSats: 5 },
    ]);
  });

  it("preserves an explicit zero cap", () => {
    const plan = planFunding({
      requiredSats: 100,
      preferredSats: 140,
      lightningFeeReserveSats: 0,
      sources: [melt("mint-a", 500)],
    });
    expect(plan.feasible && plan.legs).toEqual([
      { rail: "lightning", mintUrl: "mint-a", amountSats: 140, maxFeeSats: 0 },
    ]);
  });

  it("reserves the minimum fee on small melts", () => {
    const plan = planFunding({
      requiredSats: 100,
      preferredSats: 140,
      sources: [cashu("mint-a", 70), melt("mint-b", 40)],
    });
    expect(plan.feasible && plan.legs).toEqual([
      { rail: "cashu", mintUrl: "mint-a", amountSats: 70 },
      { rail: "lightning", mintUrl: "mint-b", amountSats: 30, maxFeeSats: 4 },
    ]);
  });
});

describe("funding plan: one source for the requirement beats a split", () => {
  it("chooses a single melt covering the requirement over cashu + melt", () => {
    // Preferred 140 is out of reach, but one melt covers the 100 required.
    const plan = planFunding({
      requiredSats: 100,
      preferredSats: 140,
      lightningFeeReserveSats: 3,
      sources: [cashu("mint-a", 70), melt("mint-b", 113)],
    });
    expect(plan.feasible && plan.legs).toEqual([
      { rail: "lightning", mintUrl: "mint-b", amountSats: 110, maxFeeSats: 3 },
    ]);
    expect(plan.feasible && plan.includesPreferredBuffer).toBe(false);
    expect(plan.feasible && plan.totalSats).toBe(110);
  });

  it("prefers a single cashu deposit covering the requirement over a melt", () => {
    // Neither source reaches the preferred 140, and both cover the required 100.
    const plan = planFunding({
      requiredSats: 100,
      preferredSats: 140,
      sources: [cashu("mint-a", 100), melt("mint-b", 100)],
    });
    expect(plan.feasible && plan.legs).toEqual([
      { rail: "cashu", mintUrl: "mint-a", amountSats: 100 },
    ]);
  });

  it("still splits when no single source covers the requirement", () => {
    const plan = planFunding({
      requiredSats: 100,
      preferredSats: 140,
      lightningFeeReserveSats: 3,
      sources: [cashu("mint-a", 70), melt("mint-b", 40)],
    });
    expect(plan.feasible && plan.legs).toHaveLength(2);
  });
});

describe("funding plan: splitting", () => {
  it("splits cashu then lightning for the required amount, never the buffer", () => {
    const plan = planFunding({
      requiredSats: 100,
      preferredSats: 140,
      lightningFeeReserveSats: 2,
      sources: [cashu("mint-a", 70), melt("mint-b", 40)],
    });
    expect(plan.feasible && plan.legs).toEqual([
      { rail: "cashu", mintUrl: "mint-a", amountSats: 70 },
      { rail: "lightning", mintUrl: "mint-b", amountSats: 30, maxFeeSats: 2 },
    ]);
    expect(plan.feasible && plan.totalSats).toBe(100);
    expect(plan.feasible && plan.includesPreferredBuffer).toBe(false);
  });

  it("splits cashu then cashu across two accepted mints", () => {
    const plan = planFunding({
      requiredSats: 100,
      preferredSats: 140,
      sources: [cashu("mint-a", 60), cashu("mint-b", 60)],
    });
    expect(plan.feasible && plan.legs).toEqual([
      { rail: "cashu", mintUrl: "mint-a", amountSats: 60 },
      { rail: "cashu", mintUrl: "mint-b", amountSats: 40 },
    ]);
  });

  it("splits lightning then lightning into two separate invoices", () => {
    const plan = planFunding({
      requiredSats: 100,
      preferredSats: 140,
      lightningFeeReserveSats: 3,
      sources: [melt("mint-a", 70), melt("mint-b", 50)],
    });
    // Each melt must fit its own fee reserve on the paying mint.
    expect(plan.feasible && plan.legs).toEqual([
      { rail: "lightning", mintUrl: "mint-a", amountSats: 67, maxFeeSats: 3 },
      { rail: "lightning", mintUrl: "mint-b", amountSats: 33, maxFeeSats: 3 },
    ]);
  });

  it("never counts the same mint twice or ignores the fee reserve", () => {
    const plan = planFunding({
      requiredSats: 100,
      lightningFeeReserveSats: 3,
      sources: [cashu("mint-a", 60, { lightningAvailable: true })],
    });
    // 60 from cashu, then only 0 sats of melt capacity remain on mint-a.
    expect(plan).toMatchObject({ feasible: false, reason: "insufficient-balance", spendableSats: 60 });
  });

  it("does not melt from a mint whose balance a cashu leg already spent", () => {
    const plan = planFunding({
      requiredSats: 150,
      lightningFeeReserveSats: 3,
      sources: [cashu("mint-a", 100, { lightningAvailable: true }), melt("mint-b", 60)],
    });
    expect(plan.feasible && plan.legs).toEqual([
      { rail: "cashu", mintUrl: "mint-a", amountSats: 100 },
      { rail: "lightning", mintUrl: "mint-b", amountSats: 50, maxFeeSats: 3 },
    ]);
  });

  it("folds a tiny tail into the preceding leg instead of melting pocket change", () => {
    const plan = planFunding({
      requiredSats: 100,
      lightningFeeReserveSats: 1,
      minimumLegSats: 7,
      sources: [cashu("mint-a", 96), melt("mint-b", 100)],
    });
    expect(plan.feasible && plan.legs).toEqual([
      { rail: "cashu", mintUrl: "mint-a", amountSats: 93 },
      { rail: "lightning", mintUrl: "mint-b", amountSats: 7, maxFeeSats: 1 },
    ]);
  });

  it("keeps a tiny required tail when the melt mint has no room to take more", () => {
    const plan = planFunding({
      requiredSats: 99,
      lightningFeeReserveSats: 1,
      minimumLegSats: 7,
      sources: [cashu("mint-a", 93), melt("mint-b", 7)],
    });
    expect(plan.feasible && plan.legs).toEqual([
      { rail: "cashu", mintUrl: "mint-a", amountSats: 93 },
      { rail: "lightning", mintUrl: "mint-b", amountSats: 6, maxFeeSats: 1 },
    ]);
  });
});

describe("funding plan: refusals", () => {
  it("rejects a non-positive requirement", () => {
    expect(planFunding({ requiredSats: 0, sources: [cashu("mint-a", 100)] }))
      .toMatchObject({ feasible: false, reason: "invalid-request" });
    expect(planFunding({ requiredSats: Number.NaN, sources: [cashu("mint-a", 100)] }))
      .toMatchObject({ feasible: false, reason: "invalid-request" });
  });

  it("refuses when combined spendable sats fall short", () => {
    const plan = planFunding({
      requiredSats: 100,
      lightningFeeReserveSats: 2,
      sources: [cashu("mint-a", 70), melt("mint-b", 30)],
    });
    expect(plan).toMatchObject({
      feasible: false,
      reason: "insufficient-balance",
      requiredSats: 100,
      spendableSats: 98,
      largestCashuSats: 70,
      largestCashuMintUrl: "mint-a",
    });
  });

  it("refuses when the provider accepts no funded mint and the adapter cannot melt", () => {
    const plan = planFunding({
      requiredSats: 100,
      sources: [cashu("mint-b", 500, { cashuAccepted: false })],
    });
    expect(plan).toMatchObject({ feasible: false, reason: "no-fundable-source" });
  });

  it("ignores excluded and rate-limited mints for cashu but keeps their melt rail", () => {
    const plan = planFunding({
      requiredSats: 100,
      preferredSats: 140,
      lightningFeeReserveSats: 2,
      sources: [
        cashu("mint-throttled", 500, { cashuRateLimited: true, lightningAvailable: true }),
        cashu("mint-banned", 500, { excluded: true, lightningAvailable: true }),
      ],
    });
    expect(plan.feasible && plan.legs).toEqual([
      { rail: "lightning", mintUrl: "mint-throttled", amountSats: 140, maxFeeSats: 2 },
    ]);
  });

  it("caps the number of deposits", () => {
    const plan = planFunding({
      requiredSats: 100,
      maxLegs: 2,
      sources: [cashu("mint-a", 40), cashu("mint-b", 40), cashu("mint-c", 40)],
    });
    expect(plan).toMatchObject({ feasible: false, reason: "insufficient-balance" });
  });

  it("deduplicates repeated mints instead of double counting them", () => {
    const plan = planFunding({
      requiredSats: 100,
      sources: [cashu("mint-a", 60), cashu("mint-a", 60)],
    });
    expect(plan).toMatchObject({ feasible: false, reason: "insufficient-balance" });
  });
});

it("does not consume the leg budget on small Cashu deposits", () => {
  const sources = [cashu("a", 40), cashu("b", 10), cashu("c", 5), cashu("d", 1), melt("e", 62)];
  const plan = planFunding({ requiredSats: 100, sources });
  expect(plan.feasible && plan.legs).toEqual([
    { rail: "cashu", mintUrl: "a", amountSats: 40 },
    { rail: "cashu", mintUrl: "b", amountSats: 10 },
    { rail: "lightning", mintUrl: "e", amountSats: 50, maxFeeSats: 4 },
  ]);
});

it("counts each eligible mint once and subtracts Lightning reserves", () => {
  const sources = [cashu("a", 600, { lightningAvailable: true }), cashu("a", 600),
    melt("b", 103), cashu("c", 999, { excluded: true }), cashu("d", 999, { cashuRateLimited: true })];
  expect(combinedSpendableSats(sources)).toBe(699);
  expect(combinedSpendableSats(sources, 0)).toBe(703);
});

it("does not pay a Lightning fee solely for a larger optional buffer", () => {
  const plan = planFunding({ requiredSats: 100, preferredSats: 140,
    sources: [cashu("a", 120), melt("b", 200)] });
  expect(plan.feasible && plan.legs).toEqual([{ rail: "cashu", mintUrl: "a", amountSats: 120 }]);
});
