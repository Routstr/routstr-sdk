import { afterEach, describe, expect, it, vi } from "vitest";
import { BalanceManager } from "../../wallet/BalanceManager";
import { RoutstrClient } from "../../client/RoutstrClient";
import { LightningFunding } from "../../wallet/LightningFunding";
import { runWalletSend } from "../../wallet/walletSendQueue";
import { InsufficientBalanceError, ProviderMintBalanceError } from "../../core/errors";
import { ProviderPrewriteError } from "../../client/ProviderFetch";
import { PROPORTIONAL_TOPUP_POLICY } from "../../wallet/topupSizing";
import type { DiscoveryAdapter } from "../../discovery/interfaces";
import type { Bolt11PaymentResult, LightningInvoiceEntry, StorageAdapter, WalletAdapter } from "../../wallet/interfaces";
import { bolt11Fixture } from "../fixtures/bolt11";

const BASE_URL = "https://provider.example/";
const NEXT_URL = "https://next.example/";
const MINT_URL = "https://mint.example/";
const API_KEY = "sk-existing";
const FUTURE = Math.floor(Date.now() / 1000) + 3_600;

const invoice = (id: string, amountSats: number) => ({
  invoice_id: id,
  bolt11: bolt11Fixture(id, amountSats),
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
  const lightningInvoices = new Map<string, import("../../wallet/interfaces").LightningInvoiceEntry[]>();
  const normalize = (baseUrl: string) => (baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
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
    getLightningInvoices: () => Object.fromEntries(lightningInvoices),
    getLightningInvoicesForBaseUrl: (baseUrl) => [...(lightningInvoices.get(normalize(baseUrl)) ?? [])],
    addLightningInvoice: (baseUrl, entry) => {
      const key = normalize(baseUrl);
      const list = lightningInvoices.get(key) ?? [];
      const index = list.findIndex((candidate) => candidate.invoiceId === entry.invoiceId);
      lightningInvoices.set(
        key,
        index >= 0 ? list.map((candidate, i) => (i === index ? { ...entry } : candidate)) : [...list, { ...entry }],
      );
    },
    updateLightningInvoice: (baseUrl, invoiceId, patch) => {
      const key = normalize(baseUrl);
      const list = lightningInvoices.get(key) ?? [];
      lightningInvoices.set(
        key,
        list.map((entry) => {
          if (entry.invoiceId !== invoiceId) return entry;
          const updated = { ...entry, ...patch };
          for (const field of Object.keys(patch) as Array<keyof typeof patch>) {
            if (patch[field] === undefined) delete (updated as Record<string, unknown>)[field];
          }
          return updated;
        }),
      );
    },
    removeLightningInvoice: (baseUrl, invoiceId) => {
      const key = normalize(baseUrl);
      const list = lightningInvoices.get(key) ?? [];
      const remaining = list.filter((entry) => entry.invoiceId !== invoiceId);
      if (remaining.length === 0) lightningInvoices.delete(key);
      else lightningInvoices.set(key, remaining);
    },
    flush: async () => {},
  };
  return { storage, keys, lightningInvoices };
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
    expect(sendBolt11).toHaveBeenCalledWith(bolt11Fixture("inv-top", 100), {
      mintUrl: MINT_URL,
      maxFee: undefined,
      expectedAmountSats: 100,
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
    expect(result.lightningFailed).toBeUndefined();
    expect(sendBolt11).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("funds an automatic top-up over Lightning after a provider mint_unreachable retry", async () => {
    const { storage } = createStorage();
    storage.setApiKey(BASE_URL, API_KEY);
    const sendToken = vi.fn(async () => "token:cashu");
    const { wallet, sendBolt11 } = createWallet();
    wallet.sendToken = sendToken;
    wallet.receiveToken = async () => ({ success: true, amount: 140, unit: "sat" });
    const unreachableTopup = JSON.stringify({
      error: {
        message: "Cashu mint is unreachable",
        type: "mint_unreachable",
        code: "cashu_mint_unreachable",
      },
      request_id: "req-topup-unreachable",
    });
    let paid = false;
    const providerFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/wallet/info")) {
        return new Response(JSON.stringify({ balance: paid ? 140_000 : 0, reserved: 0 }), { status: 200 });
      }
      if (url.endsWith("/v1/wallet/topup")) {
        return new Response(unreachableTopup, {
          status: 503,
          headers: { "Content-Type": "application/json", "Retry-After": "0" },
        });
      }
      if (url.endsWith("/v2/lightning/invoice")) {
        return new Response(JSON.stringify(invoice("inv-auto", 140)), { status: 200 });
      }
      if (url.endsWith("/status")) {
        paid = true;
        return new Response(JSON.stringify(paidStatus(null, 140)), { status: 200 });
      }
      throw new Error(`Unexpected fetch ${url}`);
    });
    const manager = new BalanceManager(
      wallet,
      storage,
      createDiscovery(),
      undefined,
      undefined,
      () => providerFetch as any,
    );

    const result = await manager.ensureBalance({
      mintUrl: MINT_URL,
      baseUrl: BASE_URL,
      token: API_KEY,
      requiredSats: 100,
      targetSats: 140,
      minimumDeposit: 7,
      minimumFraction: 0.21,
      sizingPolicy: PROPORTIONAL_TOPUP_POLICY,
      lightningMaxFeeSats: 5,
    });

    expect(result).toMatchObject({ success: true, toppedUpAmount: 140 });
    expect(sendToken).toHaveBeenCalledOnce();
    expect(sendBolt11).toHaveBeenCalledWith(bolt11Fixture("inv-auto", 140), {
      mintUrl: MINT_URL,
      maxFee: 5,
      expectedAmountSats: 140,
    });
    const urls = providerFetch.mock.calls.map(([input]) => String(input));
    expect(urls.filter((url) => url.endsWith("/v1/wallet/topup"))).toHaveLength(1);
    expect(urls.filter((url) => url.endsWith("/v2/lightning/invoice"))).toHaveLength(1);
  });

  it("keeps the original Cashu failure when the wallet cannot cover a Lightning invoice", async () => {
    const { manager, wallet, sendBolt11 } = throttledManager();
    wallet.getBalances = async () => ({ [MINT_URL]: 100 });
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      throw new Error(`Unexpected fetch ${String(input)}`);
    });
    vi.stubGlobal("fetch", fetcher);

    const result = await manager.topUp({
      mintUrl: MINT_URL,
      baseUrl: BASE_URL,
      amount: 100,
      token: API_KEY,
      lightningMaxFeeSats: 5,
    });

    expect(result).toMatchObject({
      success: false,
      fundingUnavailable: "rate-limited-mint",
    });
    expect(result.lightningFailed).toBeUndefined();
    expect(result.lightningPending).toBeUndefined();
    expect(sendBolt11).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not mark a Lightning top-up aborted before dispatch as failed", async () => {
    const { manager, sendBolt11 } = throttledManager();
    const controller = new AbortController();
    controller.abort();
    const failure = {
      success: false,
      message: "Mint is throttled",
      fundingUnavailable: "rate-limited-mint" as const,
    };

    const result = await (manager as any)._lightningTopUp(
      BASE_URL,
      API_KEY,
      100,
      undefined,
      failure,
      controller.signal,
    );

    expect(result).toBeUndefined();
    expect(sendBolt11).not.toHaveBeenCalled();
  });

  it("marks a throttled top-up lightningFailed when the provider cannot create an invoice", async () => {
    const { manager, sendBolt11 } = throttledManager();
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/v2/lightning/invoice")) {
        return new Response(
          JSON.stringify({
            detail: {
              error: {
                message: "Cashu mint is unreachable; no Lightning quote could be requested",
                type: "mint_unreachable",
                code: "lightning_mint_unreachable",
              },
            },
          }),
          { status: 503, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch ${String(input)}`);
    });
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
      lightningFailed: true,
    });
    expect(result.lightningPending).toBeUndefined();
    expect(sendBolt11).not.toHaveBeenCalled();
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
      lightningPending: true,
    });
    expect(providerManager.findNextBestProvider).not.toHaveBeenCalled();
  });

  it("fails over a throttled 402 when the provider cannot create the Lightning invoice", async () => {
    const { client, providerManager } = clientWithNext();
    client.getBalanceManager().recordMintRateLimit(BASE_URL, MINT_URL);
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/v2/lightning/invoice")) {
        return new Response(
          JSON.stringify({
            detail: {
              error: {
                message: "Cashu mint is unreachable; no Lightning quote could be requested",
                type: "mint_unreachable",
                code: "lightning_mint_unreachable",
              },
            },
          }),
          { status: 503, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch ${String(input)}`);
    });
    vi.stubGlobal("fetch", fetcher);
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

  it("fails over to another provider after the Lightning top-up fails without an invoice", async () => {
    const { client, providerManager } = clientWithNext();
    vi.spyOn(client.getBalanceManager() as any, "_topUpImpl").mockResolvedValue({
      success: false,
      message: "Mint is throttled",
      fundingUnavailable: "rate-limited-mint",
      lightningFailed: true,
      required: 100,
      available: 500,
      maxMintBalance: 500,
      maxMintUrl: MINT_URL,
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
    expect(sendBolt11).toHaveBeenCalledWith(bolt11Fixture("inv-create", 140), {
      mintUrl: MINT_URL,
      maxFee: 5,
      expectedAmountSats: 140,
    });
    const invoiceCall = calls.find((call) => call.url.endsWith("/v2/lightning/invoice"));
    expect(invoiceCall?.body).toEqual({ amount_sats: 140, purpose: "create" });
    expect(invoiceCall?.auth).toBeNull();
  });

  it("rethrows the original typed error when Lightning funding is unavailable", async () => {
    const { client, wallet, sendBolt11 } = createClient({ activeMint: null });
    wallet.getBalances = async () => ({});
    wallet.getMintUnits = () => ({});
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
    expect((original as any).lightningFailed).toBeUndefined();
    expect(sendBolt11).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("funds over Lightning after a bootstrap token's mint is reported unreachable", async () => {
    const { client, storage, wallet, sendBolt11 } = createClient();
    wallet.getBalances = async () => ({ [MINT_URL]: 500 });
    wallet.getMintUnits = () => ({ [MINT_URL]: "sat" });
    wallet.sendToken = vi.fn(async () => "cashu_fresh_token");
    wallet.receiveToken = async () => ({ success: true, amount: 140, unit: "sat" });
    let tokenBalance = "cashu_fresh_token";
    const originalSet = storage.setApiKey.bind(storage);
    storage.setApiKey = (baseUrl, key) => {
      tokenBalance = key;
      originalSet(baseUrl, key);
    };
    const unreachable = JSON.stringify({
      error: {
        message: "Cashu mint is unreachable",
        type: "mint_unreachable",
        code: "cashu_mint_unreachable",
      },
      request_id: "req-unreachable",
    });
    let walletInfoCalls = 0;
    const fetcher = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      if (url.endsWith("/v1/wallet/info")) {
        walletInfoCalls++;
        if (tokenBalance === "cashu_fresh_token") {
          return new Response(unreachable, {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ balance: 140_000, reserved: 0 }), { status: 200 });
      }
      if (url.endsWith("/v2/lightning/invoice")) {
        return new Response(JSON.stringify(invoice("inv-unreach", 140)), { status: 200 });
      }
      if (url.endsWith("/status")) {
        return new Response(JSON.stringify(paidStatus("sk-unreach", 140)), { status: 200 });
      }
      throw new Error(`Unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetcher);

    const result = await (client as any)._spendToken(spendParams(100));

    expect(walletInfoCalls).toBeGreaterThanOrEqual(1);
    expect(client.getBalanceManager().getRateLimitedMints(BASE_URL)).toContain(MINT_URL);
    expect(result.token).toBe("sk-unreach");
    expect(storage.getApiKey(BASE_URL)?.key).toBe("sk-unreach");
    expect(sendBolt11).toHaveBeenCalledWith(bolt11Fixture("inv-unreach", 140), {
      mintUrl: MINT_URL,
      maxFee: 5,
      expectedAmountSats: 140,
    });
  });

  it("rotates a bootstrap mint even when Retry-After: 0 expires the cooldown, then funds over Lightning", async () => {
    const { client, storage, wallet, sendBolt11 } = createClient();
    wallet.getBalances = async () => ({ [MINT_URL]: 500 });
    wallet.getMintUnits = () => ({ [MINT_URL]: "sat" });
    const sendToken = vi.fn(async () => "cashu_fresh_token");
    wallet.sendToken = sendToken;
    wallet.receiveToken = async () => ({ success: true, amount: 140, unit: "sat" });
    let tokenBalance = "cashu_fresh_token";
    const originalSet = storage.setApiKey.bind(storage);
    storage.setApiKey = (baseUrl, key) => {
      tokenBalance = key;
      originalSet(baseUrl, key);
    };
    const unreachable = JSON.stringify({
      error: {
        message: "Cashu mint is unreachable",
        type: "mint_unreachable",
        code: "cashu_mint_unreachable",
      },
      request_id: "req-unreachable-expired",
    });
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/wallet/info")) {
        if (tokenBalance === "cashu_fresh_token") {
          return new Response(unreachable, {
            status: 503,
            headers: { "Content-Type": "application/json", "Retry-After": "0" },
          });
        }
        return new Response(JSON.stringify({ balance: 140_000, reserved: 0 }), { status: 200 });
      }
      if (url.endsWith("/v2/lightning/invoice")) {
        return new Response(JSON.stringify(invoice("inv-unreach-expired", 140)), { status: 200 });
      }
      if (url.endsWith("/status")) {
        return new Response(JSON.stringify(paidStatus("sk-unreach-expired", 140)), { status: 200 });
      }
      throw new Error(`Unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetcher);

    const result = await (client as any)._spendToken(spendParams(100));

    expect(client.getBalanceManager().getRateLimitedMints(BASE_URL)).not.toContain(MINT_URL);
    expect(sendToken).toHaveBeenCalledOnce();
    expect(result.token).toBe("sk-unreach-expired");
    expect(sendBolt11).toHaveBeenCalledWith(bolt11Fixture("inv-unreach-expired", 140), {
      mintUrl: MINT_URL,
      maxFee: 5,
      expectedAmountSats: 140,
    });
  });

  it("does not treat a Lightning create aborted before dispatch as a failure", async () => {
    const { client, sendBolt11 } = createClient();
    const controller = new AbortController();
    controller.abort();

    const outcome = await (client as any)._tryLightningCreate(
      BASE_URL,
      140,
      "off",
      controller.signal,
      undefined,
    );

    expect(outcome).toMatchObject({ state: "failed", notAttempted: true });
    expect(sendBolt11).not.toHaveBeenCalled();
  });

  it("marks a throttled create lightningFailed when the provider cannot create an invoice", async () => {
    const { client, wallet, sendBolt11 } = createClient();
    wallet.getBalances = async () => ({ [MINT_URL]: 500 });
    wallet.getMintUnits = () => ({ [MINT_URL]: "sat" });
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/v2/lightning/invoice")) {
        return new Response(
          JSON.stringify({
            detail: {
              error: {
                message: "Cashu mint is unreachable; no Lightning quote could be requested",
                type: "mint_unreachable",
                code: "lightning_mint_unreachable",
              },
            },
          }),
          { status: 503, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch ${String(input)}`);
    });
    vi.stubGlobal("fetch", fetcher);
    const original = Object.assign(
      new InsufficientBalanceError(140, 500, 500, MINT_URL),
      { fundingUnavailable: "rate-limited-mint" as const },
    );
    vi.spyOn(client.getCashuSpender(), "spend").mockRejectedValue(original);

    await expect((client as any)._spendToken(spendParams(100))).rejects.toMatchObject({
      name: "InsufficientBalanceError",
      fundingUnavailable: "rate-limited-mint",
      lightningFailed: true,
    });
    expect(sendBolt11).not.toHaveBeenCalled();
  });

  it("does not attempt Lightning when a Cashu spend resolves without a token", async () => {
    const { client, sendBolt11 } = createClient();
    const fetcher = vi.fn(async () => {
      throw new Error("no provider call expected");
    });
    vi.stubGlobal("fetch", fetcher);
    // CashuSpender throws on every failed spend; a resolved result with
    // errorDetails is not a typed funding failure and must not smuggle the
    // Lightning fallback or a lightningFailed flag onto a plain Error.
    vi.spyOn(client.getCashuSpender(), "spend").mockResolvedValue({
      token: null,
      status: "failed",
      balance: 0,
      error: "Accepted mint is rate-limiting requests",
      errorDetails: {
        required: 140,
        available: 0,
        maxMintBalance: 0,
        maxMintUrl: "",
        fundingUnavailable: "rate-limited-mint",
      },
    } as any);

    const failure = await (client as any)._spendToken(spendParams(100)).then(
      () => {
        throw new Error("expected _spendToken to reject");
      },
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).name).not.toBe("InsufficientBalanceError");
    expect((failure as { lightningFailed?: unknown }).lightningFailed).toBeUndefined();
    expect((failure as Error).message).toContain(
      "Failed to create Cashu token for API key creation",
    );
    expect(sendBolt11).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("sizes a new Lightning key to the 3x cap from available wallet balance", async () => {
    const { client, wallet, sendBolt11 } = createClient();
    wallet.getBalances = async () => ({ [MINT_URL]: 4_000 });
    wallet.getMintUnits = () => ({ [MINT_URL]: "sat" });
    const { fetcher, calls } = routeFetch({
      invoiceAmount: () => invoice("inv-sized", 300),
      status: () => paidStatus("sk-sized", 300),
      balance: () => ({ balance: 300_000, reserved: 0 }),
    });
    vi.stubGlobal("fetch", fetcher);
    vi.spyOn(client.getCashuSpender(), "spend").mockRejectedValue(
      Object.assign(
        new InsufficientBalanceError(300, 4_000, 4_000, MINT_URL),
        { fundingUnavailable: "rate-limited-mint" as const },
      ),
    );

    const result = await (client as any)._spendToken(spendParams(100));

    expect(result.token).toBe("sk-sized");
    expect(sendBolt11).toHaveBeenCalledWith(bolt11Fixture("inv-sized", 300), {
      mintUrl: MINT_URL,
      maxFee: 9,
      expectedAmountSats: 300,
    });
    const invoiceCall = calls.find((call) => call.url.endsWith("/v2/lightning/invoice"));
    expect(invoiceCall?.body).toEqual({ amount_sats: 300, purpose: "create" });
  });

  it("falls back to Lightning when a rate-limited mint holds 130 sats for a 100-sat request", async () => {
    const { client, wallet, sendBolt11 } = createClient();
    wallet.getBalances = async () => ({ [MINT_URL]: 130 });
    wallet.getMintUnits = () => ({ [MINT_URL]: "sat" });
    client.getBalanceManager().recordMintRateLimit(BASE_URL, MINT_URL);
    const { fetcher, calls } = routeFetch({
      invoiceAmount: () => invoice("inv-rl", 126),
      status: () => paidStatus("sk-rl", 126),
      balance: () => ({ balance: 126_000, reserved: 0 }),
    });
    vi.stubGlobal("fetch", fetcher);

    const result = await (client as any)._spendToken(spendParams(100));

    expect(result.token).toBe("sk-rl");
    expect(sendBolt11).toHaveBeenCalledWith(bolt11Fixture("inv-rl", 126), {
      mintUrl: MINT_URL,
      maxFee: 4,
      expectedAmountSats: 126,
    });
    const invoiceCall = calls.find((call) => call.url.endsWith("/v2/lightning/invoice"));
    expect(invoiceCall?.body).toEqual({ amount_sats: 126, purpose: "create" });
  });

  it("falls back to Lightning when the only funded mint is incompatible with the provider", async () => {
    const otherMint = "https://mint-other.example/";
    const { client, wallet, sendBolt11 } = createClient();
    wallet.getBalances = async () => ({ [otherMint]: 130 });
    wallet.getMintUnits = () => ({ [otherMint]: "sat" });
    const { fetcher, calls } = routeFetch({
      invoiceAmount: () => invoice("inv-incompat", 126),
      status: () => paidStatus("sk-incompat", 126),
      balance: () => ({ balance: 126_000, reserved: 0 }),
    });
    vi.stubGlobal("fetch", fetcher);

    const result = await (client as any)._spendToken(spendParams(100));

    expect(result.token).toBe("sk-incompat");
    expect(sendBolt11).toHaveBeenCalledWith(bolt11Fixture("inv-incompat", 126), {
      mintUrl: otherMint,
      maxFee: 4,
      expectedAmountSats: 126,
    });
    const invoiceCall = calls.find((call) => call.url.endsWith("/v2/lightning/invoice"));
    expect(invoiceCall?.body).toEqual({ amount_sats: 126, purpose: "create" });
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

const RATE_LIMITED_BODY = JSON.stringify({
  detail: {
    error: {
      message: "Cashu mint is rate-limiting requests; retry later",
      type: "mint_rate_limited",
      code: "cashu_mint_rate_limited",
    },
  },
  error: {
    message: "Cashu mint is rate-limiting requests; retry later",
    type: "mint_rate_limited",
    code: "cashu_mint_rate_limited",
  },
  request_id: "54ca081a-7657-41d6-a096-61ae9c94c80b",
});

const RATE_LIMITED_TOPUP_BODY = JSON.stringify({
  error: {
    message: "Cashu mint is rate-limiting requests; retry later",
    type: "mint_rate_limited",
    code: "cashu_mint_rate_limited",
  },
  request_id: "54ca081a-7657-41d6-a096-61ae9c94c80b",
});

const pendingInvoiceEntry = (
  overrides: Partial<LightningInvoiceEntry> & Pick<LightningInvoiceEntry, "purpose">,
): LightningInvoiceEntry => ({
  baseUrl: BASE_URL,
  invoiceId: `inv-${overrides.purpose}-pending`,
  bolt11: `lnbc-${overrides.purpose}-pending`,
  amountSats: overrides.purpose === "create" ? 140 : 100,
  paymentHash: `hash-${overrides.purpose}`,
  expiresAt: FUTURE,
  createdAt: Date.now() - 1_000,
  paymentPendingAt: Date.now() - 500,
  ...overrides,
});

describe("LightningFunding review fixes: transport and serialization", () => {
  it("routes top-up Lightning HTTP through the injected providerFetch and mode", async () => {
    const { storage } = createStorage();
    storage.setApiKey(BASE_URL, API_KEY);
    const { wallet, sendBolt11 } = createWallet();
    const { fetcher, calls } = routeFetch({
      invoiceAmount: () => invoice("inv-fetcher", 100),
      status: () => paidStatus(null, 100),
      balance: () => ({ balance: 150_000, reserved: 0 }),
    });
    const providerResolver = vi.fn((_baseUrl: string, _mode: string) => fetcher as any);
    const manager = new BalanceManager(
      wallet,
      storage,
      createDiscovery(),
      undefined,
      undefined,
      providerResolver as any,
      () => "required",
    );
    manager.recordMintRateLimit(BASE_URL, MINT_URL);
    const ambient = vi.fn(async () => {
      throw new Error("ambient fetch must not be used");
    });
    vi.stubGlobal("fetch", ambient);

    const result = await manager.topUp({
      mintUrl: MINT_URL,
      baseUrl: BASE_URL,
      amount: 100,
      token: API_KEY,
      mode: "required",
    });

    expect(result).toMatchObject({ success: true, toppedUpAmount: 100 });
    expect(providerResolver).toHaveBeenCalledWith(BASE_URL, "required");
    expect(calls.some((call) => call.url.endsWith("/v2/lightning/invoice"))).toBe(true);
    expect(ambient).not.toHaveBeenCalled();
    expect(sendBolt11).toHaveBeenCalledOnce();
  });

  it("routes create Lightning HTTP through the client's providerFetch policy", async () => {
    const { storage } = createStorage();
    const { wallet, sendBolt11 } = createWallet();
    const { fetcher, calls } = routeFetch({
      invoiceAmount: () => invoice("inv-policy", 140),
      status: () => paidStatus("sk-policy", 140),
      balance: () => ({ balance: 140_000, reserved: 0 }),
    });
    class PolicyClient extends RoutstrClient {
      providerFetchCalls: Array<[string, string]> = [];
      protected override providerFetch(baseUrl: string, mode: any) {
        this.providerFetchCalls.push([baseUrl, mode]);
        return fetcher as any;
      }
    }
    const client = new PolicyClient(wallet, storage, createDiscovery(), "ERROR", "apikeys");
    const ambient = vi.fn(async () => {
      throw new Error("ambient fetch must not be used");
    });
    vi.stubGlobal("fetch", ambient);
    vi.spyOn(client.getCashuSpender(), "spend").mockRejectedValue(
      new ProviderMintBalanceError(140, 500, BASE_URL, [MINT_URL], 500, MINT_URL),
    );

    const result = await (client as any)._spendToken({
      mode: "required",
      mintUrl: MINT_URL,
      amount: 100,
      baseUrl: BASE_URL,
    });

    expect(result.token).toBe("sk-policy");
    expect(client.providerFetchCalls).toContainEqual([BASE_URL, "required"]);
    expect(calls.some((call) => call.url.endsWith("/v2/lightning/invoice"))).toBe(true);
    expect(ambient).not.toHaveBeenCalled();
    expect(sendBolt11).toHaveBeenCalledOnce();
  });

  it("serializes sendBolt11 behind other wallet sends through runWalletSend", async () => {
    const { storage } = createStorage();
    storage.setApiKey(BASE_URL, API_KEY);
    const { wallet, sendBolt11 } = createWallet();
    const { fetcher } = routeFetch({
      invoiceAmount: () => invoice("inv-queue", 100),
      status: () => paidStatus(null, 100),
      balance: () => ({ balance: 150_000, reserved: 0 }),
    });
    vi.stubGlobal("fetch", fetcher);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holding = runWalletSend(wallet, () => gate);
    const funding = new LightningFunding(wallet, storage);
    const pending = funding.fund({ baseUrl: BASE_URL, purpose: "topup", amountSats: 100 });

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sendBolt11).not.toHaveBeenCalled();

    release();
    await holding;
    const result = await pending;
    expect(result.state).toBe("funded");
    expect(sendBolt11).toHaveBeenCalledOnce();
  });
});

describe("LightningFunding review fixes: pending invoices and reconciliation", () => {
  it("keeps a pending create on the same provider and preserves its funding reason", async () => {
    const { storage } = createStorage();
    const { wallet, sendBolt11 } = createWallet({ melt: async () => pendingMelt });
    const { fetcher, calls } = routeFetch({
      invoiceAmount: () => invoice("inv-create-pending", 140),
    });
    vi.stubGlobal("fetch", fetcher);
    const client = new RoutstrClient(wallet, storage, createDiscovery(), "ERROR", "apikeys");
    vi.spyOn(client.getCashuSpender(), "spend").mockRejectedValue(
      new ProviderMintBalanceError(140, 500, BASE_URL, [MINT_URL], 500, MINT_URL),
    );

    await expect(
      (client as any)._spendToken({
        mode: "off",
        mintUrl: MINT_URL,
        amount: 100,
        baseUrl: BASE_URL,
      }),
    ).rejects.toMatchObject({
      name: "InsufficientBalanceError",
      fundingUnavailable: "no-compatible-mint",
      lightningPending: true,
    });

    expect(sendBolt11).toHaveBeenCalledOnce();
    expect(calls.some((call) => call.url.endsWith("/v2/lightning/invoice"))).toBe(true);
    expect(storage.getApiKey(BASE_URL)).toBeNull();
  });

  it("does not fail over on a throttled create even when another provider is available", async () => {
    const storage = createStorage().storage;
    storage.setApiKey(BASE_URL, API_KEY);
    const providerManager = {
      markFailed: vi.fn(),
      getFailedProviders: () => new Set<string>(),
      findNextBestProvider: vi.fn(() => NEXT_URL),
      getModelForProvider: vi.fn(async () => model),
      getRequiredSatsForModel: vi.fn(() => 100),
    } as any;
    providerManager.recordSuccess = vi.fn();
    const { wallet } = createWallet();
    const client = new RoutstrClient(wallet, storage, createDiscovery(), "ERROR", "apikeys", {
      providerManager,
    });
    const pending = Object.assign(
      new InsufficientBalanceError(100, 20, 500, MINT_URL, "A Lightning invoice is open"),
      { fundingUnavailable: "rate-limited-mint" as const, lightningPending: true as const },
    );
    vi.spyOn(client as any, "_spendToken").mockRejectedValue(pending);
    const makeRequest = vi.spyOn(client as any, "_makeRequest").mockResolvedValue(
      new Response("ok", { status: 200 }),
    );

    await expect(
      (client as any)._handleErrorResponse(
        {
          ...modelParamsForFailover(),
          token: "cashu_bootstrap_token_123",
          pinnedProvider: false,
        },
        "cashu_bootstrap_token_123",
        503,
        "req-503",
        RATE_LIMITED_BODY,
        0,
      ),
    ).rejects.toMatchObject({
      name: "InsufficientBalanceError",
      fundingUnavailable: "rate-limited-mint",
      lightningPending: true,
    });

    expect(providerManager.findNextBestProvider).not.toHaveBeenCalled();
    expect(providerManager.markFailed).not.toHaveBeenCalled();
    expect(makeRequest).not.toHaveBeenCalled();
  });

  it("does not fail over a pending create in the bootstrap retry path", async () => {
    const storage = createStorage().storage;
    const providerManager = {
      markFailed: vi.fn(),
      getFailedProviders: () => new Set<string>(),
      findNextBestProvider: vi.fn(() => NEXT_URL),
      getModelForProvider: vi.fn(async () => model),
      getRequiredSatsForModel: vi.fn(() => 100),
    } as any;
    providerManager.recordSuccess = vi.fn();
    const { wallet } = createWallet();
    const client = new RoutstrClient(wallet, storage, createDiscovery(), "ERROR", "apikeys", {
      providerManager,
    });
    const pending = Object.assign(
      new InsufficientBalanceError(140, 0, 0, "", "A Lightning invoice is open"),
      { fundingUnavailable: "no-compatible-mint" as const, lightningPending: true as const },
    );
    vi.spyOn(client as any, "_spendToken").mockRejectedValue(pending);
    const makeRequest = vi.spyOn(client as any, "_makeRequest").mockResolvedValue(
      new Response("ok", { status: 200 }),
    );

    await expect(
      (client as any)._handleErrorResponse(
        modelParamsForFailover(),
        "cashu_bootstrap_token_123",
        503,
        "req-503",
        RATE_LIMITED_BODY,
        0,
      ),
    ).rejects.toMatchObject({
      name: "InsufficientBalanceError",
      lightningPending: true,
      fundingUnavailable: "no-compatible-mint",
    });

    expect(providerManager.findNextBestProvider).not.toHaveBeenCalled();
    expect(providerManager.markFailed).not.toHaveBeenCalled();
    expect(makeRequest).not.toHaveBeenCalled();
  });

  it("recognizes an already-stored key as successful Lightning create", async () => {
    const { storage } = createStorage();
    storage.setApiKey(BASE_URL, "sk-already");
    const { wallet } = createWallet();
    const client = new RoutstrClient(wallet, storage, createDiscovery(), "ERROR", "apikeys");
    const fetcher = vi.fn(async () => {
      throw new Error("no provider call expected");
    });
    vi.stubGlobal("fetch", fetcher);

    const outcome = await (client as any)._tryLightningCreate(
      BASE_URL,
      140,
      "off",
      undefined,
      undefined,
    );
    expect(outcome).toEqual({ state: "funded" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("settles an open pending top-up invoice before starting new Cashu funding", async () => {
    const { storage } = createStorage();
    storage.setApiKey(BASE_URL, API_KEY);
    storage.addLightningInvoice!(BASE_URL, pendingInvoiceEntry({ purpose: "topup" }));
    const { wallet, sendBolt11 } = createWallet();
    const sendToken = vi.fn(async () => "cashu-new");
    wallet.sendToken = sendToken;
    const { fetcher, calls } = routeFetch({
      status: () => paidStatus(null, 100),
      balance: () => ({ balance: 150_000, reserved: 0 }),
    });
    vi.stubGlobal("fetch", fetcher);
    const manager = new BalanceManager(wallet, storage, createDiscovery());

    const result = await manager.topUp({
      mintUrl: MINT_URL,
      baseUrl: BASE_URL,
      amount: 100,
      token: API_KEY,
    });

    expect(result).toMatchObject({ success: true, toppedUpAmount: 100 });
    expect(sendToken).not.toHaveBeenCalled();
    expect(sendBolt11).not.toHaveBeenCalled();
    expect(calls.some((call) => call.url.endsWith("/status"))).toBe(true);
    expect(storage.getApiKey(BASE_URL)?.balance).toBe(150);
  });

  it("blocks Cashu top-up while an open pending top-up invoice still cannot settle", async () => {
    const { storage } = createStorage();
    storage.setApiKey(BASE_URL, API_KEY);
    storage.addLightningInvoice!(BASE_URL, pendingInvoiceEntry({ purpose: "topup" }));
    const { wallet, sendBolt11 } = createWallet();
    const sendToken = vi.fn(async () => "cashu-new");
    wallet.sendToken = sendToken;
    const { fetcher } = routeFetch({ status: () => pendingStatus(100) });
    vi.stubGlobal("fetch", fetcher);
    const manager = new BalanceManager(wallet, storage, createDiscovery());

    const result = await manager.topUp({
      mintUrl: MINT_URL,
      baseUrl: BASE_URL,
      amount: 100,
      token: API_KEY,
    });

    expect(result).toMatchObject({ success: false, lightningPending: true });
    expect(sendToken).not.toHaveBeenCalled();
    expect(sendBolt11).not.toHaveBeenCalled();
  });

  it("settles an open pending create invoice before creating a new Cashu key", async () => {
    const { storage } = createStorage();
    storage.addLightningInvoice!(BASE_URL, pendingInvoiceEntry({ purpose: "create" }));
    const { wallet, sendBolt11 } = createWallet();
    const { fetcher, calls } = routeFetch({
      status: () => paidStatus("sk-recovered", 140),
      balance: () => ({ balance: 140_000, reserved: 0 }),
    });
    vi.stubGlobal("fetch", fetcher);
    const client = new RoutstrClient(wallet, storage, createDiscovery(), "ERROR", "apikeys");
    const spend = vi.spyOn(client.getCashuSpender(), "spend");

    const result = await (client as any)._spendToken({
      mode: "off",
      mintUrl: MINT_URL,
      amount: 100,
      baseUrl: BASE_URL,
    });

    expect(result.token).toBe("sk-recovered");
    expect(spend).not.toHaveBeenCalled();
    expect(sendBolt11).not.toHaveBeenCalled();
    expect(calls.some((call) => call.url.endsWith("/status"))).toBe(true);
  });

  it("blocks Cashu create while an open pending create invoice is still pending", async () => {
    const { storage } = createStorage();
    storage.addLightningInvoice!(BASE_URL, pendingInvoiceEntry({ purpose: "create" }));
    const { wallet } = createWallet();
    const { fetcher } = routeFetch({ status: () => pendingStatus(140) });
    vi.stubGlobal("fetch", fetcher);
    const client = new RoutstrClient(wallet, storage, createDiscovery(), "ERROR", "apikeys");
    const spend = vi.spyOn(client.getCashuSpender(), "spend");

    await expect(
      (client as any)._spendToken({
        mode: "off",
        mintUrl: MINT_URL,
        amount: 100,
        baseUrl: BASE_URL,
      }),
    ).rejects.toMatchObject({ name: "InsufficientBalanceError", lightningPending: true });
    expect(spend).not.toHaveBeenCalled();
  });

  it("settles a persisted pending top-up invoice even without sendBolt11", async () => {
    const { storage } = createStorage();
    storage.setApiKey(BASE_URL, API_KEY);
    storage.addLightningInvoice!(BASE_URL, pendingInvoiceEntry({ purpose: "topup" }));
    const { wallet } = createWallet({ withBolt11: false });
    const sendToken = vi.fn(async () => "cashu-new");
    wallet.sendToken = sendToken;
    const { fetcher } = routeFetch({
      status: () => paidStatus(null, 100),
      balance: () => ({ balance: 150_000, reserved: 0 }),
    });
    vi.stubGlobal("fetch", fetcher);
    const manager = new BalanceManager(wallet, storage, createDiscovery());

    const result = await manager.topUp({
      mintUrl: MINT_URL,
      baseUrl: BASE_URL,
      amount: 100,
      token: API_KEY,
    });

    expect(result).toMatchObject({ success: true, toppedUpAmount: 100 });
    expect(sendToken).not.toHaveBeenCalled();
    expect(storage.getApiKey(BASE_URL)?.balance).toBe(150);
  });

  it("settles a persisted pending create invoice even without sendBolt11", async () => {
    const { storage } = createStorage();
    storage.addLightningInvoice!(BASE_URL, pendingInvoiceEntry({ purpose: "create" }));
    const { wallet } = createWallet({ withBolt11: false });
    const { fetcher } = routeFetch({
      status: () => paidStatus("sk-recovered", 140),
      balance: () => ({ balance: 140_000, reserved: 0 }),
    });
    vi.stubGlobal("fetch", fetcher);
    const client = new RoutstrClient(wallet, storage, createDiscovery(), "ERROR", "apikeys");
    const spend = vi.spyOn(client.getCashuSpender(), "spend");

    const result = await (client as any)._spendToken({
      mode: "off",
      mintUrl: MINT_URL,
      amount: 100,
      baseUrl: BASE_URL,
    });

    expect(result.token).toBe("sk-recovered");
    expect(spend).not.toHaveBeenCalled();
  });

  it("clears a terminal unpaid pending create invoice without sendBolt11 and resumes Cashu", async () => {
    const { storage } = createStorage();
    storage.addLightningInvoice!(BASE_URL, pendingInvoiceEntry({ purpose: "create" }));
    const { wallet } = createWallet({ withBolt11: false });
    const { fetcher } = routeFetch({
      status: () => ({
        status: "expired",
        api_key: null,
        amount_sats: 140,
        created_at: 1,
        expires_at: FUTURE,
      }),
    });
    vi.stubGlobal("fetch", fetcher);
    const client = new RoutstrClient(wallet, storage, createDiscovery(), "ERROR", "apikeys");
    const spend = vi
      .spyOn(client.getCashuSpender(), "spend")
      .mockRejectedValueOnce(new Error("cashu attempted"));

    await expect(
      (client as any)._spendToken({
        mode: "off",
        mintUrl: MINT_URL,
        amount: 100,
        baseUrl: BASE_URL,
      }),
    ).rejects.toThrow("cashu attempted");
    expect(spend).toHaveBeenCalledOnce();
    expect(storage.getLightningInvoicesForBaseUrl!(BASE_URL)).toEqual([]);
  });

  it("propagates a ProviderPrewriteError from Lightning invoice creation on top-up", async () => {
    const { storage } = createStorage();
    storage.setApiKey(BASE_URL, API_KEY);
    const { wallet } = createWallet();
    const prewrite = new ProviderPrewriteError("attestation refused before write");
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/v2/lightning/invoice")) throw prewrite;
      throw new Error(`Unexpected fetch ${String(input)}`);
    });
    const manager = new BalanceManager(
      wallet,
      storage,
      createDiscovery(),
      undefined,
      undefined,
      () => fetcher as any,
    );
    manager.recordMintRateLimit(BASE_URL, MINT_URL);

    await expect(
      manager.topUp({ mintUrl: MINT_URL, baseUrl: BASE_URL, amount: 100, token: API_KEY }),
    ).rejects.toBe(prewrite);
  });

  it("keeps a pending invoice blocked as pending when its status lookup fails pre-write", async () => {
    const { storage } = createStorage();
    storage.setApiKey(BASE_URL, API_KEY);
    storage.addLightningInvoice!(BASE_URL, pendingInvoiceEntry({ purpose: "topup" }));
    const { wallet } = createWallet();
    const sendToken = vi.fn(async () => "cashu-new");
    wallet.sendToken = sendToken;
    const prewrite = new ProviderPrewriteError("attestation refused before write");
    const fetcher = vi.fn(async () => {
      throw prewrite;
    });
    const manager = new BalanceManager(
      wallet,
      storage,
      createDiscovery(),
      undefined,
      undefined,
      () => fetcher as any,
    );

    const result = await manager.topUp({
      mintUrl: MINT_URL,
      baseUrl: BASE_URL,
      amount: 100,
      token: API_KEY,
    });

    expect(result).toMatchObject({ success: false, lightningPending: true });
    expect(sendToken).not.toHaveBeenCalled();
  });

  it("propagates a ProviderPrewriteError from Lightning create invoice creation", async () => {
    const { storage } = createStorage();
    const { wallet } = createWallet();
    const prewrite = new ProviderPrewriteError("attestation refused before write");
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/v2/lightning/invoice")) throw prewrite;
      throw new Error(`Unexpected fetch ${String(input)}`);
    });
    class PrewriteClient extends RoutstrClient {
      protected override providerFetch() {
        return fetcher as any;
      }
    }
    const client = new PrewriteClient(wallet, storage, createDiscovery(), "ERROR", "apikeys");
    vi.spyOn(client.getCashuSpender(), "spend").mockRejectedValue(
      new ProviderMintBalanceError(140, 500, BASE_URL, [MINT_URL], 500, MINT_URL),
    );

    await expect(
      (client as any)._spendToken({
        mode: "off",
        mintUrl: MINT_URL,
        amount: 100,
        baseUrl: BASE_URL,
      }),
    ).rejects.toBe(prewrite);
  });

  it("skips Lightning top-up when options.token differs from the stored key", async () => {
    const { storage } = createStorage();
    storage.setApiKey(BASE_URL, API_KEY);
    const { wallet, sendBolt11 } = createWallet();
    const { fetcher } = routeFetch({});
    vi.stubGlobal("fetch", fetcher);
    const manager = new BalanceManager(wallet, storage, createDiscovery());
    manager.recordMintRateLimit(BASE_URL, MINT_URL);

    const result = await manager.topUp({
      mintUrl: MINT_URL,
      baseUrl: BASE_URL,
      amount: 100,
      token: "sk-different",
    });

    expect(result).toMatchObject({ success: false, fundingUnavailable: "rate-limited-mint" });
    expect(sendBolt11).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("falls back to Lightning after a live MINT_RATE_LIMITED retry in the same top-up", async () => {
    const { storage } = createStorage();
    storage.setApiKey(BASE_URL, API_KEY);
    const sendToken = vi.fn(async () => "token:cashu");
    const { wallet, sendBolt11 } = createWallet();
    wallet.sendToken = sendToken;
    wallet.receiveToken = async () => ({ success: true, amount: 100, unit: "sat" });
    const providerFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/wallet/topup")) {
        return new Response(RATE_LIMITED_TOPUP_BODY, {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/v2/lightning/invoice")) {
        return new Response(JSON.stringify(invoice("inv-live", 100)));
      }
      if (url.endsWith("/status")) {
        return new Response(JSON.stringify(paidStatus(null, 100)));
      }
      if (url.endsWith("/v1/wallet/info")) {
        return new Response(JSON.stringify({ balance: 150_000, reserved: 0 }));
      }
      throw new Error(`Unexpected fetch ${url}`);
    });
    const manager = new BalanceManager(
      wallet,
      storage,
      createDiscovery(),
      undefined,
      undefined,
      () => providerFetch as any,
    );

    const result = await manager.topUp({
      mintUrl: MINT_URL,
      baseUrl: BASE_URL,
      amount: 100,
      token: API_KEY,
    });

    expect(result).toMatchObject({ success: true, toppedUpAmount: 100 });
    expect(sendToken).toHaveBeenCalledOnce();
    expect(sendBolt11).toHaveBeenCalledOnce();
    const urls = providerFetch.mock.calls.map(([input]) => String(input));
    expect(urls.some((url) => url.endsWith("/v1/wallet/topup"))).toBe(true);
    expect(urls.some((url) => url.endsWith("/v2/lightning/invoice"))).toBe(true);
  });
});

function modelParamsForFailover() {
  return {
    path: "/v1/responses",
    method: "POST",
    body: { model: "gpt-6.1-sol", messages: [] },
    selectedModel: {
      id: "gpt-6.1-sol",
      name: "GPT Test",
      sats_pricing: { prompt: 1, completion: 1, max_cost: 100 },
    },
    baseUrl: BASE_URL,
    mintUrl: MINT_URL,
    token: "cashu_bootstrap_token_123",
    requiredSats: 100,
    headers: {},
    baseHeaders: {},
    tinfoilEnabled: false,
  };
}

describe("LightningFunding review fixes: preflight failover", () => {
  it("propagates a pending Lightning create without querying another provider", async () => {
    const modelObj = {
      id: "gpt-6.1-sol",
      name: "GPT Test",
      sats_pricing: { prompt: 1, completion: 1, max_cost: 100 },
    };
    const { storage } = createStorage();
    storage.setApiKey(BASE_URL, API_KEY);
    const discovery = {
      ...createDiscovery(),
      getCachedModels: () => ({ [BASE_URL]: [modelObj] }),
      getBaseUrlsList: () => [BASE_URL],
    } as DiscoveryAdapter;
    const providerManager = {
      markFailed: vi.fn(),
      getFailedProviders: () => new Set<string>(),
      findNextBestProvider: vi.fn(() => NEXT_URL),
      getModelForProvider: vi.fn(async () => modelObj),
      getRequiredSatsForModel: vi.fn(() => 100),
      recordSuccess: vi.fn(),
    } as any;
    const client = new RoutstrClient(
      createWallet().wallet,
      storage,
      discovery,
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
    vi.spyOn(client as any, "_checkBalance").mockResolvedValue(undefined);
    vi.spyOn(client as any, "_topUpIfNeeded").mockResolvedValue(undefined);
    const pending = Object.assign(
      new InsufficientBalanceError(100, 20, 500, MINT_URL, "A Lightning invoice is open"),
      { fundingUnavailable: "no-compatible-mint" as const, lightningPending: true as const },
    );
    vi.spyOn(client as any, "_spendToken").mockRejectedValue(pending);

    await expect(
      client.routeRequest({
        path: "/v1/chat/completions",
        method: "POST",
        body: { model: modelObj.id, messages: [] },
        modelId: modelObj.id,
        selectedModel: modelObj,
        baseUrl: BASE_URL,
        mintUrl: MINT_URL,
        token: API_KEY,
        requiredSats: 100,
        headers: {},
        baseHeaders: {},
        tinfoilEnabled: false,
      } as any),
    ).rejects.toMatchObject({
      name: "InsufficientBalanceError",
      lightningPending: true,
      fundingUnavailable: "no-compatible-mint",
    });
    expect(providerManager.findNextBestProvider).not.toHaveBeenCalled();
  });

  it("fails over when a throttled create's Lightning fallback failed without an invoice", async () => {
    const modelObj = {
      id: "gpt-6.1-sol",
      name: "GPT Test",
      sats_pricing: { prompt: 1, completion: 1, max_cost: 100 },
    };
    const { storage } = createStorage();
    storage.setApiKey(BASE_URL, API_KEY);
    const discovery = {
      ...createDiscovery(),
      getCachedModels: () => ({ [BASE_URL]: [modelObj] }),
      getBaseUrlsList: () => [BASE_URL],
    } as DiscoveryAdapter;
    const providerManager = {
      markFailed: vi.fn(),
      getFailedProviders: () => new Set<string>(),
      findNextBestProvider: vi.fn(() => NEXT_URL),
      getModelForProvider: vi.fn(async () => modelObj),
      getRequiredSatsForModel: vi.fn(() => 100),
      recordSuccess: vi.fn(),
    } as any;
    const client = new RoutstrClient(
      createWallet().wallet,
      storage,
      discovery,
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
    vi.spyOn(client as any, "_checkBalance").mockResolvedValue(undefined);
    vi.spyOn(client as any, "_topUpIfNeeded").mockResolvedValue(undefined);
    const throttled = Object.assign(
      new InsufficientBalanceError(100, 20, 500, MINT_URL, "A throttled mint could not be funded"),
      { fundingUnavailable: "rate-limited-mint" as const, lightningFailed: true as const },
    );
    vi.spyOn(client as any, "_spendToken")
      .mockRejectedValueOnce(throttled)
      .mockResolvedValueOnce({
        token: "next-key",
        tokenBalance: 100,
        tokenReserved: 0,
        tokenBalanceUnit: "sat",
        tokenBalanceUnknown: false,
        selectedMintUrl: MINT_URL,
      });
    const makeRequest = vi.spyOn(client as any, "_makeRequest").mockResolvedValue(
      new Response("ok", { status: 200 }),
    );

    const response = await client.routeRequest({
      path: "/v1/chat/completions",
      method: "POST",
      body: { model: modelObj.id, messages: [] },
      modelId: modelObj.id,
      selectedModel: modelObj,
      baseUrl: BASE_URL,
      mintUrl: MINT_URL,
      token: API_KEY,
      requiredSats: 100,
      headers: {},
      baseHeaders: {},
      tinfoilEnabled: false,
    } as any);

    expect(response.status).toBe(200);
    expect(providerManager.findNextBestProvider).toHaveBeenCalled();
    expect(makeRequest).toHaveBeenCalled();
  });
});

describe("request-scoped mint exclusions across funding transitions", () => {
  const MINT_B = "https://mint-b.example/";

  function setup(options: { mints?: string[] } = {}) {
    const mints = options.mints ?? [MINT_URL, MINT_B];
    const { storage } = createStorage();
    const { wallet, sendBolt11 } = createWallet();
    const funds: Record<string, number> = {};
    for (const mint of mints) funds[mint] = 500;
    const sends: string[] = [];
    const pending = new Map<string, { mint: string; amount: number }>();
    wallet.getBalances = async () => ({ ...funds });
    wallet.getMintUnits = () => Object.fromEntries(mints.map((mint) => [mint, "sat" as const]));
    wallet.sendToken = async (mint, amount) => {
      sends.push(mint);
      funds[mint] -= amount;
      const token = `cashu_${mint === MINT_URL ? "a" : "b"}_${sends.length}`;
      pending.set(token, { mint, amount });
      return token;
    };
    wallet.receiveToken = async (token) => {
      const entry = pending.get(token);
      if (entry) {
        pending.delete(token);
        funds[entry.mint] += entry.amount;
      }
      return { success: true, amount: entry?.amount ?? 0, unit: "sat" };
    };
    const discovery = {
      ...createDiscovery(),
      getCachedMints: () => ({ [BASE_URL]: mints }),
    };
    const model = {
      id: "gpt-test",
      name: "GPT Test",
      sats_pricing: { prompt: 1, completion: 1, max_cost: 100 },
    };
    const providerManager = {
      markFailed: vi.fn(),
      getFailedProviders: () => new Set<string>(),
      findNextBestProvider: vi.fn(() => null),
      getModelForProvider: vi.fn(async () => model),
      getRequiredSatsForModel: vi.fn(() => 100),
      recordSuccess: vi.fn(),
    } as any;
    const client = new RoutstrClient(wallet, storage, discovery, "ERROR", "apikeys", { providerManager });
    return { client, storage, wallet, sendBolt11, sends };
  }

  const routeParams = {
    baseUrl: BASE_URL,
    mintUrl: MINT_URL,
    modelId: "gpt-test",
    path: "/v1/chat/completions",
    method: "POST",
    body: { model: "gpt-test", messages: [] },
    pinnedProvider: true,
  };

  const mintUnreachable = () =>
    Response.json({
      error: { type: "mint_unreachable", code: "cashu_mint_unreachable", message: "unreachable" },
    }, { status: 503, headers: { "Retry-After": "0" } });

  it("keeps a temporarily failed mint out of Cashu after another mint fails inference", async () => {
    const { client, sends, sendBolt11 } = setup();
    let infoCalls = 0;
    let inferenceCalls = 0;
    let invoices = 0;
    let invoiceAmount = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/wallet/info")) {
        infoCalls++;
        return infoCalls === 1
          ? mintUnreachable()
          : Response.json({ balance: 197_000, reserved: 0 });
      }
      if (url.endsWith("/v1/chat/completions")) {
        inferenceCalls++;
        return inferenceCalls === 1 ? mintUnreachable() : Response.json({ id: "ok" });
      }
      if (url.endsWith("/v2/lightning/invoice")) {
        invoices++;
        invoiceAmount = Number((JSON.parse(String(init?.body)) as { amount_sats: number }).amount_sats);
        return Response.json(invoice(`inv-${invoices}`, invoiceAmount));
      }
      if (url.endsWith("/status")) return Response.json(paidStatus("sk-funded", invoiceAmount));
      throw new Error(`Unexpected fetch ${url}`);
    });

    const response = await client.routeRequest(routeParams);
    await response.finalize?.();

    expect(response.status).toBe(200);
    // Mint A was rejected by its probe and mint B by inference. Mint A must
    // not receive another Cashu deposit during this request's retry.
    expect(sends).toEqual([MINT_URL, MINT_B]);
    expect(invoices).toBeGreaterThanOrEqual(1);
    expect(sendBolt11).toHaveBeenCalled();
  });

  it("does not deposit Cashu from a temporarily failed mint after Lightning funding and a 402", async () => {
    const { client, sends, sendBolt11 } = setup({ mints: [MINT_URL] });
    let infoCalls = 0;
    let inferenceCalls = 0;
    let topups = 0;
    let invoices = 0;
    let invoiceAmount = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/wallet/info")) {
        infoCalls++;
        return infoCalls === 1
          ? new Response("bad gateway", { status: 502 })
          : Response.json({ api_key: "sk-funded", balance: 140_000, reserved: 0 });
      }
      if (url.endsWith("/v1/chat/completions")) {
        inferenceCalls++;
        if (inferenceCalls === 1) return mintUnreachable();
        if (inferenceCalls === 2) {
          return Response.json({
            error: {
              type: "insufficient_quota",
              code: "insufficient_balance",
              details: {
                unit: "msat",
                required_msats: 150_000,
                available_msats: 140_000,
                shortfall_msats: 10_000,
              },
            },
          }, { status: 402 });
        }
        return Response.json({ id: "ok" });
      }
      if (url.endsWith("/v2/lightning/invoice")) {
        invoices++;
        invoiceAmount = Number((JSON.parse(String(init?.body)) as { amount_sats: number }).amount_sats);
        return Response.json(invoice(`inv-${invoices}`, invoiceAmount));
      }
      if (url.endsWith("/status")) {
        return Response.json(paidStatus(invoices === 1 ? "sk-funded" : null, invoiceAmount));
      }
      if (url.endsWith("/v1/wallet/topup")) {
        topups++;
        return Response.json({});
      }
      throw new Error(`Unexpected fetch ${url}`);
    });

    const response = await client.routeRequest(routeParams);
    await response.finalize?.();

    expect(response.status).toBe(200);
    expect(sends).toEqual([MINT_URL]);
    expect(topups).toBe(0);
    expect(sendBolt11).toHaveBeenCalled();
  });

  it("does not pay a manual Lightning top-up from a hard-excluded mint", async () => {
    const { storage } = createStorage();
    storage.setApiKey(BASE_URL, API_KEY);
    const { wallet, sendBolt11 } = createWallet();
    wallet.getBalances = async () => ({ [MINT_URL]: 500, [MINT_B]: 500 });
    wallet.getMintUnits = () => ({ [MINT_URL]: "sat", [MINT_B]: "sat" });
    let sent = 0;
    wallet.sendToken = async () => `cashu_${++sent}`;
    const discovery = {
      ...createDiscovery(),
      getCachedMints: () => ({ [BASE_URL]: [MINT_URL, MINT_B] }),
    };
    let topups = 0;
    const providerFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/wallet/info")) return Response.json({ balance: 100_000, reserved: 0 });
      if (url.endsWith("/v1/wallet/topup")) {
        topups++;
        return topups === 1
          ? Response.json({
              error: { type: "untrusted_mint", code: "cashu_untrusted_source_mint", message: "untrusted" },
            }, { status: 400 })
          : mintUnreachable();
      }
      if (url.endsWith("/v2/lightning/invoice")) return Response.json(invoice("inv-manual", 100));
      if (url.endsWith("/status")) return Response.json(paidStatus(null, 100));
      throw new Error(`Unexpected fetch ${url}`);
    });
    const manager = new BalanceManager(
      wallet,
      storage,
      discovery,
      undefined,
      undefined,
      () => providerFetch as any,
    );

    const result = await manager.topUp({
      mintUrl: MINT_URL,
      baseUrl: BASE_URL,
      amount: 100,
      token: API_KEY,
    });

    expect(result).toMatchObject({ success: true, toppedUpAmount: 100 });
    expect(sendBolt11).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ mintUrl: MINT_B }));
  });

  it("promotes a stored bootstrap token before an automatic Lightning top-up", async () => {
    const { storage, wallet } = setup({ mints: [MINT_URL] });
    storage.setApiKey(BASE_URL, "cashu_bootstrap");
    storage.updateApiKeyBalance(BASE_URL, 10, 0);
    let paid = false;
    let invoiceAmount = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/wallet/info")) {
        return Response.json({
          api_key: API_KEY,
          balance: paid ? 140_000 : 10_000,
          reserved: 0,
        });
      }
      if (url.endsWith("/v1/wallet/topup")) return mintUnreachable();
      if (url.endsWith("/v2/lightning/invoice")) {
        invoiceAmount = Number((JSON.parse(String(init?.body)) as { amount_sats: number }).amount_sats);
        return Response.json(invoice("inv-bootstrap", invoiceAmount));
      }
      if (url.endsWith("/status")) {
        paid = true;
        return Response.json(paidStatus(null, invoiceAmount));
      }
      throw new Error(`Unexpected fetch ${url}`);
    });
    const manager = new BalanceManager(wallet, storage, createDiscovery());

    const result = await manager.ensureBalance({
      mintUrl: MINT_URL,
      baseUrl: BASE_URL,
      token: "cashu_bootstrap",
      requiredSats: 100,
      targetSats: 140,
      minimumDeposit: 7,
      minimumFraction: 0.21,
      sizingPolicy: PROPORTIONAL_TOPUP_POLICY,
      lightningMaxFeeSats: 5,
    });

    expect(result).toMatchObject({ success: true });
    expect(storage.getApiKey(BASE_URL)?.key).toBe(API_KEY);
    expect(wallet.sendBolt11).toHaveBeenCalledOnce();
  });

  it("does not create a cooldown for an explicit Retry-After: 0 top-up rejection", async () => {
    const { storage } = createStorage();
    storage.setApiKey(BASE_URL, API_KEY);
    const { wallet } = createWallet({ withBolt11: false });
    const manager = new BalanceManager(wallet, storage, createDiscovery());
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/wallet/topup")) return mintUnreachable();
      throw new Error(`Unexpected fetch ${url}`);
    });

    await manager.topUp({
      mintUrl: MINT_URL,
      baseUrl: BASE_URL,
      amount: 100,
      token: API_KEY,
    });

    expect(manager.getRateLimitedMints(BASE_URL)).not.toContain(MINT_URL);
  });
});
