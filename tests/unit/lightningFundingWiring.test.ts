import { afterEach, describe, expect, it, vi } from "vitest";
import { BalanceManager } from "../../wallet/BalanceManager";
import { RoutstrClient } from "../../client/RoutstrClient";
import { InsufficientBalanceError } from "../../core/errors";
import type { DiscoveryAdapter } from "../../discovery/interfaces";
import type { Bolt11PaymentResult, StorageAdapter, WalletAdapter } from "../../wallet/interfaces";

const BASE_URL = "https://provider.example/";
const NEXT_URL = "https://next.example/";
const MINT_URL = "https://mint.example/";
const API_KEY = "sk-existing";
const FUTURE = Math.floor(Date.now() / 1000) + 3_600;

const invoice = (id: string, amountSats: number) => ({
  invoice_id: id,
  bolt11: `lnbc-${id}`,
  amount_sats: amountSats,
  payment_hash: `hash-${id}`,
  expires_at: FUTURE,
});

const pendingStatus = (amountSats = 100) => ({
  status: "pending",
  api_key: null,
  amount_sats: amountSats,
  created_at: 1,
  expires_at: FUTURE,
});

const paidStatus = (apiKey: string | null, amountSats = 100) => ({
  status: "paid",
  api_key: apiKey,
  amount_sats: amountSats,
  paid_at: 2,
  created_at: 1,
  expires_at: FUTURE,
});

const paidMelt: Extract<Bolt11PaymentResult, { state: "paid" }> = {
  state: "paid",
  mintUrl: MINT_URL,
  quoteId: "quote-1",
  amount: 100,
  unit: "sat",
};

const pendingMelt: Extract<Bolt11PaymentResult, { state: "pending" }> = {
  state: "pending",
  mintUrl: MINT_URL,
  quoteId: "quote-p",
};

/** Route provider HTTP calls by path so Lightning and wallet reads can coexist. */
function routeFetch(handlers: {
  status?: () => unknown;
  balance?: () => unknown;
  invoiceAmount?: () => unknown;
}) {
  const calls: Array<{ url: string; method: string; body: unknown; auth: string | null }> = [];
  const fetcher = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init.method ?? "GET", body, auth: headers.get("authorization") });
    if (url.endsWith("/v2/lightning/invoice")) {
      const amount = Number((body as { amount_sats?: number })?.amount_sats ?? 100);
      const handler = handlers.invoiceAmount?.() ?? invoice(`inv-${calls.length}`, amount);
      return new Response(JSON.stringify(handler), { status: 200 });
    }
    if (url.endsWith("/status")) {
      return new Response(JSON.stringify(handlers.status?.() ?? pendingStatus()), { status: 200 });
    }
    if (url.endsWith("/v1/wallet/info")) {
      return new Response(JSON.stringify(handlers.balance?.() ?? { balance: 150_000, reserved: 0 }), {
        status: 200,
      });
    }
    throw new Error(`Unexpected fetch ${url}`);
  });
  return { fetcher: fetcher as unknown as typeof fetch, calls };
}

function createStorage() {
  const keys = new Map<string, { key: string; baseUrl: string; balance: number; reserved: number; lastUsed: number | null }>();
  let cached: ReturnType<StorageAdapter["getCachedReceiveTokens"]> = [];
  const storage: StorageAdapter = {
    getXcashuTokens: () => ({}),
    getXcashuTokensForBaseUrl: () => [],
    addXcashuToken: () => {},
    removeXcashuToken: () => {},
    clearXcashuTokensForBaseUrl: () => {},
    updateXcashuTokenTryCount: () => {},
    saveProviderInfo: () => {},
    getProviderInfo: () => null,
    getApiKey: (baseUrl) => keys.get(baseUrl) ?? null,
    setApiKey: (baseUrl, key) => {
      keys.set(baseUrl, { baseUrl, key, balance: 0, reserved: 0, lastUsed: Date.now() });
    },
    updateApiKeyBalance: (baseUrl, balance, reserved) => {
      const entry = keys.get(baseUrl);
      if (entry) {
        entry.balance = balance;
        entry.reserved = reserved ?? entry.reserved ?? 0;
      }
    },
    touchApiKeyLastUsed: () => {},
    removeApiKey: (baseUrl) => { keys.delete(baseUrl); },
    getAllApiKeys: () => [...keys.values()],
    getApiKeyDistribution: () =>
      [...keys.values()].map((entry) => ({
        baseUrl: entry.baseUrl,
        amount: entry.balance,
        reserved: entry.reserved,
      })),
    getChildKey: () => null,
    setChildKey: () => {},
    updateChildKeyBalance: () => {},
    removeChildKey: () => {},
    getAllChildKeys: () => [],
    getCachedReceiveTokens: () => cached,
    setCachedReceiveTokens: (entries) => {
      cached = entries.map((entry) => ({ ...entry, createdAt: entry.createdAt ?? Date.now() }));
    },
    flush: async () => {},
  };
  return { storage, keys };
}

