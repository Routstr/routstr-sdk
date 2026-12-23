/**
 * The rates of long prompts (`price_list` `tiers`, PROTOCOL-V3.md §12.1,
 * §12.10) on the vectors shared with the node and the other clients:
 * `fixtures/price-tier-vectors.json`, a byte-identical copy of
 * routstr-confidential `crypto/conformance/price-tier-vectors.json`; and the
 * listing's `sats_pricing_tiers` where no offer is known yet.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { priceTiersProblem, validateOfferShape } from "../../client/confidential/offer";
import { ratesForPrompt, reservationUsageMsats } from "../../client/confidential/rates";
import { maxChargeMsats } from "../../client/confidential/receipt";
import { pricingForPrompt } from "../../client/costEstimate";
import { ProviderManager } from "../../client/ProviderManager";
import { resolveRequestContext } from "../../client/resolveRequestContext";
import {
  confidentialReservationCeilingMsats,
  confidentialReservationMsats,
} from "../../client/RoutstrClient";
import type { Model } from "../../core/types";
import { v3OfferFields } from "./fixtures/v3";

const doc = JSON.parse(readFileSync(new URL("./fixtures/price-tier-vectors.json", import.meta.url), "utf8")) as {
  entries: Record<string, any>;
  usage: { name: string; entry: string; usage: any; cost_msats: number; tier_above: number | null }[];
  reservation: { name: string; entry: string; context_length: number; max_tokens: number; margin: number; usage_msats: number }[];
  valid: { name: string; entry: any; context_length: number | null }[];
  invalid: { name: string; entry: any; context_length: number | null }[];
};
const offerWith = (entry: unknown, limit: number | null) => ({
  price_list: { m: entry },
  ...(limit === null ? {} : { context_lengths: { m: limit } }),
});

describe("price tier vectors", () => {
  for (const v of doc.usage) {
    it(`usage: ${v.name}`, () => {
      const entry = doc.entries[v.entry];
      expect(maxChargeMsats(entry, v.usage)).toBe(v.cost_msats);
      expect(ratesForPrompt(entry, v.usage.prompt_tokens).above ?? null).toBe(v.tier_above);
    });
  }
  for (const v of doc.reservation) {
    it(`reservation: ${v.name}`, () => {
      const entry = doc.entries[v.entry];
      expect(reservationUsageMsats(entry, v.context_length, v.max_tokens + v.margin)).toBe(v.usage_msats);
      const offer = {
        ...offerWith(entry, v.context_length),
        reserve_margin_tokens: v.margin,
        max_tokens_cap: v.max_tokens,
        connection_deposit_msat: 1000,
      } as never;
      // The listing knows another context length and no tiers: the offer decides.
      const model = { id: "m", name: "m", context_length: 8192, sats_pricing: { prompt: 1, completion: 1 } } as unknown as Model;
      expect(confidentialReservationMsats(model, v.max_tokens, offer)).toBe(v.usage_msats);
      expect(confidentialReservationCeilingMsats(model, v.max_tokens, offer)).toBe(v.usage_msats);
    });
    it(`reservation from the listing alone: ${v.name}`, () => {
      const entry = doc.entries[v.entry];
      // As a node lists it: sats per token, the first set for the shortest prompts.
      const sats = (r: any) => ({ prompt: r.in / 1e6, completion: r.out / 1e6, input_cache_read: r.cached_in / 1e6, input_cache_write: r.cache_write / 1e6 });
      const sets = [entry, ...(entry.tiers ?? [])];
      const model = {
        id: "m",
        name: "m",
        context_length: v.context_length,
        sats_pricing: sats(entry),
        ...(entry.tiers ? { sats_pricing_tiers: sets.map((r, i) => ({ up_to_tokens: sets[i + 1]?.above ?? null, ...sats(r) })) } : {}),
        confidential_upstream: { v: 3, offer_url: "x" },
      } as unknown as Model;
      // Without an offer the margin is the default one (16 tokens or more), so
      // the estimate is at least the node's and close to it.
      const got = confidentialReservationMsats(model, v.max_tokens + v.margin)!;
      expect(got).toBeGreaterThanOrEqual(v.usage_msats);
      expect(got).toBeLessThan(v.usage_msats * 1.05);
    });
  }
  for (const v of doc.valid) {
    it(`accepted: ${v.name}`, () => {
      expect(priceTiersProblem(offerWith(v.entry, v.context_length))).toBeUndefined();
      expect(() => validateOfferShape(v3OfferFields(offerWith(v.entry, v.context_length)))).not.toThrow();
    });
  }
  for (const v of doc.invalid) {
    it(`refused: ${v.name}`, () => {
      expect(priceTiersProblem(offerWith(v.entry, v.context_length))).toBeDefined();
      expect(() => validateOfferShape(v3OfferFields(offerWith(v.entry, v.context_length)))).toThrow(/tiers/);
    });
  }
});

describe("routing on the listed tiers", () => {
  const A = "https://a.example/";
  const B = "https://b.example/";
  const cu = { v: 3, offer_url: "/v1/confidential/offer" };
  const flat = (r: number) => ({ prompt: r, completion: r, request: 0, max_cost: 10 });
  // Cheaper than B up to 64 000 prompt tokens, dearer above.
  const tiered = {
    id: "m1",
    name: "m1",
    sats_pricing: flat(1),
    sats_pricing_tiers: [
      { up_to_tokens: 64_000, prompt: 1, completion: 1 },
      { up_to_tokens: null, prompt: 5, completion: 5 },
    ],
    confidential_upstream: cu,
  };
  const nodes = { [A]: [tiered], [B]: [{ id: "m1", name: "m1", sats_pricing: flat(2), confidential_upstream: cu }] };
  const discovery = {
    getCachedModels: () => nodes,
    getCachedMints: () => ({}),
    getDisabledProviders: () => [],
    getCachedProviderInfo: () => ({}),
    getBaseUrlsList: () => Object.keys(nodes),
    getProviderLastUpdate: () => Date.now() - 1000,
    getModelPathWhitelist: () => ({}),
    getModelIdMappings: () => null,
  };

  it("a confidential request is ranked at the rates its prompt length selects; a plaintext one as before", async () => {
    const providerManager = new ProviderManager(discovery as never);
    const resolve = (requireConfidential: boolean) =>
      resolveRequestContext({
        modelId: "m1",
        requireConfidential,
        walletAdapter: { getBalances: async () => ({}), getActiveMintUrl: () => "https://mint.example", getMintUnits: () => ({}) },
        storageAdapter: {},
        discoveryAdapter: discovery,
        modelManager: { getBaseUrls: () => Object.keys(nodes), getAllCachedModels: () => nodes },
        providerManager,
      } as never);
    expect((await resolve(true)).baseUrl).toBe(B);
    expect((await resolve(false)).baseUrl).toBe(A);
  });

  it("the listed end of a tier is inclusive, and unusable tiers change nothing", () => {
    const at = (n: number, tiers: unknown = tiered.sats_pricing_tiers) => pricingForPrompt(tiered.sats_pricing, tiers as never, n)?.prompt;
    expect(at(64_000)).toBe(1);
    expect(at(64_001)).toBe(5);
    for (const none of [null, [], {}, [{ up_to_tokens: null }]]) expect(at(64_001, none)).toBe(1);
  });
});
