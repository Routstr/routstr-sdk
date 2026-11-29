import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createSdkStore: vi.fn(), createSqliteDriver: vi.fn(), spawn: vi.fn(),
  recoverCachedReceiveTokens: vi.fn(), refundProviders: vi.fn(), refundXcashuTokens: vi.fn(),
  supportsEnclavaProvider: vi.fn(), primeEnclavaProviders: vi.fn(), ambientClient: vi.fn(),
  getApiKeyDistribution: vi.fn(), getCachedReceiveTokens: vi.fn(), getXcashuTokens: vi.fn(),
}));
vi.mock("child_process", () => ({ spawn: mocks.spawn }));
vi.mock("../../storage", () => ({
  createSdkStore: mocks.createSdkStore,
  createStorageAdapterFromStore: () => ({
    getApiKeyDistribution: mocks.getApiKeyDistribution,
    getCachedReceiveTokens: mocks.getCachedReceiveTokens,
    getXcashuTokens: mocks.getXcashuTokens,
  }),
  createDiscoveryAdapterFromStore: () => ({}),
}));
vi.mock("../../storage/node", () => ({ createSqliteDriver: mocks.createSqliteDriver }));
vi.mock("../../client/RoutstrClient", () => ({ RoutstrClient: class {
  constructor() { mocks.ambientClient(); }
  getCashuSpender() { return mocks; }
} }));
vi.mock("../../client/NodeRoutstrClient", () => ({ NodeRoutstrClient: class {
  supportsEnclavaProvider = mocks.supportsEnclavaProvider;
  primeEnclavaProviders = mocks.primeEnclavaProviders;
  getCashuSpender() { return mocks; }
} }));

import { runRefundAll, type RefundClientFactoryContext } from "../../scripts/refund-all-lib";

const provider = "https://provider.example";
const mint = "https://mint.example/Bitcoin";
const factoryPath = "./local-pins.mjs";

function localFactory() {
  return vi.fn(async (_path: string) => ({ NodeRoutstrClient, walletAdapter, storageAdapter, discoveryAdapter }: RefundClientFactoryContext) =>
    new NodeRoutstrClient(walletAdapter, storageAdapter, discoveryAdapter, "min", "apikeys"));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("unexpected network I/O"); }));
  mocks.createSdkStore.mockReturnValue({ store: {}, hydrate: Promise.resolve() });
  mocks.getApiKeyDistribution.mockReturnValue([{ baseUrl: `${provider}/`, amount: 21 }]);
  mocks.getCachedReceiveTokens.mockReturnValue([]);
  mocks.getXcashuTokens.mockReturnValue({ [`${provider}/legacy/`]: [{ token: "cashu-fixture" }] });
  mocks.recoverCachedReceiveTokens.mockResolvedValue([]);
  mocks.refundProviders.mockResolvedValue([]);
  mocks.refundXcashuTokens.mockResolvedValue([]);
  mocks.supportsEnclavaProvider.mockReturnValue(true);
  mocks.primeEnclavaProviders.mockResolvedValue(new Map([[provider, { status: "fulfilled" }]]));
});

afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  expect(mocks.spawn).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("refund-all CLI", () => {
  it.each([
    [], ["--xcashu"], ["--allow-unpinned", "--xcahu"], ["-x"],
    ["--allow-unpinned", "--client-factory", factoryPath], ["--allow-unpinned", "--allow-unpinned"],
    ["--client-factory", "--xcashu"], ["--client-factory"], ["--client-factory", "https://host/a.mjs"],
    ["--allow-unpinned", "--xcashu", "--xcashu"], ["--allow-unpinned", mint, mint],
    ["--allow-unpinned", "file:///tmp/mint"], ["--client-factory", factoryPath, "--help"],
  ].map(args => ({ args })))("rejects $args before loading storage or factory", async ({ args }) => {
    const load = localFactory();
    await expect(runRefundAll(args, load)).rejects.toThrow();
    expect(load).not.toHaveBeenCalled();
    expect(mocks.createSqliteDriver).not.toHaveBeenCalled();
    expect(mocks.ambientClient).not.toHaveBeenCalled();
  });

  it("shows help without touching storage", async () => {
    await runRefundAll(["--help"]);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("--allow-unpinned"));
    expect(mocks.createSdkStore).not.toHaveBeenCalled();
  });

  it("sweeps stored API keys only after explicit ambient opt-in", async () => {
    await runRefundAll([mint, "--allow-unpinned"]);
    expect(mocks.ambientClient).toHaveBeenCalledOnce();
    expect(mocks.recoverCachedReceiveTokens).toHaveBeenCalledOnce();
    expect(mocks.refundProviders).toHaveBeenCalledWith(mint, true);
    expect(mocks.refundXcashuTokens).not.toHaveBeenCalled();
  });

  it.each([false, true])("uses the pinned and primed factory client (legacy=%s)", async xcashu => {
    const load = localFactory();
    await runRefundAll(["--client-factory", factoryPath, mint, ...(xcashu ? ["--xcashu"] : [])], load);
    expect(load).toHaveBeenCalledWith(factoryPath);
    expect(mocks.ambientClient).not.toHaveBeenCalled();
    expect(mocks.supportsEnclavaProvider).toHaveBeenCalledWith(provider);
    expect(mocks.primeEnclavaProviders).toHaveBeenCalledWith(true);
    if (xcashu) {
      expect(mocks.refundXcashuTokens).toHaveBeenCalledWith(mint);
      expect(mocks.recoverCachedReceiveTokens).not.toHaveBeenCalled();
      expect(mocks.refundProviders).not.toHaveBeenCalled();
    } else {
      expect(mocks.refundProviders).toHaveBeenCalledWith(mint, true);
      expect(mocks.recoverCachedReceiveTokens).toHaveBeenCalledOnce();
    }
  });

  it("does not sweep targets missing a pin or prime result", async () => {
    mocks.supportsEnclavaProvider.mockReturnValueOnce(false);
    await expect(runRefundAll(["--client-factory", factoryPath], localFactory())).rejects.toThrow(/No Enclava pin/);
    mocks.primeEnclavaProviders.mockResolvedValueOnce(new Map());
    await expect(runRefundAll(["--client-factory", factoryPath], localFactory())).rejects.toThrow(/Could not prime/);
    expect(mocks.ambientClient).not.toHaveBeenCalled();
    expect(mocks.recoverCachedReceiveTokens).not.toHaveBeenCalled();
    expect(mocks.refundProviders).not.toHaveBeenCalled();
  });

  it("rejects bad module exports and never falls back if factory rejects", async () => {
    const args = ["--client-factory", factoryPath];
    await expect(runRefundAll(args, async () => undefined)).rejects.toThrow(/must export/);
    await expect(runRefundAll(args, async () => () => ({}))).rejects.toThrow(/must return a NodeRoutstrClient/);
    await expect(runRefundAll(args, async () => () => { throw new Error("factory failed"); })).rejects.toThrow(/factory failed/);
    expect(mocks.ambientClient).not.toHaveBeenCalled();
    expect(mocks.refundProviders).not.toHaveBeenCalled();
  });
});
