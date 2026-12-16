import { afterEach, describe, expect, it, vi } from "vitest";
import { RoutstrClient } from "../../client/RoutstrClient";
import type { DiscoveryAdapter } from "../../discovery/interfaces";
import type { Model, TopUpResult } from "../../core/types";
import type { StorageAdapter, WalletAdapter } from "../../wallet/interfaces";

const BASE_URL = "https://provider.example.com/";
const MINT_URL = "https://mint.example.com";
const API_KEY = "sk-test-key";

const createWallet = (): WalletAdapter => ({
  getBalances: async () => ({}),
  getMintUnits: () => ({}),
  getActiveMintUrl: () => MINT_URL,
  sendToken: async () => "cashu-token",
  receiveToken: async () => ({ success: true, amount: 100, unit: "sat" }),
});

const createStorage = (): StorageAdapter => ({
  getXcashuTokens: () => ({}),
  getXcashuTokensForBaseUrl: () => [],
  addXcashuToken: () => {},
  removeXcashuToken: () => {},
  clearXcashuTokensForBaseUrl: () => {},
  updateXcashuTokenTryCount: () => {},
  getApiKeyDistribution: () => [],
  getApiKey: () => ({
    key: API_KEY,
    baseUrl: BASE_URL,
    balance: 0,
    lastUsed: null,
  }),
  setApiKey: () => {},
  updateApiKeyBalance: () => {},
  touchApiKeyLastUsed: () => {},
  removeApiKey: () => {},
  getAllApiKeys: () => [],
  getChildKey: () => null,
  setChildKey: () => {},
  updateChildKeyBalance: () => {},
  removeChildKey: () => {},
  getAllChildKeys: () => [],
  getCachedReceiveTokens: () => [],
  setCachedReceiveTokens: () => {},
  saveProviderInfo: () => {},
  getProviderInfo: () => null,
});

const createDiscovery = (): DiscoveryAdapter => ({
  getCachedModels: () => ({}),
  setCachedModels: () => {},
  getCachedMints: () => ({}),
  setCachedMints: () => {},
  getCachedProviderInfo: () => ({}),
  setCachedProviderInfo: () => {},
  getProviderLastUpdate: () => null,
  setProviderLastUpdate: () => {},
  getLastUsedModel: () => null,
  setLastUsedModel: () => {},
  getDisabledProviders: () => [],
  setDisabledProviders: () => {},
  getBaseUrlsList: () => [],
  setBaseUrlsList: () => {},
  getBaseUrlsLastUpdate: () => null,
  setBaseUrlsList: () => {},
  setBaseUrlsLastUpdate: () => {},
  getRoutstr21Models: () => [],
  setRoutstr21Models: () => {},
  getRoutstr21ModelsLastUpdate: () => null,
  setRoutstr21ModelsLastUpdate: () => {},
});

const model = {
  id: "gpt-test",
  name: "GPT Test",
  sats_pricing: { prompt: 1, completion: 1, max_cost: 100 },
} as Model;

const localInsufficientBalanceBody = JSON.stringify({
  detail: {
    error: {
      message: "Insufficient balance: 100 sats required; 20 sats available.",
      type: "insufficient_quota",
      code: "insufficient_balance",
    },
  },
});

function createClient(
  storageOverrides: Partial<StorageAdapter> = {},
  providerManagerOverrides: Record<string, unknown> = {}
) {
  const updateApiKeyBalance = vi.fn();
  const storage = {
    ...createStorage(),
    updateApiKeyBalance,
    ...storageOverrides,
  } as StorageAdapter;
  const providerManager = {
    recordSuccess: vi.fn(),
    markFailed: vi.fn(),
    getFailedProviders: () => new Set([BASE_URL]),
    findNextBestProvider: vi.fn(() => null),
    ...providerManagerOverrides,
  } as any;
  const client = new RoutstrClient(
    createWallet(),
    storage,
    createDiscovery(),
    "ERROR",
    "apikeys",
    { providerManager }
  );
  return { client, providerManager, updateApiKeyBalance };
}

/** Call _topUpIfNeeded with a balance snapshot. */
function topUpIfNeeded(
  client: RoutstrClient,
  snapshot: Partial<{
    token: string;
    baseUrl: string;
    mintUrl: string;
    requiredSats: number;
    tokenBalance: number;
    tokenReserved: number;
    tokenBalanceUnit: "sat" | "msat";
    tokenBalanceUnknown: boolean;
  }> = {}
) {
  return (client as any)._topUpIfNeeded({
    token: API_KEY,
    baseUrl: BASE_URL,
    mintUrl: MINT_URL,
    requiredSats: 100,
    tokenBalance: 20, // sat — below the 100-sat requirement
    tokenReserved: 0,
    tokenBalanceUnit: "sat",
    tokenBalanceUnknown: false,
    ...snapshot,
  });
}

