/**
 * Cooldown behaviour for confirmed no-headers stalls:
 * - the stall class starts at 5 minutes, doubles and caps at 30 minutes,
 *   sharing the failure streak with ordinary scoped failures;
 * - it stays model/path scoped;
 * - a scoped cooldown is a last-resort candidate rather than an absolute
 *   exclusion, so a local outage cannot make a model unservable until expiry.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderManager } from "../../client/ProviderManager";
import type { DiscoveryAdapter } from "../../discovery/interfaces";
import type { Model, SdkLogger } from "../../core/types";

const A = "https://node-a.example/";
const B = "https://node-b.example/";
const MINUTE = 60_000;
const START = 1_000_000;

const logger: SdkLogger = {
  log: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  child() {
    return this;
  },
};

const model = (id: string) =>
  ({
    id,
    name: id,
    sats_pricing: { prompt: 1, completion: 1, max_cost: 100 },
  }) as Model;

function makeManager(
  modelsByUrl: Record<string, Model[]> = {},
  mintsByUrl: Record<string, string[]> = {}
) {
  const discovery = {
    getCachedModels: () => modelsByUrl,
    getCachedMints: () => mintsByUrl,
    getDisabledProviders: () => [],
    getManuallyDisabledProviders: () => [],
    getProviderLastUpdate: () => null,
    getModelIdMappings: () => null,
  } as unknown as DiscoveryAdapter;
  return new ProviderManager(discovery, undefined, logger);
}

describe("stall cooldown class", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });
  afterEach(() => vi.useRealTimers());

  it("starts at 5 minutes, doubles per strike and caps at 30 minutes", () => {
    const pm = makeManager();
    pm.markStalled(A, "no headers", "m1");
    expect(pm.getProvidersOnCooldown()[0].cooldownUntil).toBe(START + 5 * MINUTE);

    vi.setSystemTime(START + 5 * MINUTE + 1);
    pm.markStalled(A, "no headers", "m1");
    expect(pm.getProvidersOnCooldown()[0].cooldownUntil).toBe(START + 5 * MINUTE + 1 + 10 * MINUTE);

    vi.setSystemTime(START + 20 * MINUTE);
    pm.markStalled(A, "no headers", "m1");
    expect(pm.getProvidersOnCooldown()[0].cooldownUntil).toBe(START + 20 * MINUTE + 20 * MINUTE);

    vi.setSystemTime(START + 50 * MINUTE);
    pm.markStalled(A, "no headers", "m1");
    expect(pm.getProvidersOnCooldown()[0].cooldownUntil).toBe(START + 50 * MINUTE + 30 * MINUTE);
  });

  it("escalates through the shared streak when an HTTP error precedes a stall", () => {
    const pm = makeManager();
    pm.markFailed(A, "status=503", "m1"); // strike 1: ordinary 10 s
    expect(pm.getProvidersOnCooldown()[0].cooldownUntil).toBe(START + 10_000);

    const later = START + 10_001;
    vi.setSystemTime(later);
    pm.markStalled(A, "no headers", "m1"); // strike 2 with the stall base: 10 min
    expect(pm.getProvidersOnCooldown()[0].cooldownUntil).toBe(later + 10 * MINUTE);
  });

  it("keeps ordinary scoped failures on the 10 s curve", () => {
    const pm = makeManager();
    pm.markFailed(A, "status=503", "m1");
    expect(pm.getProvidersOnCooldown()[0].cooldownUntil).toBe(START + 10_000);
  });

  it("is scoped to the model or pinned path and cleared by that scope's success", () => {
    const pm = makeManager();
    pm.markStalled(A, "no headers", "m1", "path-a");
    expect(pm.isOnCooldown(A, "m1", "path-a")).toBe(true);
    expect(pm.isOnCooldown(A, "m1", "path-b")).toBe(false);
    expect(pm.isOnCooldown(A, "m2")).toBe(false);

    pm.recordSuccess(A, "m1", "path-a");
    expect(pm.isOnCooldown(A, "m1", "path-a")).toBe(false);
  });

  it("falls back to the two-strike transport hold when no scope is available", () => {
    const pm = makeManager();
    pm.markStalled(A, "no headers");
    expect(pm.getProvidersOnCooldown()).toHaveLength(0);
    pm.markStalled(A, "no headers");
    expect(pm.getProvidersOnCooldown()[0]).toMatchObject({ transportFailure: true });
    expect(pm.getProvidersOnCooldown()[0].cooldownUntil).toBe(START + 25 * MINUTE);
  });

  it("keeps a scoped-cooled provider out while a healthy one exists", () => {
    const pm = makeManager({ [A]: [model("m1")], [B]: [model("m1")] });
    pm.markStalled(A, "no headers", "m1");
    expect(pm.getProviderPriceRankingForModel("m1").map((entry) => entry.baseUrl)).toEqual([B]);
  });

  it("re-admits a scoped-cooled provider as a last resort when nothing else is left", () => {
    const pm = makeManager({ [A]: [model("m1")], [B]: [model("m1")] });
    pm.markStalled(A, "no headers", "m1");
    pm.markStalled(B, "no headers", "m1");
    const ranking = pm.getProviderPriceRankingForModel("m1").map((entry) => entry.baseUrl);
    expect(new Set(ranking)).toEqual(new Set([A, B]));

    // A successful request clears the scope and normal ranking resumes.
    pm.recordSuccess(A, "m1");
    expect(pm.getProviderPriceRankingForModel("m1").map((entry) => entry.baseUrl)).toEqual([A]);
  });

  it("re-admits a scoped-cooled provider when a fresh one cannot take the wallet's mint", () => {
    const MINT = "https://mint.example/";
    const OTHER_MINT = "https://other-mint.example/";
    const pm = makeManager(
      { [A]: [model("m1")], [B]: [model("m1")] },
      { [A]: [MINT], [B]: [OTHER_MINT] }
    );
    pm.markStalled(A, "no headers", "m1");
    // B is fresh but unfundable with MINT; A is cooled but accepts it.
    const ranking = pm.getProviderPriceRankingForModel("m1", {
      acceptableMintUrls: [MINT],
    });
    expect(ranking.map((entry) => entry.baseUrl)).toEqual([A]);
    expect(
      pm.findNextBestProvider("m1", "https://current.example/", new Set(), {
        acceptableMintUrls: [MINT],
      })
    ).toBe(A);
  });

  it("still treats a provider-wide hard cooldown as an absolute exclusion", () => {
    const pm = makeManager({ [A]: [model("m1")] });
    pm.markFailed(A, "status=503");
    pm.markFailed(A, "status=503");
    expect(pm.isOnCooldown(A)).toBe(true);
    expect(pm.getProviderPriceRankingForModel("m1")).toEqual([]);
  });
});
