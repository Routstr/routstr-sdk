/**
 * A node on a cooldown for one model is a last resort for a confidential
 * request (few nodes serve a model confidentially), and stays excluded for a
 * plaintext one. When every confidential node is cooling down, the error says so.
 */
import { describe, expect, it } from "vitest";
import { ProviderManager } from "../../client/ProviderManager";
import { resolveRequestContext } from "../../client/resolveRequestContext";

const A = "https://a.example/";
const B = "https://b.example/";
const model = (cost: number) => ({
  id: "m1",
  name: "m1",
  sats_pricing: { prompt: cost, completion: cost, request: 0, max_cost: 10 },
  confidential_upstream: { v: 3, offer_url: "/v1/confidential/offer" },
});

function setup(nodes: Record<string, unknown[]>) {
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
  const providerManager = new ProviderManager(discovery as never);
  const resolve = (requireConfidential = true) =>
    resolveRequestContext({
      modelId: "m1",
      requireConfidential,
      walletAdapter: { getBalances: async () => ({}), getActiveMintUrl: () => "https://mint.example", getMintUnits: () => ({}) },
      storageAdapter: {},
      discoveryAdapter: discovery,
      modelManager: { getBaseUrls: () => Object.keys(nodes), getAllCachedModels: () => nodes },
      providerManager,
    } as never);
  return { providerManager, resolve };
}
/** What a plaintext request without headers in time records. */
const slow = (pm: ProviderManager, node: string) => pm.markFailed(node, "Inference deadline expired", "m1", undefined, true);

describe("a confidential request and a node cooling down for the model", () => {
  it("uses the only confidential node; a plaintext request does not", async () => {
    const { providerManager, resolve } = setup({ [A]: [model(1)] });
    slow(providerManager, A);
    expect((await resolve()).baseUrl).toBe(A);
    await expect(resolve(false)).rejects.toThrow(/No providers found/);
  });

  it("prefers a node that is not cooling, whatever it costs, also on failover", async () => {
    const { providerManager, resolve } = setup({ [A]: [model(1)], [B]: [model(5)] });
    slow(providerManager, A);
    expect((await resolve()).baseUrl).toBe(B);
    expect(providerManager.findNextBestProvider("m1", B, new Set([B]), { requireConfidential: true })).toBe(A);
    expect(providerManager.findNextBestProvider("m1", B, new Set([B]))).toBeNull();
  });

  it("a cooldown of the whole node still excludes it, and the error says it is cooling down", async () => {
    const { providerManager, resolve } = setup({ [A]: [model(1)] });
    providerManager.markFailed(A, "mint unreachable");
    providerManager.markFailed(A, "mint unreachable");
    await expect(resolve()).rejects.toMatchObject({ code: "no_confidential_provider", message: expect.stringMatching(/cooling down/) });
  });
});