describe("RoutstrClient proactive (pre-request) topup", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("tops up when the snapshot balance is below the required sats", async () => {
    const { client, updateApiKeyBalance } = createClient();
    const balanceManager = client.getBalanceManager();
    vi.spyOn(balanceManager, "getTokenBalance").mockResolvedValue({
      amount: 20_000, // 20 sat — fresh check still short
      reserved: 0,
      unit: "msat",
      apiKey: API_KEY,
    });
    const topUp = vi
      .spyOn(balanceManager as any, "_topUpImpl")
      .mockResolvedValue({ success: true, toppedUpAmount: 120, message: "ok" });

    topUpIfNeeded(client);

    await vi.waitFor(() => expect(topUp).toHaveBeenCalledOnce());
    // target = 100 * 1.4 = 140; shortfall = 140 - 20 = 120 (floor 21)
    expect(topUp).toHaveBeenCalledWith(expect.objectContaining({
      mode: "off",
      signal: expect.any(AbortSignal),
      mintUrl: MINT_URL,
      baseUrl: BASE_URL,
      amount: 120,
      token: API_KEY,
      sizing: expect.objectContaining({ requiredSats: 100, providerKeyAvailableSats: 20 }),
    }));
    // No optimistic stale snapshot write: only provider reads establish balance.
    expect(updateApiKeyBalance).not.toHaveBeenCalled();
  });

  it("treats the snapshot as available balance instead of deducting reserved twice", async () => {
    const { client, updateApiKeyBalance } = createClient();
    const balanceManager = client.getBalanceManager();
    vi.spyOn(balanceManager, "getTokenBalance").mockResolvedValue({
      amount: 120_000, // 120 sat *available*: already net of the 30 sat held
      reserved: 30_000, // 30 sat reserved — informational, not deducted again
      unit: "msat",
      apiKey: API_KEY,
    });
    const topUp = vi
      .spyOn(balanceManager as any, "_topUpImpl")
      .mockResolvedValue({ success: true, message: "ok" });

    // target = 140. The gap is 140 - 120 = 20, floored to 21. Subtracting
    // `reserved` a second time would wrongly report 90 available and deposit
    // 50, over-funding the key by the held amount.
    topUpIfNeeded(client, { tokenBalance: 120, tokenReserved: 30 });

    await vi.waitFor(() => expect(topUp).toHaveBeenCalledOnce());
    expect(topUp).toHaveBeenCalledWith(expect.objectContaining({
      mode: "off",
      signal: expect.any(AbortSignal),
      mintUrl: MINT_URL,
      baseUrl: BASE_URL,
      amount: 21,
      token: API_KEY,
      sizing: expect.objectContaining({ requiredSats: 100, providerKeyAvailableSats: 120 }),
    }));
    expect(updateApiKeyBalance).not.toHaveBeenCalled();
  });

  it("applies the 0.21-floor when the shortfall is tiny", async () => {
    const { client } = createClient();
    const balanceManager = client.getBalanceManager();
    vi.spyOn(balanceManager, "getTokenBalance").mockResolvedValue({
      amount: 125_000, // 125 sat → shortfall vs target = 15 < 0.21 * 100
      reserved: 0,
      unit: "msat",
      apiKey: API_KEY,
    });
    const topUp = vi
      .spyOn(balanceManager as any, "_topUpImpl")
      .mockResolvedValue({ success: true, message: "ok" });

    topUpIfNeeded(client, { tokenBalance: 125 });

    await vi.waitFor(() => expect(topUp).toHaveBeenCalledOnce());
    // floor = 0.21 * 100 = 21
    expect(topUp).toHaveBeenCalledWith(expect.objectContaining({
      mode: "off",
      signal: expect.any(AbortSignal),
      mintUrl: MINT_URL,
      baseUrl: BASE_URL,
      amount: 21,
      token: API_KEY,
      sizing: expect.objectContaining({ requiredSats: 100, providerKeyAvailableSats: 125 }),
    }));
  });

  it("never tops up less than the minimum deposit", async () => {
    const { client } = createClient();
    const topUp = vi
      .spyOn(client.getBalanceManager() as any, "_topUpImpl")
      .mockResolvedValue({ success: true, message: "ok" });

    vi.spyOn(client.getBalanceManager(), "getTokenBalance").mockResolvedValue({
      amount: 3500, reserved: 0, unit: "msat", apiKey: API_KEY,
    });
    // target = 3 * 1.4 = 4.2; shortfall = 0.7. A 1-sat token is worth no
    // more than its own redemption fee at a 100 ppk mint.
    topUpIfNeeded(client, { requiredSats: 3, tokenBalance: 3.5 });

    await vi.waitFor(() => expect(topUp).toHaveBeenCalledOnce());
    expect(topUp).toHaveBeenCalledWith(expect.objectContaining({
      mode: "off",
      signal: expect.any(AbortSignal),
      mintUrl: MINT_URL,
      baseUrl: BASE_URL,
      amount: 7,
      token: API_KEY,
      sizing: expect.objectContaining({ requiredSats: 3, providerKeyAvailableSats: 3.5 }),
    }));
  });

  it("ignores a stale low snapshot when the fresh balance covers the target", async () => {
    const { client } = createClient();
    const manager = client.getBalanceManager();
    const read = vi.spyOn(manager, "getTokenBalance").mockResolvedValue({
      amount: 150_000, reserved: 10_000, unit: "msat", apiKey: API_KEY,
    });
    const deposit = vi.spyOn(manager as any, "_topUpImpl");
    await topUpIfNeeded(client);
    expect(read).toHaveBeenCalledOnce();
    expect(deposit).not.toHaveBeenCalled();
  });

  it("does not spin off when the snapshot balance is already sufficient", async () => {
    const { client } = createClient();
    const topUp = vi.spyOn(client.getBalanceManager() as any, "_topUpImpl");

    topUpIfNeeded(client, { tokenBalance: 200 }); // ≥ required * 1.4 (margin)
    await new Promise((r) => setTimeout(r, 10));

    expect(topUp).not.toHaveBeenCalled();
  });

  it("does not spin off when the balance snapshot is unknown", async () => {
    const { client } = createClient();
    const topUp = vi.spyOn(client.getBalanceManager() as any, "_topUpImpl");

    topUpIfNeeded(client, { tokenBalanceUnknown: true, tokenBalance: 0 });
    await new Promise((r) => setTimeout(r, 10));

    expect(topUp).not.toHaveBeenCalled();
  });

  it("does not reject when an awaited topup fails", async () => {
    const { client } = createClient();
    const balanceManager = client.getBalanceManager();
    vi.spyOn(balanceManager, "getTokenBalance").mockResolvedValue({
      amount: 20_000,
      reserved: 0,
      unit: "msat",
      apiKey: API_KEY,
    });
    const topUp = vi
      .spyOn(balanceManager as any, "_topUpImpl")
      .mockResolvedValue({
        success: false,
        message: "Insufficient balance: need 500 have 96",
      });

    await expect(topUpIfNeeded(client)).resolves.toBeUndefined();
    expect(topUp).toHaveBeenCalledOnce();
  });

  it("allows a new proactive attempt as soon as the previous one settles (no cooldown)", async () => {
    const { client, updateApiKeyBalance } = createClient();
    const balanceManager = client.getBalanceManager();
    vi.spyOn(balanceManager, "getTokenBalance").mockResolvedValue({
      amount: 20_000,
      reserved: 0,
      unit: "msat",
      apiKey: API_KEY,
    });
    const topUp = vi
      .spyOn(balanceManager as any, "_topUpImpl")
      .mockResolvedValue({ success: true, message: "ok" });

    await topUpIfNeeded(client);
    expect(topUp).toHaveBeenCalledOnce();
    expect(updateApiKeyBalance).not.toHaveBeenCalled();

    // The first attempt settled, so a new low-balance snapshot may start
    // another one immediately — the in-flight guard is the only
    // concurrency control.
    topUpIfNeeded(client);
    await vi.waitFor(() => expect(topUp).toHaveBeenCalledTimes(2));
  });

  it("shares one in-flight topup between concurrent spin-offs", async () => {
    const { client } = createClient();
    const balanceManager = client.getBalanceManager();
    vi.spyOn(balanceManager, "getTokenBalance").mockResolvedValue({
      amount: 20_000,
      reserved: 0,
      unit: "msat",
      apiKey: API_KEY,
    });
    const topUp = vi
      .spyOn(balanceManager as any, "_topUpImpl")
      .mockImplementation(
        () => new Promise<TopUpResult>((r) => setTimeout(() =>
          r({ success: true, message: "ok" }), 5))
      );

    await Promise.all([topUpIfNeeded(client), topUpIfNeeded(client)]);

    expect(topUp).toHaveBeenCalledOnce();
  });

  it("concurrent requests join an in-flight awaited topup instead of stacking a second deposit", async () => {
    const { client } = createClient();
    const balanceManager = client.getBalanceManager();
    vi.spyOn(balanceManager, "getTokenBalance").mockResolvedValue({
      amount: 20_000, // 20 sat — 402 validation still sees a shortfall
      reserved: 0,
      unit: "msat",
      apiKey: API_KEY,
    });
    let resolveTopUp!: (r: TopUpResult) => void;
    const topUp = vi
      .spyOn(balanceManager as any, "_topUpImpl")
      .mockImplementation(
        () =>
          new Promise<TopUpResult>((res) => {
            resolveTopUp = res;
          })
      );
    // Both pre-request callers wait on the same deposit.
    const first = topUpIfNeeded(client);
    const second = topUpIfNeeded(client);
    await vi.waitFor(() => expect(topUp).toHaveBeenCalledOnce());
    resolveTopUp({ success: true, toppedUpAmount: 112, message: "ok" });
    await Promise.all([first, second]);
    expect(topUp).toHaveBeenCalledOnce();
  });

  it("the 402 handler joins an in-flight margin topup instead of stacking a second deposit", async () => {
    const { client } = createClient();
    const balanceManager = client.getBalanceManager();
    vi.spyOn(balanceManager, "getTokenBalance").mockResolvedValue({
      amount: 20_000,
      reserved: 0,
      unit: "msat",
      apiKey: API_KEY,
    });
    let resolveTopUp!: (r: TopUpResult) => void;
    const topUp = vi.spyOn(balanceManager as any, "_topUpImpl").mockImplementation(
      () =>
        new Promise<TopUpResult>((res) => {
          resolveTopUp = res;
        })
    );
    const retry = vi
      .spyOn(client as any, "_makeRequest")
      .mockResolvedValue(new Response("ok", { status: 200 }));

    await topUpIfNeeded(client, { tokenBalance: 120 }); // margin zone
    await vi.waitFor(() => expect(topUp).toHaveBeenCalledOnce());

    const handled = (client as any)._handleErrorResponse(
      {
        path: "/v1/chat/completions",
        method: "POST",
        body: { model: model.id, messages: [] },
        selectedModel: model,
        baseUrl: BASE_URL,
        mintUrl: MINT_URL,
        token: API_KEY,
        requiredSats: 100,
        headers: {},
        baseHeaders: {},
        tinfoilEnabled: false,
      },
      API_KEY,
      402,
      "req-402",
      localInsufficientBalanceBody,
      0
    );

    resolveTopUp({ success: true, toppedUpAmount: 112, message: "ok" });
    const response = await handled;

    expect(response.status).toBe(200);
    // Exactly one deposit — the 402 handler joined the proactive topup.
    expect(topUp).toHaveBeenCalledOnce();
    expect(retry).toHaveBeenCalledOnce();
  });

  it("awaits the topup before sending a request when available balance is below its price", async () => {
    const { client } = createClient(
      {
        getApiKeyDistribution: () => [
          { baseUrl: BASE_URL, amount: 80, reserved: 30 },
        ],
      },
      {
        getModelForProvider: async () => model,
        getRequiredSatsForModel: () => 100,
      }
    );
    const balanceManager = client.getBalanceManager();
    vi.spyOn(balanceManager, "getTokenBalance").mockResolvedValue({
      amount: 80_000, // 80 sat available — below the 100-sat request
      reserved: 30_000,
      unit: "msat",
      apiKey: API_KEY,
    });
    let resolveTopUp!: (r: TopUpResult) => void;
    const topUp = vi.spyOn(balanceManager as any, "_topUpImpl").mockImplementation(
      () =>
        new Promise<TopUpResult>((resolve) => {
          resolveTopUp = resolve;
        })
    );

    // Hold the actual HTTP request in flight so we can observe ordering.
    let resolveFetch!: (r: Response) => void;
    const fetchMock = vi
      .fn()
      .mockImplementation(
        () =>
          new Promise<Response>((res) => {
            resolveFetch = res;
          })
      );
    vi.stubGlobal("fetch", fetchMock);

    const prepared = (client as any)._prepareRoutedRequest({
      path: "/v1/chat/completions",
      method: "POST",
      body: { model: model.id, messages: [] },
      baseUrl: BASE_URL,
      mintUrl: MINT_URL,
      modelId: model.id,
    });

    await vi.waitFor(() => expect(topUp).toHaveBeenCalledOnce());
    expect(fetchMock).not.toHaveBeenCalled();

    resolveTopUp({ success: true, toppedUpAmount: 50, message: "ok" });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());

    resolveFetch(
      new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    const ctx = await prepared;

    expect(ctx.response.status).toBe(200);
    expect(topUp).toHaveBeenCalledOnce();
  });
});
