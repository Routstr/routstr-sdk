/**
 * A node can hold several credential rows: one per bootstrap token or
 * Lightning invoice, and (before this SDK version) one per domain it used.
 * They are distinct node-side rows with distinct balances, so identity
 * adoption must keep them all — while still merging a bootstrap `cashu…`
 * token with the `sk-…` form the node promotes it to.
 *
 * The node's refund API is authenticated by the key, not the domain, so a
 * stranded row is refunded through the node's *current* endpoint.
 */

import { afterEach, describe, expect, it } from "vitest";
import { finalizeEvent, getPublicKey } from "applesauce-core/helpers";
import {
  createMemoryDriver,
  createSdkStore,
  createDiscoveryAdapterFromStore,
  createStorageAdapterFromStore,
} from "../../storage";
import type { StorageAdapter } from "../../wallet/interfaces";
import type { WalletAdapter } from "../../wallet/interfaces";
import { BalanceManager } from "../../wallet/BalanceManager";
import { CashuSpender } from "../../wallet/CashuSpender";
import { refundKeyIdentity } from "../../wallet/apiKeyIdentity";

const key = (n: number) =>
  Uint8Array.from({ length: 32 }, (_, i) => (i === 31 ? n : 0));

const providerPubkey = getPublicKey(key(2));
const OLD_URL = "https://old.example/";
const NEW_URL = "https://new.example/";
const MINT = "https://mint.example.com/";

const quiet = {
  log() {},
  warn() {},
  error() {},
  debug() {},
  child() {
    return quiet;
  },
};

const wallet: WalletAdapter = {
  getBalances: async () => ({}),
  getMintUnits: () => ({}),
  getActiveMintUrl: () => MINT,
  sendToken: async () => {
    throw new Error("must not spend");
  },
  receiveToken: async () => ({ success: true, amount: 0, unit: "sat" }),
};

async function open() {
  const { store, hydrate } = createSdkStore({ driver: createMemoryDriver() });
  await hydrate;
  const adapter = createDiscoveryAdapterFromStore(store);
  const storage = createStorageAdapterFromStore(store);

  // The node announced the old domain, then moved to the new one.
  adapter.updateProviderNodes!([
    {
      pubkey: providerPubkey,
      urls: [OLD_URL],
      source: "announcement",
      updatedAt: 1,
    },
  ]);
  adapter.updateProviderNodes!([
    {
      pubkey: providerPubkey,
      urls: [NEW_URL],
      source: "announcement",
      updatedAt: 2,
    },
  ]);

  return { store, adapter, storage };
}

/** Two distinct funded credentials for one node, written before adoption. */
function seedTwoRows(store: Awaited<ReturnType<typeof open>>["store"]) {
  store.getState().setApiKeys([
    {
      baseUrl: OLD_URL,
      key: "sk-old",
      balance: 100,
      reserved: 0,
      lastUsed: 1,
    },
    {
      baseUrl: NEW_URL,
      key: "sk-new",
      balance: 50,
      reserved: 0,
      lastUsed: 2,
    },
  ]);
}

afterEach(() => {
  // no shared state
});

