import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderManager } from "../../client/ProviderManager";
import { resolveRequestContext } from "../../client/resolveRequestContext";
import type { ModelManager } from "../../discovery/ModelManager";
import type { StorageAdapter, WalletAdapter } from "../../wallet/interfaces";
import type { Model } from "../../core/types";
import type { DiscoveryAdapter } from "../../discovery/interfaces";
import { createMemoryDriver, createSdkStore, type SdkStore } from "../../storage";
import { clearModelPathsCache } from "../../utils/modelPaths";

const A = "https://a.example/";
const B = "https://b.example/";
const C = "https://c.example/";
const MINT = "https://mint.example";
const NOW = 1_900_000_000_000;
const MIN = 60_000;
const MODEL = "example/model";
const SELECTOR = "url=https%3A%2F%2Fopenrouter.ai%2Fapi%2Fv1&model-id=example%2Fmodel&endpoint=upstream";

function model(price: number, id = MODEL): Model {
  return { id, name: id, sats_pricing: { prompt: price, completion: price, max_cost: 100 } } as Model;
}

function fixture(models: Record<string, Model[]> = { [A]: [model(1)], [B]: [model(2)], [C]: [model(3)] }) {
  const updates: Record<string, number> = {};
  const discovery = {
    getCachedModels: () => models,
    getCachedMints: () => ({ [A]: [MINT], [B]: ["https://other.mint"], [C]: [MINT] }),
    getDisabledProviders: () => [],
    getProviderLastUpdate: (url: string) => updates[url] ?? null,
    getModelPathWhitelist: () => ({ [MODEL]: { nodes: [A, B], routes: [{ url: "https://openrouter.ai/api/v1", endpoint: "upstream" }] } }),
  } as unknown as DiscoveryAdapter;
  return { discovery, updates, manager: (store?: SdkStore) => new ProviderManager(discovery, store) };
}

const transportFailure = (pm: ProviderManager, url: string) =>
  pm.markFailed(url, "connection timed out", undefined, undefined, true);

/** Two strikes inside the window are what earn the transport hold. */
const transportHold = (pm: ProviderManager, url: string) => {
  transportFailure(pm, url);
  transportFailure(pm, url);
};

function order(pm: ProviderManager, modelId = MODEL) {
  return pm.getProviderPriceRankingForModel(modelId).map(({ baseUrl }) => baseUrl);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  clearModelPathsCache();
});

