import { afterEach, describe, expect, it, vi } from "vitest";
import { BalanceManager } from "../../wallet/BalanceManager";
import { CashuSpender } from "../../wallet/CashuSpender";
import type { StorageAdapter, WalletAdapter } from "../../wallet/interfaces";

const createWallet = (overrides?: Partial<WalletAdapter>): WalletAdapter => ({
  getBalances: async () => ({}),
  getMintUnits: () => ({}),
  getActiveMintUrl: () => null,
  sendToken: async () => "token",
  receiveToken: async () => ({ success: true, amount: 100, unit: "sat" }),
  ...overrides,
});

const createStorage = (
  overrides?: Partial<StorageAdapter>
): StorageAdapter => ({
  getXcashuTokens: () => ({}),
  getXcashuTokensForBaseUrl: () => [],
  addXcashuToken: () => {},
  removeXcashuToken: () => {},
  clearXcashuTokensForBaseUrl: () => {},
  updateXcashuTokenTryCount: () => {},
  getApiKeyDistribution: () => [],
  removeApiKey: () => {},
  saveProviderInfo: () => {},
  getProviderInfo: () => null,
  getApiKey: () => null,
  setApiKey: () => {},
  updateApiKeyBalance: () => {},
  touchApiKeyLastUsed: () => {},
  getAllApiKeys: () => [],
  getChildKey: () => null,
  setChildKey: () => {},
  updateChildKeyBalance: () => {},
  removeChildKey: () => {},
  getAllChildKeys: () => [],
  getCachedReceiveTokens: () => [],
  setCachedReceiveTokens: () => {},
  ...overrides,
});

const norm = (url: string) => (url.endsWith("/") ? url : `${url}/`);

interface ApiKeyRecord {
  key: string;
  balance: number;
  lastUsed: number | null;
}

/**
 * Stateful storage fixture where mutations (setApiKey, removeApiKey,
 * updateApiKeyBalance) actually persist.  Tests that assert on multi-step
 * state changes — refund then verify key is gone, force-refund removes
 * providers, etc. — should use this instead of createStorage() closures.
 */
const createStatefulStorage = (seeds?: {
  apiKeys?: Record<string, ApiKeyRecord>;
}) => {
  const apiKeys = new Map<string, ApiKeyRecord>();
  if (seeds?.apiKeys) {
    for (const [baseUrl, record] of Object.entries(seeds.apiKeys)) {
      apiKeys.set(norm(baseUrl), { ...record });
    }
  }

  return createStorage({
    getApiKey: (baseUrl) => apiKeys.get(norm(baseUrl)) ?? null,
    setApiKey: (baseUrl, key) => {
      apiKeys.set(norm(baseUrl), { key, balance: 0, lastUsed: Date.now() });
    },
    removeApiKey: (baseUrl) => {
      apiKeys.delete(norm(baseUrl));
    },
    updateApiKeyBalance: (baseUrl, balance) => {
      const e = apiKeys.get(norm(baseUrl));
      if (e) {
        e.balance = balance;
      }
    },
    touchApiKeyLastUsed: (baseUrl) => {
      const e = apiKeys.get(norm(baseUrl));
      if (e) {
        e.lastUsed = Date.now();
      }
    },
    getAllApiKeys: () =>
      [...apiKeys.entries()].map(([baseUrl, e]) => ({
        ...e,
        baseUrl,
      })),
    getApiKeyDistribution: () =>
      [...apiKeys.entries()].map(([baseUrl, e]) => ({
        baseUrl,
        amount: e.balance,
      })),
  });
};

describe("BalanceManager", () => {
  it("returns early when no apiKey to refund", async () => {
    const manager = new BalanceManager(createWallet(), createStorage());

    const result = await manager.refundApiKey({
      mintUrl: "https://mint.example.com",
      baseUrl: "https://provider.example.com",
      apiKey: "",
    });

    expect(result.success).toBe(false);
    expect(result.message).toBe("No API key to refund");
  });

  it("rejects invalid top up amount", async () => {
    const manager = new BalanceManager(createWallet(), createStorage());

    const result = await manager.topUp({
      mintUrl: "https://mint.example.com",
      baseUrl: "https://provider.example.com",
      amount: 0,
    });

    expect(result.success).toBe(false);
    expect(result.message).toBe("Invalid top up amount");
  });

  it("fails top up when no stored token", async () => {
    const manager = new BalanceManager(createWallet(), createStorage());

    const result = await manager.topUp({
      mintUrl: "https://mint.example.com",
      baseUrl: "https://provider.example.com",
      amount: 10,
    });

    expect(result.success).toBe(false);
    expect(result.message).toBe("No API key available for top up");
  });

  it("succeeds when mint balance is sufficient for the model cost", async () => {
    const walletBalance = 1000;
    const modelCost = 500;

    const manager = new BalanceManager(
      createWallet({
        getBalances: async () => ({
          "https://mint.example.com": walletBalance,
        }),
        getMintUnits: () => ({ "https://mint.example.com": "sat" }),
      }),
      createStorage()
    );

    const result = await manager.createProviderToken({
      mintUrl: "https://mint.example.com",
      baseUrl: "https://provider.example.com",
      amount: modelCost,
    });

    expect(result.success).toBe(true);
  });
});