describe("distinct credential rows for one node", () => {
  it("keeps both keys and their balances, and reports one node", async () => {
    const { store, adapter, storage } = await open();
    seedTwoRows(store);

    const rows = storage.getAllApiKeys();
    expect(rows).toHaveLength(2);
    expect(rows.map((entry) => entry.key).sort()).toEqual(["sk-new", "sk-old"]);
    expect(rows.map((entry) => entry.balance).sort((a, b) => a - b)).toEqual([
      50, 100,
    ]);
    // Both rows resolve to the node and to its current endpoint.
    expect(rows.every((entry) => entry.baseUrl === NEW_URL)).toBe(true);
    expect(rows.every((entry) => entry.npub === adapter.resolveProviderIdentity!(NEW_URL).npub)).toBe(true);
  });

  it("picks the most recently used key for requests", async () => {
    const { store, storage } = await open();
    seedTwoRows(store);

    expect(storage.getApiKey(NEW_URL)?.key).toBe("sk-new");
    // Asking by the retired URL resolves to the same node and same active key.
    expect(storage.getApiKey(OLD_URL)?.key).toBe("sk-new");
    expect(storage.getApiKey(OLD_URL)?.baseUrl).toBe(NEW_URL);
  });

  it("sums the node's rows under its current endpoint", async () => {
    const { store, storage } = await open();
    seedTwoRows(store);

    expect(storage.getApiKeyDistribution()).toEqual([
      { baseUrl: NEW_URL, amount: 150, reserved: 0 },
    ]);
  });

  it("updates a specific row or the active one", async () => {
    const { store, storage } = await open();
    seedTwoRows(store);

    storage.updateApiKeyBalance(NEW_URL, 7, 0, "sk-old");
    expect(
      storage.getAllApiKeys().find((entry) => entry.key === "sk-old")?.balance
    ).toBe(7);
    expect(
      storage.getAllApiKeys().find((entry) => entry.key === "sk-new")?.balance
    ).toBe(50);

    storage.updateApiKeyBalance(NEW_URL, 9);
    expect(
      storage.getAllApiKeys().find((entry) => entry.key === "sk-new")?.balance
    ).toBe(9);
    expect(
      storage.getAllApiKeys().find((entry) => entry.key === "sk-old")?.balance
    ).toBe(7);
  });

  it("never makes a quarantined row the active funding target", async () => {
    const { store, storage } = await open();
    store.getState().setApiKeys([
      {
        baseUrl: NEW_URL,
        key: "sk-healthy",
        balance: 50,
        reserved: 0,
        lastUsed: 1,
      },
      {
        baseUrl: OLD_URL,
        key: "sk-quarantined",
        balance: 100,
        reserved: 0,
        lastUsed: 99,
        refundPendingAt: 123,
      },
    ]);

    expect(storage.getApiKey(NEW_URL)?.key).toBe("sk-healthy");
  });

  it("removes only the row it was asked to remove", async () => {
    const { store, storage } = await open();
    seedTwoRows(store);

    storage.removeApiKey(NEW_URL, "sk-old");
    expect(storage.getAllApiKeys().map((entry) => entry.key)).toEqual([
      "sk-new",
    ]);

    // Without a key the active row goes, leaving siblings alone.
    storage.removeApiKey(NEW_URL);
    expect(storage.getAllApiKeys()).toEqual([]);
  });

  it("merges a bootstrap token with the canonical key it promotes to", async () => {
    const { store, storage } = await open();
    const token = "cashu-bootstrap-token";
    const canonical = refundKeyIdentity(token);
    store.getState().setApiKeys([
      { baseUrl: NEW_URL, key: token, balance: 11, reserved: 0, lastUsed: 1 },
      {
        baseUrl: NEW_URL,
        key: canonical,
        balance: 11,
        reserved: 0,
        lastUsed: 2,
        refundPendingAt: 123,
      },
    ]);

    const rows = storage.getAllApiKeys();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      key: canonical,
      balance: 11,
      refundPendingAt: 123,
    });
  });
});

describe("refunding a stranded row through the node's current endpoint", () => {
  it("sweeps every row at the new domain, keyed by its own credential", async () => {
    const { store, storage } = await open();
    seedTwoRows(store);

    const calls: Array<{ url: string; authorization?: string }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const authorization = headers.get("authorization") ?? undefined;
      calls.push({ url, authorization });

      if (url.endsWith("/v1/wallet/info")) {
        const apiKey = authorization?.replace("Bearer ", "");
        return new Response(
          JSON.stringify({
            balance: apiKey === "sk-old" ? 100_000 : 50_000,
            reserved: 0,
            api_key: apiKey,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/v1/wallet/refund")) {
        if (authorization === "Bearer sk-old") {
          // Proven empty: the sweep removes this dead row.
          return new Response(
            JSON.stringify({
              detail: "No balance to refund",
              request_id: "req-old",
            }),
            { status: 400, headers: { "Content-Type": "application/json" } }
          );
        }
        // The active row's refund fails; it must be kept for a retry.
        return new Response(
          JSON.stringify({ detail: "refund unavailable", request_id: "req-new" }),
          { status: 500, headers: { "Content-Type": "application/json" } }
        );
      }
      throw new Error(`unexpected request in unit test: ${url}`);
    }) as unknown as typeof globalThis.fetch;

    try {
      const balanceManager = new BalanceManager(
        wallet,
        storage,
        undefined,
        undefined,
        quiet as any
      );
      const spender = new CashuSpender(
        wallet,
        storage,
        undefined,
        balanceManager,
        quiet as any
      );

      const results = await spender.refundProviders(MINT, true);

      // Both refunds went to the node's current domain — including the key
      // that was stored under the dead one — and each used its own credential.
      const refunds = calls.filter((call) =>
        call.url.endsWith("/v1/wallet/refund")
      );
      expect(refunds.map((call) => call.url)).toEqual([
        `${NEW_URL}v1/wallet/refund`,
        `${NEW_URL}v1/wallet/refund`,
      ]);
      expect(refunds.map((call) => call.authorization)).toEqual([
        "Bearer sk-old",
        "Bearer sk-new",
      ]);

      expect(results).toEqual([
        { baseUrl: NEW_URL, success: true },
        { baseUrl: NEW_URL, success: false },
      ]);
      // The stranded row is gone; the active row survives with its quarantine.
      const remaining = storage.getAllApiKeys();
      expect(remaining.map((entry) => entry.key)).toEqual(["sk-new"]);
      expect(remaining[0].refundPendingAt).toBeDefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