const createDiscovery = (): DiscoveryAdapter => ({
  getCachedModels: () => ({}),
  setCachedModels: () => {},
  getCachedMints: () => ({ [BASE_URL]: [MINT_URL] }),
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
  getBaseUrlsLastUpdate: () => null,
  setBaseUrlsList: () => {},
  setBaseUrlsLastUpdate: () => {},
  getRoutstr21Models: () => [],
  setRoutstr21Models: () => {},
  getRoutstr21ModelsLastUpdate: () => null,
  setRoutstr21ModelsLastUpdate: () => {},
});

function createWallet(options: {
  withBolt11?: boolean;
  melt?: () => Promise<Bolt11PaymentResult>;
  activeMint?: string | null;
} = {}) {
  const sendBolt11 = vi.fn(options.melt ?? (async () => paidMelt));
  const wallet: WalletAdapter = {
    getBalances: async () => ({ [MINT_URL]: 500 }),
    getMintUnits: () => ({ [MINT_URL]: "sat" }),
    getActiveMintUrl: () => (options.activeMint === undefined ? MINT_URL : options.activeMint),
    sendToken: async () => "cashu_unused",
    receiveToken: async () => ({ success: true, amount: 100, unit: "sat" }),
    ...(options.withBolt11 === false ? {} : { sendBolt11 }),
  };
  return { wallet, sendBolt11 };
}