describe("BalanceManager provider wallet collision guard", () => {
  const BASE_URL = "https://provider.example.com";
  const SEED_KEY: ApiKeyRecord = {
    key: "test-key",
    balance: 100,
    lastUsed: null,
  };

  it("blocks topup while refund is in-flight for the same provider", async () => {
    let refundResolve!: () => void;
    const refundPromise = new Promise<void>((resolve) => {
      refundResolve = resolve;
    });

    const wallet = createWallet({
      getBalances: async () => ({ "https://mint.example.com": 1000 }),
      getMintUnits: () => ({ "https://mint.example.com": "sat" }),
      sendToken: async () => "token",
    });
    const storage = createStatefulStorage({
      apiKeys: { [BASE_URL]: SEED_KEY },
    });
    const manager = new BalanceManager(wallet, storage);

    // Patch fetch so refund hangs until we resolve it
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      await refundPromise;
      return new Response(JSON.stringify({ token: "cashu-token" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const refundResultPromise = manager.refundApiKey({
      mintUrl: "https://mint.example.com",
      baseUrl: BASE_URL,
      apiKey: "test-key",
    });

    // Attempt topup while refund is in-flight
    const topUpResult = await manager.topUp({
      mintUrl: "https://mint.example.com",
      baseUrl: BASE_URL,
      amount: 10,
    });

    expect(topUpResult).toMatchObject({ success: false, refundPending: true });
    // A different destination on the same provider is still protected by the
    // operation lock, not misclassified as awaiting this key's payout.
    const otherKey = await manager.topUp({
      mintUrl: "https://mint.example.com", baseUrl: BASE_URL, token: "another-key", amount: 10,
    });
    expect(otherKey).toMatchObject({ success: false, message: expect.stringContaining("refund in progress") });
    expect(otherKey.refundPending).toBeUndefined();

    refundResolve();
    await refundResultPromise;
    globalThis.fetch = originalFetch;
  });

  it("blocks refund while topup is in-flight for the same provider, from another client of the wallet", async () => {
    let topupResolve!: () => void;
    const topupPromise = new Promise<void>((resolve) => {
      topupResolve = resolve;
    });

    const wallet = createWallet({
      getBalances: async () => ({ "https://mint.example.com": 1000 }),
      getMintUnits: () => ({ "https://mint.example.com": "sat" }),
      sendToken: async () => "token",
    });
    const storage = createStatefulStorage({
      apiKeys: { [BASE_URL]: SEED_KEY },
    });
    const manager = new BalanceManager(wallet, storage);

    // Patch fetch so topup hangs
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      await topupPromise;
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const topUpResultPromise = manager.topUp({
      mintUrl: "https://mint.example.com",
      baseUrl: BASE_URL,
      amount: 10,
    });

    // Attempt refund while topup is in-flight
    const refundResult = await new BalanceManager(wallet, storage).refundApiKey({
      mintUrl: "https://mint.example.com",
      baseUrl: BASE_URL,
      apiKey: "test-key",
    });

    expect(refundResult.success).toBe(false);
    expect(refundResult.message).toContain("locked");
    expect(refundResult.message).toContain("topup");

    topupResolve();
    await topUpResultPromise;
    globalThis.fetch = originalFetch;
  });

  it("allows same-type operations to overlap (not blocked)", async () => {
    const wallet = createWallet({
      getBalances: async () => ({ "https://mint.example.com": 1000 }),
      getMintUnits: () => ({ "https://mint.example.com": "sat" }),
      sendToken: async () => "token",
    });
    const storage = createStatefulStorage({
      apiKeys: { [BASE_URL]: SEED_KEY },
    });
    const manager = new BalanceManager(wallet, storage);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ token: "cashu-token" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    const r1 = manager.refundApiKey({
      mintUrl: "https://mint.example.com",
      baseUrl: BASE_URL,
      apiKey: "test-key",
    });

    // second refund should be allowed since same type
    const r2 = await manager.refundApiKey({
      mintUrl: "https://mint.example.com",
      baseUrl: BASE_URL,
      apiKey: "test-key",
    });

    // r2 should not be blocked by guard (same type)
    expect(r2.message ?? "").not.toContain("locked");

    await r1;
    globalThis.fetch = originalFetch;
  });

  it("blocks opposite operation within 10s after completion", async () => {
    const wallet = createWallet({
      getBalances: async () => ({ "https://mint.example.com": 1000 }),
      getMintUnits: () => ({ "https://mint.example.com": "sat" }),
      sendToken: async () => "token",
    });
    const storage = createStatefulStorage({
      apiKeys: { [BASE_URL]: SEED_KEY },
    });
    const manager = new BalanceManager(wallet, storage);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ token: "cashu-token" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    // Run refund
    await manager.refundApiKey({
      mintUrl: "https://mint.example.com",
      baseUrl: BASE_URL,
      apiKey: "test-key",
    });

    // Immediately try topup — should be blocked by cooldown
    const topUpResult = await manager.topUp({
      mintUrl: "https://mint.example.com",
      baseUrl: BASE_URL,
      amount: 10,
    });

    expect(topUpResult.success).toBe(false);
    expect(topUpResult.message).toContain("locked");
    expect(topUpResult.message).toContain("refund");

    globalThis.fetch = originalFetch;
  });

  it("blocks refund after topup completes (cooldown)", async () => {
    const wallet = createWallet({
      getBalances: async () => ({ "https://mint.example.com": 1000 }),
      getMintUnits: () => ({ "https://mint.example.com": "sat" }),
      sendToken: async () => "token",
    });
    const storage = createStatefulStorage({
      apiKeys: { [BASE_URL]: SEED_KEY },
    });
    const manager = new BalanceManager(wallet, storage);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("v1/wallet/topup")) {
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ token: "cashu-token" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    // Run topup to completion
    await manager.topUp({
      mintUrl: "https://mint.example.com",
      baseUrl: BASE_URL,
      amount: 10,
    });

    // Immediately try refund — should be blocked by cooldown
    const refundResult = await manager.refundApiKey({
      mintUrl: "https://mint.example.com",
      baseUrl: BASE_URL,
      apiKey: "test-key",
    });

    expect(refundResult.success).toBe(false);
    expect(refundResult.message).toContain("locked");
    expect(refundResult.message).toContain("topup");

    globalThis.fetch = originalFetch;
  });

  it("does not permanently lock after operation failure", async () => {
    const wallet = createWallet();
    const storage = createStatefulStorage();
    const manager = new BalanceManager(wallet, storage);

    // topUp fails immediately because no api key
    const result1 = await manager.topUp({
      mintUrl: "https://mint.example.com",
      baseUrl: BASE_URL,
      amount: 10,
    });
    expect(result1.success).toBe(false);

    // A second topUp should still fail, but NOT because of a permanent lock
    const result2 = await manager.topUp({
      mintUrl: "https://mint.example.com",
      baseUrl: BASE_URL,
      amount: 10,
    });
    expect(result2.success).toBe(false);
    expect(result2.message).toBe("No API key available for top up");
    expect(result2.message).not.toContain("locked");
  });
});

describe("BalanceManager force-refund escalation", () => {
  const Mint = "https://mint.example.com";
  const ProviderA = "https://provider-a.example.com";
  const ProviderB = "https://provider-b.example.com";

  it("force-refunds a recently-used provider when it is the only way to pay a different provider", async () => {
    let walletBalance = 500;
    let refundCalls = 0;
    let forceRefundUsed = false;

    const wallet = createWallet({
      getBalances: async () => ({ [Mint]: walletBalance }),
      getMintUnits: () => ({ [Mint]: "sat" }),
      sendToken: async (_mintUrl: string, amount: number) => {
        if (walletBalance >= amount) {
          walletBalance -= amount;
          return "new-token-for-provider-b";
        }
        throw new Error("Insufficient balance");
      },
      receiveToken: async () => {
        walletBalance += 1500;
        return { success: true, amount: 1500, unit: "sat" as const };
      },
    });

    const storage = createStatefulStorage({
      apiKeys: {
        [ProviderA]: {
          key: "key-provider-a",
          balance: 1500,
          lastUsed: Date.now() - 60_000,
        },
      },
    });

    const manager = new BalanceManager(wallet, storage);
    const originalRefund = manager.refundApiKey.bind(manager);
    manager.refundApiKey = async (opts) => {
      refundCalls++;
      if (opts.forceRefund) forceRefundUsed = true;
      return originalRefund(opts);
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("provider-a.example.com/v1/wallet/refund")) {
        return new Response(JSON.stringify({ token: "refunded-cashu-token" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    try {
      const result = await manager.createProviderToken({
        mintUrl: Mint,
        baseUrl: ProviderB,
        amount: 1400,
      });

      expect(result.success).toBe(true);
      expect(result.token).toBe("new-token-for-provider-b");
      expect(storage.getApiKey(ProviderA)).toBeNull();
      expect(forceRefundUsed).toBe(true);
      expect(refundCalls).toBe(3);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("fails with InsufficientBalanceError when even force-refund cannot free enough balance", async () => {
    let walletBalance = 500;

    const wallet = createWallet({
      getBalances: async () => ({ [Mint]: walletBalance }),
      getMintUnits: () => ({ [Mint]: "sat" }),
      receiveToken: async () => {
        walletBalance += 1500;
        return { success: true, amount: 1500, unit: "sat" as const };
      },
    });

    const storage = createStatefulStorage({
      apiKeys: {
        [ProviderA]: {
          key: "key-provider-a",
          balance: 1500,
          lastUsed: Date.now() - 60_000,
        },
      },
    });

    const manager = new BalanceManager(wallet, storage);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("provider-a.example.com/v1/wallet/refund")) {
        return new Response(JSON.stringify({ token: "refunded-cashu-token" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    try {
      const result = await manager.createProviderToken({
        mintUrl: Mint,
        baseUrl: ProviderB,
        amount: 3000,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain("Insufficient balance");
      // Even total (500+1500=2000) < 3000, so the refund is never attempted.
      expect(storage.getApiKey(ProviderA)).not.toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("stops early after force-refunding only as many providers as needed", async () => {
    let walletBalance = 100;
    const refundedProviders: string[] = [];
    const ProviderC = "https://provider-c.example.com";

    // Track which provider is being refunded so receiveToken can add the right amount
    let currentRefundProvider = "";

    const wallet = createWallet({
      getBalances: async () => ({ [Mint]: walletBalance }),
      getMintUnits: () => ({ [Mint]: "sat" }),
      sendToken: async (_mintUrl: string, amount: number) => {
        if (walletBalance >= amount) {
          walletBalance -= amount;
          return "token-for-provider-b";
        }
        throw new Error("Insufficient balance");
      },
      receiveToken: async () => {
        const amounts: Record<string, number> = { [ProviderA]: 800, [ProviderC]: 2000 };
        const amt = amounts[currentRefundProvider.replace(/\/$/, "")] ?? 0;
        walletBalance += amt;
        return { success: true, amount: amt, unit: "sat" as const };
      },
    });

    const storage = createStatefulStorage({
      apiKeys: {
        [ProviderA]: {
          key: "key-a",
          balance: 800,
          lastUsed: Date.now() - 120_000,
        },
        [ProviderC]: {
          key: "key-c",
          balance: 2000,
          lastUsed: Date.now() - 60_000,
        },
      },
    });

    const manager = new BalanceManager(wallet, storage);
    const originalRefund = manager.refundApiKey.bind(manager);
    manager.refundApiKey = async (opts) => {
      refundedProviders.push(opts.baseUrl.replace(/\/$/, ""));
      currentRefundProvider = opts.baseUrl;
      return originalRefund(opts);
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("v1/wallet/refund")) {
        return new Response(JSON.stringify({ token: "refunded-cashu-token" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    try {
      const result = await manager.createProviderToken({
        mintUrl: Mint,
        baseUrl: ProviderB,
        amount: 1200,
      });

      expect(result.success).toBe(true);
      // wallet=100, ProviderA=800 → after refund: 900 < 1200, need ProviderC too
      expect(storage.getApiKey(ProviderA)).toBeNull();
      expect(storage.getApiKey(ProviderC)).toBeNull();
      // Both were force-refunded on retryCount=2 (the last 2 calls in the list)
      const forceRefundCalls = refundedProviders.slice(-2);
      expect(forceRefundCalls).toEqual([ProviderA, ProviderC]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps force-refunding when only the target's own key would cover the top-up", async () => {
    let walletBalance = 50;
    const ProviderC = "https://provider-c.example.com";
    let currentRefundProvider = "";

    const wallet = createWallet({
      getBalances: async () => ({ [Mint]: walletBalance }),
      getMintUnits: () => ({ [Mint]: "sat" }),
      sendToken: async (_mintUrl: string, amount: number) => {
        if (walletBalance >= amount) {
          walletBalance -= amount;
          return "token-for-provider-b";
        }
        throw new Error("Insufficient balance");
      },
      receiveToken: async () => {
        const amounts: Record<string, number> = { [ProviderA]: 100, [ProviderC]: 400 };
        const amt = amounts[currentRefundProvider.replace(/\/$/, "")] ?? 0;
        walletBalance += amt;
        return { success: true, amount: amt, unit: "sat" as const };
      },
    });

    const storage = createStatefulStorage({
      apiKeys: {
        [ProviderA]: { key: "key-a", balance: 100, lastUsed: Date.now() - 120_000 },
        [ProviderB]: { key: "key-b", balance: 300, lastUsed: Date.now() - 30_000 },
        [ProviderC]: { key: "key-c", balance: 400, lastUsed: Date.now() - 60_000 },
      },
    });

    const manager = new BalanceManager(wallet, storage);
    const originalRefund = manager.refundApiKey.bind(manager);
    manager.refundApiKey = async (opts) => {
      currentRefundProvider = opts.baseUrl;
      return originalRefund(opts);
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("v1/wallet/refund")) {
        return new Response(JSON.stringify({ token: "refunded-cashu-token" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    try {
      // The top-up for B's key must be paid from the wallet: B's own 300 sats
      // cannot pay for it, so refunding A (wallet 150) is not enough.
      const result = await manager.createProviderToken({
        mintUrl: Mint,
        baseUrl: norm(ProviderB),
        amount: 308,
      });

      expect(result.success).toBe(true);
      expect(storage.getApiKey(ProviderA)).toBeNull();
      expect(storage.getApiKey(ProviderC)).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not force-refund if soft refund from a naturally-expired provider frees enough balance", async () => {
    let walletBalance = 500;
    let refundCalls = 0;
    let forceRefundUsed = false;

    const wallet = createWallet({
      getBalances: async () => ({ [Mint]: walletBalance }),
      getMintUnits: () => ({ [Mint]: "sat" }),
      sendToken: async (_mintUrl: string, amount: number) => {
        if (walletBalance >= amount) {
          walletBalance -= amount;
          return "token-for-provider-b";
        }
        throw new Error("Insufficient balance");
      },
      receiveToken: async () => {
        walletBalance += 800;
        return { success: true, amount: 800, unit: "sat" as const };
      },
    });

    const storage = createStatefulStorage({
      apiKeys: {
        [ProviderA]: {
          key: "key-a",
          balance: 800,
          lastUsed: Date.now() - 10 * 60_000,
        },
      },
    });

    const manager = new BalanceManager(wallet, storage);
    const originalRefund = manager.refundApiKey.bind(manager);
    manager.refundApiKey = async (opts) => {
      refundCalls++;
      if (opts.forceRefund) forceRefundUsed = true;
      return originalRefund(opts);
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("v1/wallet/refund")) {
        return new Response(JSON.stringify({ token: "refunded-cashu-token" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    try {
      const result = await manager.createProviderToken({
        mintUrl: Mint,
        baseUrl: ProviderB,
        amount: 1000,
      });

      expect(result.success).toBe(true);
      expect(result.token).toBe("token-for-provider-b");
      expect(storage.getApiKey(ProviderA)).toBeNull();
      expect(refundCalls).toBe(1);
      expect(forceRefundUsed).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("BalanceManager non-JSON error responses", () => {
  const CLOUDFLARE_502_HTML = `<!DOCTYPE html>
<html lang="en-US">
<head><title>routstr.com | 502: Bad gateway</title></head>
<body><h1>Bad gateway</h1><p>Error code 502</p></body>
</html>`;

  /** Minimal helper to create a fetch mock returning a fixed response. */
  const mockFetchResponse = (
    status: number,
    statusText: string,
    body: string,
    headers: Record<string, string> = {}
  ) => {
    const response = {
      ok: status >= 200 && status < 300,
      status,
      statusText,
      text: async () => body,
      json: async () => JSON.parse(body),
      headers: {
        get: (name: string) => headers[name] ?? null,
      },
    } as unknown as Response;
    return () => Promise.resolve(response);
  };

  it("fetchRefundToken returns concise HTTP status for HTML 502 instead of full page", async () => {
    const manager = new BalanceManager(createWallet(), createStorage());
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetchResponse(
      502,
      "Bad gateway",
      CLOUDFLARE_502_HTML
    ) as unknown as typeof globalThis.fetch;

    try {
      const result = await manager.fetchRefundToken(
        "https://provider.example.com",
        "test-api-key"
      );

      expect(result.success).toBe(false);
      expect(result.status).toBe(502);
      expect(result.error).toBe("API key refund failed: 502 Bad gateway");
      // The full HTML page must NOT be in the error message
      expect(result.error).not.toContain("<html");
      expect(result.error).not.toContain("DOCTYPE");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("fetchRefundToken propagates a request ID found only in the JSON body", async () => {
    const manager = new BalanceManager(createWallet(), createStorage());
    const originalFetch = globalThis.fetch;
    const jsonBody = JSON.stringify({
      error: {
        type: "token_already_spent",
        code: "cashu_token_already_spent",
        message: "Token already spent",
      },
      request_id: "req-from-body",
    });
    globalThis.fetch = mockFetchResponse(
      400,
      "Bad Request",
      jsonBody
    ) as unknown as typeof globalThis.fetch;

    try {
      const result = await manager.fetchRefundToken(
        "https://provider.example.com",
        "test-api-key"
      );

      expect(result.requestId).toBe("req-from-body");
      expect(result.parsedError?.requestId).toBe("req-from-body");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("fetchRefundToken still uses JSON detail field when present", async () => {
    const manager = new BalanceManager(createWallet(), createStorage());
    const originalFetch = globalThis.fetch;
    const jsonBody = JSON.stringify({
      detail: "No balance to refund",
    });
    globalThis.fetch = mockFetchResponse(400, "Bad Request", jsonBody, {
      "x-routstr-request-id": "req-123",
    }) as unknown as typeof globalThis.fetch;

    try {
      const result = await manager.fetchRefundToken(
        "https://provider.example.com",
        "test-api-key"
      );

      expect(result.success).toBe(false);
      expect(result.status).toBe(400);
      expect(result.error).toBe("API key refund failed: No balance to refund");
      expect(result.requestId).toBe("req-123");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("getTokenBalance handles non-JSON (HTML) responses gracefully", async () => {
    const manager = new BalanceManager(createWallet(), createStorage());
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetchResponse(
      502,
      "Bad gateway",
      CLOUDFLARE_502_HTML
    ) as unknown as typeof globalThis.fetch;

    try {
      const result = await manager.getTokenBalance(
        "test-api-key",
        "https://provider.example.com/"
      );

      expect(result.amount).toBe(0);
      expect(result.balanceUnknown).toBe(true);
      expect(result.isInvalidApiKey).toBeFalsy();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("getTokenBalance marks 'Key not found' (pre-0.4.5 body) as an invalid API key", async () => {
    const manager = new BalanceManager(createWallet(), createStorage());
    const originalFetch = globalThis.fetch;
    const keyNotFoundBody = JSON.stringify({
      detail:
        "Key not found. Deposit first via /v1/wallet/create before requesting a refund.",
      request_id: "req-key-not-found",
    });
    globalThis.fetch = mockFetchResponse(
      401,
      "Unauthorized",
      keyNotFoundBody
    ) as unknown as typeof globalThis.fetch;

    try {
      const result = await manager.getTokenBalance(
        "cashu_dead_bootstrap_key",
        "https://provider.example.com/"
      );

      expect(result.isInvalidApiKey).toBe(true);
      expect(result.balanceUnknown).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("refundApiKey removes the key when the refund endpoint replies 'Key not found' (pre-0.4.5 body)", async () => {
    const Provider = "https://provider.example.com/";
    const storage = createStatefulStorage({
      apiKeys: {
        [Provider]: {
          key: "cashu_dead_bootstrap_key",
          balance: 0,
          lastUsed: null,
        },
      },
    });
    const manager = new BalanceManager(createWallet(), storage);
    const saveToken = vi.spyOn(storage, "setCachedReceiveTokens");
    const originalFetch = globalThis.fetch;
    const keyNotFoundBody = JSON.stringify({
      detail:
        "Key not found. Deposit first via /v1/wallet/create before requesting a refund.",
      request_id: "req-key-not-found",
    });
    globalThis.fetch = mockFetchResponse(
      401,
      "Unauthorized",
      keyNotFoundBody
    ) as unknown as typeof globalThis.fetch;

    try {
      const result = await manager.refundApiKey({
        mintUrl: "https://mint.example.com",
        baseUrl: Provider,
        apiKey: "cashu_dead_bootstrap_key",
        forceRefund: true,
      });

      expect(result.success).toBe(false);
      expect(result.message).toBe("Key not found, removed dead API key");
      expect(storage.getApiKey(Provider)).toBeNull();
      expect(saveToken).toHaveBeenCalledWith([
        expect.objectContaining({ token: "cashu_dead_bootstrap_key" }),
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("getTokenBalance marks the structured key_not_found code as an invalid API key", async () => {
    const manager = new BalanceManager(createWallet(), createStorage());
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetchResponse(
      401,
      "Unauthorized",
      JSON.stringify({
        detail: {
          error: {
            message: "No record of this key.",
            type: "invalid_request_error",
            code: "key_not_found",
          },
        },
      })
    ) as unknown as typeof globalThis.fetch;

    try {
      const result = await manager.getTokenBalance(
        "sk-dead-key",
        "https://provider.example.com/"
      );

      expect(result.isInvalidApiKey).toBe(true);
      expect(result.balanceUnknown).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("refundApiKey removes the key when the refund endpoint replies with the structured key_not_found code", async () => {
    const Provider = "https://provider.example.com/";
    const storage = createStatefulStorage({
      apiKeys: {
        [Provider]: { key: "sk-dead-key", balance: 0, lastUsed: null },
      },
    });
    const manager = new BalanceManager(createWallet(), storage);
    const saveToken = vi.spyOn(storage, "setCachedReceiveTokens");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetchResponse(
      401,
      "Unauthorized",
      JSON.stringify({
        detail: {
          error: {
            message: "No record of this key.",
            type: "invalid_request_error",
            code: "key_not_found",
          },
        },
        request_id: "req-key-not-found",
      })
    ) as unknown as typeof globalThis.fetch;

    try {
      const result = await manager.refundApiKey({
        mintUrl: "https://mint.example.com",
        baseUrl: Provider,
        apiKey: "sk-dead-key",
        forceRefund: true,
      });

      expect(result.success).toBe(false);
      expect(result.message).toBe("Key not found, removed dead API key");
      expect(storage.getApiKey(Provider)).toBeNull();
      expect(saveToken).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("BalanceManager empty-refund cleanup", () => {
  // The node from the bug report, kept verbatim so the wire shape stays real.
  const Provider = "https://llm.satsandsports.cash/";

  const seededStorage = () =>
    createStatefulStorage({
      apiKeys: { [Provider]: { key: "sk-empty", balance: 0, lastUsed: null } },
    });

  /** Fixed response for every request, mimicking a provider endpoint. */
  const mockResponse = (status: number, statusText: string, body: string) =>
    (async () =>
      new Response(body, {
        status,
        statusText,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof globalThis.fetch;

  it("drops the key when the node replies with the structured no_balance_to_refund code", async () => {
    const storage = seededStorage();
    const manager = new BalanceManager(createWallet(), storage);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockResponse(
      400,
      "Bad Request",
      JSON.stringify({
        detail: {
          error: {
            message: "No balance to refund",
            type: "invalid_request_error",
            code: "no_balance_to_refund",
          },
        },
        request_id: "req-no-balance",
      })
    );

    try {
      const result = await manager.refundApiKey({
        mintUrl: "https://mint.example.com",
        baseUrl: Provider,
        apiKey: "sk-empty",
      });

      expect(result.success).toBe(true);
      expect(result.message).toBe("No balance to refund, key cleaned up");
      expect(storage.getApiKey(Provider)).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("drops the key when a deployed node replies with the bare detail string", async () => {
    const storage = seededStorage();
    const manager = new BalanceManager(createWallet(), storage);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockResponse(
      400,
      "Bad Request",
      JSON.stringify({
        detail: "No balance to refund",
        request_id: "59cc5abf-8c89-4b35-a608-c7c7da072ba0",
      })
    );

    try {
      const result = await manager.refundApiKey({
        mintUrl: "https://mint.example.com",
        baseUrl: Provider,
        apiKey: "sk-empty",
      });

      expect(result.success).toBe(true);
      expect(storage.getApiKey(Provider)).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps the key when the refusal is the transient ongoing-requests race", async () => {
    const storage = seededStorage();
    const manager = new BalanceManager(createWallet(), storage);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockResponse(
      400,
      "Bad Request",
      JSON.stringify({
        detail:
          "Cannot refund key. There are ongoing requests for this api key.",
      })
    );

    try {
      const result = await manager.refundApiKey({
        mintUrl: "https://mint.example.com",
        baseUrl: Provider,
        apiKey: "sk-empty",
      });

      expect(result.success).toBe(false);
      expect(result.message).toContain("ongoing requests for this api key");
      // The balance is still on the key; a later sweep must be able to reclaim it.
      expect(storage.getApiKey(Provider)?.key).toBe("sk-empty");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps the key when the refusal is the dust refusal", async () => {
    const storage = seededStorage();
    const manager = new BalanceManager(createWallet(), storage);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockResponse(
      400,
      "Bad Request",
      JSON.stringify({ detail: "Balance too small to refund" })
    );

    try {
      const result = await manager.refundApiKey({
        mintUrl: "https://mint.example.com",
        baseUrl: Provider,
        apiKey: "sk-empty",
      });

      expect(result.success).toBe(false);
      expect(storage.getApiKey(Provider)?.key).toBe("sk-empty");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("never drops a replacement key stored while the refund was in flight", async () => {
    const storage = seededStorage();
    const manager = new BalanceManager(createWallet(), storage);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      // A new key lands for this provider while the refund is in flight.
      storage.setApiKey(Provider, "sk-replacement");
      return new Response(JSON.stringify({ detail: "No balance to refund" }), {
        status: 400,
        statusText: "Bad Request",
      });
    }) as unknown as typeof globalThis.fetch;

    try {
      const result = await manager.refundApiKey({
        mintUrl: "https://mint.example.com",
        baseUrl: Provider,
        apiKey: "sk-empty",
      });

      expect(result.success).toBe(true);
      expect(storage.getApiKey(Provider)?.key).toBe("sk-replacement");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("refundApiKey parks the refund token before receiving it", () => {
  const MINT = "https://mint.example.com";
  const NODE_A = "https://a.example.com/";
  const NODE_B = "https://b.example.com/";
  const originalFetch = globalThis.fetch;

  type Cached = ReturnType<StorageAdapter["getCachedReceiveTokens"]>;

  const setup = (
    receiveToken: WalletAdapter["receiveToken"],
    onRefund?: (url: string) => void
  ) => {
    let cached: Cached = [];
    const storage: StorageAdapter = {
      ...createStatefulStorage({
        apiKeys: {
          [NODE_A]: { key: "key-a", balance: 0, lastUsed: null },
          [NODE_B]: { key: "key-b", balance: 0, lastUsed: null },
        },
      }),
      getCachedReceiveTokens: () => cached,
      setCachedReceiveTokens: (tokens) => {
        cached = tokens;
      },
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      onRefund?.(url);
      const token = url.startsWith(NODE_A) ? "refund-a" : "refund-b";
      return new Response(JSON.stringify({ token }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    const manager = new BalanceManager(createWallet({ receiveToken }), storage);
    const refund = (baseUrl: string, apiKey: string) =>
      manager.refundApiKey({ mintUrl: MINT, baseUrl, apiKey, forceRefund: true });
    return { storage, refund, parked: () => cached.map((entry) => entry.token) };
  };

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it.each([
    [
      "a mint 429 returned as a failure",
      async () => ({ success: false, amount: 0, unit: "sat" as const, message: "429 Too Many Requests" }),
    ],
    [
      "an unreachable mint",
      async () => {
        throw new Error("Failed to fetch mint");
      },
    ],
    [
      "a token the mint reports already spent",
      async () => {
        throw new Error("Token already spent");
      },
    ],
  ])("drops the spent key and parks the token after %s", async (_, receiveToken) => {
    const { storage, refund, parked } = setup(receiveToken);

    const result = await refund(NODE_A, "key-a");

    expect(result.success).toBe(false);
    expect(storage.getApiKey(NODE_A)).toBeNull();
    expect(parked()).toEqual(["refund-a"]);
  });

  it("unparks the token once the receive succeeds", async () => {
    const { storage, refund, parked } = setup(async () => ({
      success: true,
      amount: 100,
      unit: "sat",
    }));

    const result = await refund(NODE_A, "key-a");

    expect(result.success).toBe(true);
    expect(storage.getApiKey(NODE_A)).toBeNull();
    expect(parked()).toEqual([]);
  });

  it("keeps a key that replaced the refunded one while the refund was in flight", async () => {
    let storage: StorageAdapter | undefined;
    const ctx = setup(
      async () => ({ success: false, amount: 0, unit: "sat", message: "429 Too Many Requests" }),
      () => storage?.setApiKey(NODE_A, "key-a2")
    );
    storage = ctx.storage;

    await ctx.refund(NODE_A, "key-a");

    expect(ctx.storage.getApiKey(NODE_A)?.key).toBe("key-a2");
    expect(ctx.parked()).toEqual(["refund-a"]);
  });

  it("keeps both tokens when two refunds fail to receive at the same time", async () => {
    const { storage, refund, parked } = setup(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      throw new Error("Failed to fetch mint");
    });

    await Promise.all([refund(NODE_A, "key-a"), refund(NODE_B, "key-b")]);

    expect(storage.getApiKey(NODE_A)).toBeNull();
    expect(storage.getApiKey(NODE_B)).toBeNull();
    expect(parked().sort()).toEqual(["refund-a", "refund-b"]);
  });
});

describe("topUp takes back the change of a swapped deposit", () => {
  const MINT = "https://mint.example.com";
  const NODE = "https://node.example.com/";
  const originalFetch = globalThis.fetch;

  const changeBody = JSON.stringify({ change_token: "cashuB-change", change_amount: 9, msats: 990_000 });

  const setup = (receiveToken: WalletAdapter["receiveToken"], body: () => BodyInit = () => changeBody) => {
    let cached: ReturnType<StorageAdapter["getCachedReceiveTokens"]> = [];
    let stored: string[] = [];
    const storage: StorageAdapter = {
      ...createStatefulStorage({ apiKeys: { [NODE]: { key: "key", balance: 0, lastUsed: null } } }),
      getCachedReceiveTokens: () => cached,
      setCachedReceiveTokens: (tokens) => {
        cached = tokens;
      },
      // what a flush has written to disk
      flush: async () => {
        stored = cached.map((entry) => entry.token);
      },
    };
    const deposit = vi.fn(async () => new Response(body(), { status: 200 }));
    globalThis.fetch = deposit as unknown as typeof fetch;
    const receive = vi.fn(receiveToken);
    const wallet = createWallet({
      getBalances: async () => ({ [MINT]: 2000 }),
      getMintUnits: () => ({ [MINT]: "sat" }),
      receiveToken: receive,
    });
    const manager = new BalanceManager(wallet, storage);
    return {
      storage,
      wallet,
      topUp: () => manager.topUp({ mintUrl: MINT, baseUrl: NODE, amount: 1000 }),
      deposit,
      receive,
      parked: () => cached.map((entry) => entry.token),
      stored: () => stored,
    };
  };

  // a body that arrives a moment after the headers
  const slowBody = () =>
    new ReadableStream({
      start: (controller) => {
        setTimeout(() => {
          controller.enqueue(new TextEncoder().encode(changeBody));
          controller.close();
        }, 20);
      },
    });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("receives the change into the wallet", async () => {
    const { topUp, receive, parked } = setup(async () => ({ success: true, amount: 9, unit: "sat" }));

    expect((await topUp()).success).toBe(true);
    await vi.waitFor(() => {
      expect(receive).toHaveBeenCalledWith("cashuB-change");
      expect(parked()).toEqual([]);
    });
  });

  it("keeps the change for recovery when the mint is down", async () => {
    const { topUp, receive, parked } = setup(async () => {
      throw new Error("Failed to fetch mint");
    });

    expect((await topUp()).success).toBe(true);
    await vi.waitFor(() => expect(receive).toHaveBeenCalledWith("cashuB-change"));
    await new Promise((resolve) => setTimeout(resolve));
    expect(parked()).toEqual(["cashuB-change"]);
  });

  it("has the change on disk before the top-up counts as done", async () => {
    const { topUp, stored } = setup(() => new Promise(() => {}), slowBody);

    expect((await topUp()).success).toBe(true);
    expect(stored()).toEqual(["cashuB-change"]);
  });

  it("does not deposit again when the body cannot be read", async () => {
    const broken = () => new ReadableStream({ start: (controller) => controller.error(new Error("socket closed")) });
    const { topUp, deposit } = setup(async () => ({ success: true, amount: 9, unit: "sat" }), broken);

    expect((await topUp()).success).toBe(true);
    expect(deposit).toHaveBeenCalledOnce();
  });

  it("sends the change to the mint once while a recovery sweep runs", async () => {
    let answer!: (result: Awaited<ReturnType<WalletAdapter["receiveToken"]>>) => void;
    const { topUp, receive, storage, wallet } = setup(() => new Promise((resolve) => (answer = resolve)));
    // the client's own spender, beside the one its balance manager made
    const client = new CashuSpender(wallet, storage);

    expect((await topUp()).success).toBe(true);
    await vi.waitFor(() => expect(receive).toHaveBeenCalledOnce());
    const sweep = client.recoverCachedReceiveTokens();
    answer({ success: true, amount: 9, unit: "sat" });
    await sweep;

    expect(receive).toHaveBeenCalledOnce();
  });
});