describe("provider reachability in shared routing", () => {
  it("prefers recent catalogs, preserving price order among stale or unknown providers", () => {
    const { updates, manager } = fixture();
    const pm = manager();
    expect(order(pm)).toEqual([A, B, C]);
    Object.assign(updates, { [A]: NOW - 43 * MIN, [C]: NOW - 42 * MIN });
    expect(order(pm)).toEqual([C, A, B]);
    expect(pm.findNextBestProvider(MODEL, B)).toBe(C);
  });

  it("routes to the sole provider for a model even if held and automatic pins are enabled", async () => {
    const models = { [A]: [model(1)], [B]: [model(2, "unrelated")] };
    const { discovery, manager } = fixture(models);
    const pm = manager();
    transportFailure(pm, A);
    expect(pm.isOnCooldown(A)).toBe(false);
    transportFailure(pm, A);
    expect(pm.isOnCooldown(A)).toBe(true);
    const { baseUrl, modelPath } = await resolveRequestContext({
      modelId: MODEL,
      autoModelPath: true,
      providerManager: pm,
      discoveryAdapter: discovery,
      modelManager: { getBaseUrls: () => [A, B] } as ModelManager,
      walletAdapter: { getBalances: async () => ({ [MINT]: 1 }), getActiveMintUrl: () => MINT } as WalletAdapter,
      storageAdapter: {} as StorageAdapter,
    });
    expect(baseUrl).toBe(A);
    expect(modelPath).toBeUndefined();
  });

  it("keeps held providers as a last resort after failover and mint exclusions", () => {
    const pm = fixture().manager();
    transportHold(pm, A);
    expect(order(pm)).toEqual([B, C, A]);
    expect(pm.findNextBestProvider(MODEL, C)).toBe(B);
    expect(pm.findNextBestProvider(MODEL, C, new Set(), { acceptableMintUrls: [MINT] })).toBe(A);
    expect(pm.findNextBestProvider(MODEL, C, new Set([A]), { acceptableMintUrls: [MINT] })).toBeNull();
  });

  it("does not treat an expired or recovered hold as evidence that the whole pool failed", () => {
    const { updates, manager } = fixture({ [A]: [model(1)], [B]: [model(2)] });
    const pm = manager();
    transportHold(pm, A);
    vi.setSystemTime(NOW + 25 * MIN);
    transportHold(pm, B);
    expect(pm.isOnCooldown(A)).toBe(false);
    expect(pm.isOnCooldown(B)).toBe(true);
    vi.setSystemTime(Date.now() + 1);
    updates[B] = Date.now();
    transportHold(pm, A);
    expect(order(pm)).toEqual([B, A]);
    expect(pm.isOnCooldown(A)).toBe(true);
    expect(pm.isOnCooldown(B)).toBe(false);
  });

  it("holds nothing on one transport strike, and two hard failures still upgrade to the 210-second cooldown", async () => {
    const { updates, manager } = fixture({ [A]: [model(1)] });
    const { store, hydrate } = createSdkStore({ driver: createMemoryDriver() });
    await hydrate;
    const pm = manager(store);
    transportFailure(pm, A);
    expect(store.getState().lastFailed[A]).toBeUndefined();
    expect(pm.isOnCooldown(A)).toBe(false);

    vi.setSystemTime(NOW + 10_000);
    pm.markFailed(A, "mint unreachable");
    expect(order(pm)).toEqual([A]);

    vi.setSystemTime(NOW + 20_000);
    pm.markFailed(A, "mint unreachable");
    expect(order(pm)).toEqual([]);
    expect(store.getState().providersOnCooldown).toEqual([
      expect.objectContaining({ baseUrl: A, timestamp: NOW + 20_000 }),
    ]);
    expect(store.getState().providersOnCooldown[0]?.transportFailure).toBeUndefined();

    vi.setSystemTime(NOW + 30_000);
    updates[A] = Date.now();
    expect(order(manager(store))).toEqual([]);
    expect(order(pm)).toEqual([]);

    vi.setSystemTime(NOW + 230_000);
    expect(order(pm)).toEqual([A]);
  });

  it("fails open even when all providers are held across restart", async () => {
    const { manager } = fixture({ [A]: [model(1)], [B]: [model(2)] });
    const driver = createMemoryDriver();
    const first = createSdkStore({ driver });
    await first.hydrate;
    const pm = manager(first.store);
    transportHold(pm, A);
    transportHold(pm, B);
    const second = createSdkStore({ driver });
    await second.hydrate;
    const restarted = manager(second.store);
    expect(restarted.isOnCooldown(A)).toBe(true);
    expect(restarted.getProvidersOnCooldown()[0].cooldownUntil).toBe(NOW + 25 * MIN);
    expect(order(restarted)).toEqual([A, B]);
    expect(restarted.findNextBestProvider(MODEL, A)).toBe(B);
    restarted.clearCooldowns();
    expect(restarted.isOnCooldown(A)).toBe(false);
    expect(second.store.getState().providersOnCooldown).toEqual([]);
  });

  it.each(["probe", "inference"])("releases only the transport hold on successful %s", async (source) => {
    const { updates, manager } = fixture();
    const { store, hydrate } = createSdkStore({ driver: createMemoryDriver() });
    await hydrate;
    const pm = manager(store);
    pm.markFailed(A, "model failure", MODEL);
    pm.markFailed(A, "path failure", MODEL, "failed-path");
    transportHold(pm, A);
    pm.recordSuccess(A); // Unscoped metadata success is not a recovery signal.
    expect(pm.isOnCooldown(A)).toBe(true);
    vi.setSystemTime(NOW + 1);
    if (source === "probe") updates[A] = Date.now();
    else pm.recordSuccess(A, MODEL, "different-path");
    expect(pm.isOnCooldown(A)).toBe(false);
    expect(pm.isOnCooldown(A, MODEL)).toBe(true);
    expect(pm.isOnCooldown(A, "other-model", "failed-path")).toBe(true);
    expect(store.getState().providersOnCooldown.map(({ modelPath }) => modelPath)).toEqual([undefined, "failed-path"]);
    // Recovery also clears the strikes behind the hold, so the next reset
    // starts the count over instead of re-holding on one failure.
    transportFailure(pm, A);
    expect(pm.isOnCooldown(A)).toBe(false);
  });

  it("demotes stale model paths and does not probe a transport-held node to pin it", async () => {
    const { updates, manager } = fixture();
    Object.assign(updates, { [A]: NOW - 43 * MIN, [B]: NOW });
    const fetch = vi.fn(async (url: string) => Response.json({ data: [{
      path: SELECTOR,
      model: { id: MODEL, sats_pricing: { prompt: url.startsWith(A) ? 1 : 2, completion: 1 } },
    }] }));
    vi.stubGlobal("fetch", fetch);
    const pm = manager();
    const paths = async () => (await pm.getModelPathProviderRanking(MODEL)).map(({ baseUrl }) => baseUrl);
    expect(await paths()).toEqual([B, A]);
    clearModelPathsCache();
    fetch.mockClear();
    transportHold(pm, B);
    expect(await paths()).toEqual([A]);
    expect(fetch.mock.calls.some(([url]) => url.startsWith(B))).toBe(false);
  });
});