function throttledManager(withBolt11 = true) {
  const { storage } = createStorage();
  storage.setApiKey(BASE_URL, API_KEY);
  const { wallet, sendBolt11 } = createWallet({ withBolt11 });
  const manager = new BalanceManager(wallet, storage, createDiscovery());
  // Mark the funded accepted mint as throttled so createProviderToken reports
  // rate-limited-mint without touching a mint.
  manager.recordMintRateLimit(BASE_URL, MINT_URL);
  return { manager, storage, wallet, sendBolt11 };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("LightningFunding wiring: top-up path", () => {
  it("funds a throttled top-up over Lightning and refreshes the key balance", async () => {
    const { manager, storage, sendBolt11 } = throttledManager();
    const { fetcher, calls } = routeFetch({
      invoiceAmount: () => invoice("inv-top", 100),
      status: () => paidStatus(null, 100),
      balance: () => ({ balance: 150_000, reserved: 0 }),
    });
    vi.stubGlobal("fetch", fetcher);

    const result = await manager.topUp({
      mintUrl: MINT_URL,
      baseUrl: BASE_URL,
      amount: 100,
      token: API_KEY,
    });

    expect(result).toMatchObject({ success: true, toppedUpAmount: 100 });
    expect(sendBolt11).toHaveBeenCalledWith("lnbc-inv-top", {
      mintUrl: MINT_URL,
      maxFee: undefined,
    });
    const invoiceCall = calls.find((call) => call.url.endsWith("/v2/lightning/invoice"));
    expect(invoiceCall?.body).toEqual({ amount_sats: 100, purpose: "topup" });
    expect(invoiceCall?.auth).toBe(`Bearer ${API_KEY}`);
    expect(storage.getApiKey(BASE_URL)).toMatchObject({ key: API_KEY, balance: 150 });
  });

  it("behaves exactly as before when the adapter cannot pay a BOLT11", async () => {
    const { manager, sendBolt11 } = throttledManager(false);
    const { fetcher } = routeFetch({});
    vi.stubGlobal("fetch", fetcher);

    const result = await manager.topUp({
      mintUrl: MINT_URL,
      baseUrl: BASE_URL,
      amount: 100,
      token: API_KEY,
    });

    expect(result).toMatchObject({
      success: false,
      fundingUnavailable: "rate-limited-mint",
    });
    expect(sendBolt11).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("surfaces a pending Lightning invoice as a failure with lightningPending and the funding reason", async () => {
    const { manager, sendBolt11 } = throttledManager();
    const { fetcher } = routeFetch({
      invoiceAmount: () => invoice("inv-pending", 100),
    });
    sendBolt11.mockResolvedValueOnce(pendingMelt);
    vi.stubGlobal("fetch", fetcher);

    const result = await manager.topUp({
      mintUrl: MINT_URL,
      baseUrl: BASE_URL,
      amount: 100,
      token: API_KEY,
    });

    expect(result).toMatchObject({
      success: false,
      lightningPending: true,
      fundingUnavailable: "rate-limited-mint",
    });
    expect(result.message).toMatch(/Lightning invoice/i);
  });
});

describe("LightningFunding wiring: 402 handler", () => {
  const model = {
    id: "gpt-test",
    name: "GPT Test",
    sats_pricing: { prompt: 1, completion: 1, max_cost: 100 },
  };
  const params = {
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
  };
  const body = JSON.stringify({
    detail: {
      error: {
        message: "Insufficient balance: 100 sats required; 20 sats available.",
        type: "insufficient_quota",
        code: "insufficient_balance",
      },
    },
  });

  function clientWithNext() {
    const providerManager = {
      markFailed: vi.fn(),
      getFailedProviders: () => new Set<string>(),
      findNextBestProvider: vi.fn(() => NEXT_URL),
      getModelForProvider: vi.fn(async () => model),
      getRequiredSatsForModel: vi.fn(() => 100),
    } as any;
    const { storage } = createStorage();
    storage.setApiKey(BASE_URL, API_KEY);
    const { wallet } = createWallet();
    const client = new RoutstrClient(
      wallet,
      storage,
      createDiscovery(),
      "ERROR",
      "apikeys",
      { providerManager },
    );
    vi.spyOn(client.getBalanceManager(), "getTokenBalance").mockResolvedValue({
      amount: 20_000,
      reserved: 0,
      unit: "msat",
      apiKey: API_KEY,
      readSeq: 1,
    });
    return { client, providerManager };
  }

  it("does not fail over a throttled 402 to another provider", async () => {
    const { client, providerManager } = clientWithNext();
    vi.spyOn(client.getBalanceManager() as any, "_topUpImpl").mockResolvedValue({
      success: false,
      message: "Mint is throttled",
      fundingUnavailable: "rate-limited-mint",
      required: 100,
      available: 500,
      maxMintBalance: 500,
      maxMintUrl: MINT_URL,
    });

    await expect(
      (client as any)._handleErrorResponse(params, API_KEY, 402, "req-402", body, 0),
    ).rejects.toMatchObject({
      name: "InsufficientBalanceError",
      fundingUnavailable: "rate-limited-mint",
    });
    expect(providerManager.findNextBestProvider).not.toHaveBeenCalled();
    expect(providerManager.markFailed).not.toHaveBeenCalled();
  });

  it("keeps a pending Lightning top-up on the same provider without failover", async () => {
    const { client, providerManager } = clientWithNext();
    vi.spyOn(client.getBalanceManager() as any, "_topUpImpl").mockResolvedValue({
      success: false,
      message: "A Lightning invoice is open",
      fundingUnavailable: "rate-limited-mint",
      lightningPending: true,
      required: 100,
      available: 500,
      maxMintBalance: 500,
      maxMintUrl: MINT_URL,
    });

    await expect(
      (client as any)._handleErrorResponse(params, API_KEY, 402, "req-402", body, 0),
    ).rejects.toMatchObject({
      name: "InsufficientBalanceError",
      fundingUnavailable: "rate-limited-mint",
    });
    expect(providerManager.findNextBestProvider).not.toHaveBeenCalled();
  });

  it("still fails over a provider-mint shortfall to another provider", async () => {
    const { client, providerManager } = clientWithNext();
    vi.spyOn(client.getBalanceManager() as any, "_topUpImpl").mockResolvedValue({
      success: false,
      providerMintsShort: true,
      providerBaseUrl: BASE_URL,
      acceptedMints: [MINT_URL],
      message: "No funded mint accepted by provider",
    });
    vi.spyOn(client as any, "_spendToken").mockResolvedValue({
      token: "next-key",
      tokenBalance: 100,
      tokenReserved: 0,
      tokenBalanceUnit: "sat",
      tokenBalanceUnknown: false,
    });
    vi.spyOn(client as any, "_makeRequest").mockResolvedValue(new Response("ok", { status: 200 }));

    const response = await (client as any)._handleErrorResponse(
      params,
      API_KEY,
      402,
      "req-402",
      body,
      0,
    );
    expect(response.status).toBe(200);
    expect(providerManager.findNextBestProvider).toHaveBeenCalled();
  });
});

describe("LightningFunding wiring: create path", () => {
  function createClient(options: { melt?: () => Promise<Bolt11PaymentResult>; activeMint?: string | null } = {}) {
    const { storage } = createStorage();
    const { wallet, sendBolt11 } = createWallet(options);
    const client = new RoutstrClient(
      wallet,
      storage,
      createDiscovery(),
      "ERROR",
      "apikeys",
    );
    return { client, storage, wallet, sendBolt11 };
  }

  const spendParams = (amount = 100) => ({
    mode: "off" as const,
    mintUrl: MINT_URL,
    amount,
    baseUrl: BASE_URL,
  });

  it("funds a new provider key over Lightning when Cashu funding is unavailable", async () => {
    const { client, storage, sendBolt11 } = createClient();
    // bootstrap deposit = ceil(100 * 1.4) = 140
    const { fetcher, calls } = routeFetch({
      invoiceAmount: () => invoice("inv-create", 140),
      status: () => paidStatus("sk-new", 140),
      balance: () => ({ balance: 140_000, reserved: 0 }),
    });
    vi.stubGlobal("fetch", fetcher);
    vi.spyOn(client.getCashuSpender(), "spend").mockRejectedValue(
      Object.assign(
        new InsufficientBalanceError(140, 500, 500, MINT_URL),
        { fundingUnavailable: "rate-limited-mint" as const },
      ),
    );

    const result = await (client as any)._spendToken(spendParams(100));

    expect(result.token).toBe("sk-new");
    expect(storage.getApiKey(BASE_URL)?.key).toBe("sk-new");
    expect(sendBolt11).toHaveBeenCalledWith("lnbc-inv-create", {
      mintUrl: MINT_URL,
      maxFee: undefined,
    });
    const invoiceCall = calls.find((call) => call.url.endsWith("/v2/lightning/invoice"));
    expect(invoiceCall?.body).toEqual({ amount_sats: 140, purpose: "create" });
    expect(invoiceCall?.auth).toBeNull();
  });

  it("rethrows the original typed error when Lightning funding is unavailable", async () => {
    const { client, sendBolt11 } = createClient({ activeMint: null });
    const fetcher = vi.fn(async () => {
      throw new Error("no provider call expected");
    });
    vi.stubGlobal("fetch", fetcher);
    const original = Object.assign(
      new InsufficientBalanceError(140, 500, 500, MINT_URL),
      { fundingUnavailable: "rate-limited-mint" as const },
    );
    vi.spyOn(client.getCashuSpender(), "spend").mockRejectedValue(original);

    await expect((client as any)._spendToken(spendParams(100))).rejects.toBe(original);
    expect(sendBolt11).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("coalesces concurrent create funding into one invoice and one melt", async () => {
    const { client, sendBolt11 } = createClient({
      melt: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return paidMelt;
      },
    });
    const { fetcher, calls } = routeFetch({
      invoiceAmount: () => invoice("inv-shared", 140),
      status: () => paidStatus("sk-shared", 140),
      balance: () => ({ balance: 140_000, reserved: 0 }),
    });
    vi.stubGlobal("fetch", fetcher);
    vi.spyOn(client.getCashuSpender(), "spend").mockRejectedValue(
      Object.assign(
        new InsufficientBalanceError(140, 500, 500, MINT_URL),
        { fundingUnavailable: "rate-limited-mint" as const },
      ),
    );

    const [a, b] = await Promise.all([
      (client as any)._spendToken(spendParams(100)),
      (client as any)._spendToken(spendParams(100)),
    ]);

    expect(a.token).toBe("sk-shared");
    expect(b.token).toBe("sk-shared");
    expect(sendBolt11).toHaveBeenCalledTimes(1);
    expect(calls.filter((call) => call.url.endsWith("/v2/lightning/invoice"))).toHaveLength(1);
  });
});
