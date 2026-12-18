import { afterEach, describe, expect, it, vi } from "vitest";
import { RoutstrClient } from "../../client/RoutstrClient";
import { PROPORTIONAL_TOPUP_POLICY } from "../../wallet/topupSizing";
import { BalanceManager } from "../../wallet/BalanceManager";
import { noopLogger, type TopUpResult } from "../../core/types";
import {
  createMemoryDriver,
  createSdkStore,
  createStorageAdapterFromStore,
} from "../../storage";
import type { DiscoveryAdapter } from "../../discovery/interfaces";
import type {
  Bolt11PaymentResult,
  StorageAdapter,
  WalletAdapter,
} from "../../wallet/interfaces";
import { bolt11Fixture } from "../fixtures/bolt11";

const BASE = "https://provider.example/";
// Mint URLs carry no trailing slash: discovery normalizes them that way, and
// the wallet's balance keys must match for a provider's accepted set to mean
// anything.
const MINT_A = "https://mint-a.example";
const MINT_B = "https://mint-b.example";
const MINT_C = "https://mint-c.example";
const API_KEY = "sk-existing";
const CANONICAL = "sk-canonical";
const FUTURE = Math.floor(Date.now() / 1000) + 3_600;

const invoicePayload = (id: string, amountSats: number) => ({
  invoice_id: id,
  bolt11: bolt11Fixture(id, amountSats),
  amount_sats: amountSats,
  payment_hash: `hash-${id}`,
  expires_at: FUTURE,
});

function fixedDiscovery(acceptedMints: string[]): DiscoveryAdapter {
  return {
    getCachedModels: () => ({}),
    setCachedModels: () => {},
    getCachedMints: () => ({ [BASE]: [...acceptedMints] }),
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
  };
}

interface Harness {
  wallet: WalletAdapter;
  storage: StorageAdapter;
  manager: BalanceManager;
  client: RoutstrClient;
  balances: Record<string, number>;
  deposits: Array<{ mintUrl: string; amount: number }>;
  melts: Array<{ invoice: string; mintUrl?: string; maxFee?: number; expectedAmountSats?: number }>;
  /** Provider-reported available balance, in msat, as `/v1/wallet/info` reports it. */
  providerBalance: () => number;
  setProviderBalanceSats: (sats: number) => void;
  invoiceAmounts: () => number[];
}

/**
 * One provider with a mutable ledger:
 *  - `POST /v1/wallet/topup` credits the amount encoded in the token
 *  - `POST /v2/lightning/invoice` mints an invoice
 *  - `GET  /v2/lightning/invoice/:id/status` reports it paid once the wallet
 *    melted it, so settlement follows the real code path
 */
async function harness(options: {
  balances: Record<string, number>;
  acceptedMints: string[];
  /** Simulated provider credit for a Cashu token amount (default: exact). */
  creditToken?: (amount: number) => number;
  /** Force a pending invoice status instead of settling. */
  pending?: boolean;
  /** Run after a Cashu deposit leaves the wallet (e.g. to drain a mint). */
  afterSend?: (mintUrl: string) => void;
  /** Wallet's active mint (default: MINT_A). */
  activeMint?: string;
  /** Configured melt cap; `undefined` uses the scaled reserve. Default 3. */
  maxFeeSats?: number;
  /** Refuse the first melt definitively, without settling anything. */
  failFirstMelt?: boolean;
}): Harness {
  let providerSats = 0;
  const balances: Record<string, number> = { ...options.balances };
  const deposits: Harness["deposits"] = [];
  const melts: Harness["melts"] = [];
  const invoiceAmounts: number[] = [];
  const paidInvoices = new Set<string>();
  const invoiceById = new Map<string, { amountSats: number }>();

  const sendToken = vi.fn(async (mintUrl: string, amount: number,
    _pk?: string, persist?: (token: string) => Promise<void>) => {
    if ((balances[mintUrl] ?? 0) < amount) throw new Error(`Insufficient balance on ${mintUrl}`);
    balances[mintUrl] -= amount;
    const token = `cashu_${amount}`;
    await persist?.(token);
    deposits.push({ mintUrl, amount });
    options.afterSend?.(mintUrl);
    return token;
  });

  const sendBiolt11 = vi.fn(async (invoice: string, opts?: {
    mintUrl?: string; maxFee?: number; expectedAmountSats?: number;
  }): Promise<Bolt11PaymentResult> => {
    const mintUrl = opts?.mintUrl ?? MINT_A;
    const amount = opts?.expectedAmountSats ?? 0;
    melts.push({ invoice, mintUrl, maxFee: opts?.maxFee, expectedAmountSats: opts?.expectedAmountSats });
    if (options.failFirstMelt && melts.length === 1) {
      return { state: "failed", mintUrl, reason: "mint refused the quote" };
    }
    if (options.pending) return { state: "pending", mintUrl, quoteId: `q-${melts.length}` };
    balances[mintUrl] = (balances[mintUrl] ?? 0) - (amount + (opts?.maxFee ?? 0));
    for (const [id, entry] of invoiceById) {
      if (bolt11Fixture(id, entry.amountSats) !== invoice) continue;
      paidInvoices.add(id);
      // The node settles the invoice and credits the key it was issued for.
      providerSats += entry.amountSats;
    }
    return { state: "paid", mintUrl, quoteId: `q-${melts.length}`, amount, unit: "sat" };
  });

  const wallet: WalletAdapter = {
    getBalances: async () => ({ ...balances }),
    getMintUnits: () => Object.fromEntries(Object.keys(balances).map((mint) => [mint, "sat" as const])),
    getActiveMintUrl: () => options.activeMint ?? MINT_A,
    sendToken: sendToken as unknown as WalletAdapter["sendToken"],
    receiveToken: async () => ({ success: true, amount: 0, unit: "sat" }),
    sendBolt11: sendBiolt11,
  };

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url.endsWith("/v1/wallet/info")) {
      return new Response(JSON.stringify({
        balance: providerSats * 1000,
        reserved: 0,
        api_key: CANONICAL,
      }), { status: 200 });
    }
    if (url.endsWith("/v1/wallet/topup")) {
      const body = JSON.parse(String(init.body ?? "{}")) as { cashu_token?: string };
      const amount = Number(body.cashu_token?.replace("cashu_", "") ?? 0);
      providerSats += options.creditToken ? options.creditToken(amount) : amount;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.endsWith("/v2/lightning/invoice")) {
      const body = JSON.parse(String(init.body ?? "{}")) as { amount_sats?: number };
      const amountSats = Number(body.amount_sats ?? 0);
      invoiceAmounts.push(amountSats);
      const id = `inv-${invoiceAmounts.length}`;
      invoiceById.set(id, { amountSats });
      return new Response(JSON.stringify(invoicePayload(id, amountSats)), { status: 200 });
    }
    if (url.endsWith("/status")) {
      const id = url.split("/").slice(-2)[0];
      const entry = invoiceById.get(id);
      const paid = paidInvoices.has(id);
      const body = paid
        ? {
            status: "paid",
            api_key: CANONICAL,
            amount_sats: entry?.amountSats ?? 0,
            created_at: 1,
            paid_at: 2,
            expires_at: FUTURE,
          }
        : {
            status: "pending",
            api_key: null,
            amount_sats: entry?.amountSats ?? 0,
            created_at: 1,
            expires_at: FUTURE,
          };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    throw new Error(`Unexpected fetch ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);

  const { store, hydrate } = createSdkStore({ driver: createMemoryDriver() });
  // Hydration replaces store state; writing a credential before it settles
  // would be silently discarded.
  await hydrate;
  const storage = createStorageAdapterFromStore(store);
  // The manager reads the accepted mint set from discovery. A fixed adapter
  // keeps that read out of the store's sharded/hydrating cache, which is not
  // what this test is about.
  const discovery = fixedDiscovery(options.acceptedMints);
  // A bootstrap Cashu token is itself the deposit: storing it as the key is
  // what credits the provider key.
  const setApiKey = storage.setApiKey.bind(storage);
  storage.setApiKey = (baseUrl: string, key: string) => {
    setApiKey(baseUrl, key);
    const bootstrap = /^cashu_(\d+)$/.exec(key);
    if (bootstrap) providerSats += Number(bootstrap[1]);
  };
  storage.setApiKey(BASE, API_KEY);

  const manager = new BalanceManager(wallet, storage, discovery, undefined, noopLogger);
  const client = new RoutstrClient(wallet, storage, discovery, "min", "apikeys", {
    logger: noopLogger,
    lightningMaxFeeSats: "maxFeeSats" in options ? options.maxFeeSats : 3,
  });

  return {
    wallet,
    storage,
    manager,
    client,
    balances,
    deposits,
    melts,
    providerBalance: () => providerSats * 1000,
    setProviderBalanceSats: (sats: number) => { providerSats = sats; },
    invoiceAmounts: () => invoiceAmounts,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Automatic funding requirement for a 100-sat request with 0 available. */
const ensure = (overrides: Record<string, unknown> = {}) => ({
  mintUrl: MINT_A,
  baseUrl: BASE,
  token: API_KEY,
  requiredSats: 100,
  targetSats: 140,
  minimumDeposit: 7,
  minimumFraction: 0.21,
  // The client reserves this per melt; the manager must honour it when sizing.
  lightningMaxFeeSats: 3,
  ...overrides,
});

describe("automatic funding across mints", () => {
  it("splits a shortfall into a cashu deposit and one melt", async () => {
    const ctx = await harness({ balances: { [MINT_A]: 70, [MINT_B]: 40 }, acceptedMints: [MINT_A] });

    const result = await ctx.manager.ensureBalance(ensure());

    expect(result).toMatchObject({ success: true, toppedUpAmount: 100 });
    // One Cashu deposit for what the accepted mint holds, one melt for the rest.
    expect(ctx.deposits).toEqual([{ mintUrl: MINT_A, amount: 70 }]);
    expect(ctx.melts).toHaveLength(1);
    expect(ctx.melts[0]).toMatchObject({ mintUrl: MINT_B, expectedAmountSats: 30, maxFee: 3 });
  });

  it("splits across two accepted cashu mints without paying a melt fee", async () => {
    const ctx = await harness({
      balances: { [MINT_A]: 60, [MINT_B]: 60 },
      acceptedMints: [MINT_A, MINT_B],
    });

    const result = await ctx.manager.ensureBalance(ensure());

    expect(result).toMatchObject({ success: true, toppedUpAmount: 100 });
    expect(ctx.deposits[0]).toMatchObject({ mintUrl: MINT_A, amount: 60 });
    expect(ctx.deposits[1]).toMatchObject({ mintUrl: MINT_B, amount: 40 });
    expect(ctx.melts).toHaveLength(0);
  });

  it("pays two separate invoices when the provider accepts none of the funded mints", async () => {
    // The accepted mint holds nothing; both funded mints need a melt.
    const ctx = await harness({ balances: { [MINT_A]: 0, [MINT_B]: 70, [MINT_C]: 40 }, acceptedMints: [MINT_A] });

    const result = await ctx.manager.ensureBalance(ensure());

    expect(result).toMatchObject({ success: true, toppedUpAmount: 100 });
    expect(ctx.deposits).toHaveLength(0);
    // Each melt reserves its own fee on its own mint.
    expect(ctx.invoiceAmounts()).toEqual([67, 33]);
    expect(ctx.melts.map((melt) => melt.mintUrl)).toEqual([MINT_B, MINT_C]);
  });

  it("refuses before spending when the fee reserve makes the plan infeasible", async () => {
    // 70 + (30 - 3 fee) = 97 < 100: the preflight must reject, not part-fund.
    const ctx = await harness({ balances: { [MINT_A]: 70, [MINT_B]: 30 }, acceptedMints: [MINT_A] });

    const result = await ctx.manager.ensureBalance(ensure());

    expect(result).toMatchObject({ success: false });
    expect(ctx.deposits).toHaveLength(0);
    expect(ctx.melts).toHaveLength(0);
    expect(ctx.providerBalance()).toBe(0);
  });

  it("keeps the credit of earlier legs when a later leg fails", async () => {
    const ctx = await harness({
      balances: { [MINT_A]: 70, [MINT_B]: 40 },
      acceptedMints: [MINT_A],
      // The melt mint disappears between planning and dispatch: the plan
      // budgeted it, the wallet no longer holds it.
      afterSend: () => { delete ctx.balances[MINT_B]; },
    });

    const result = await ctx.manager.ensureBalance(ensure());

    expect(result).toMatchObject({
      success: false,
      creditedSats: 70,
      partial: true,
    });
    expect(ctx.deposits).toEqual([{ mintUrl: MINT_A, amount: 70 }]);
    expect(ctx.melts).toHaveLength(0);
    expect(ctx.providerBalance()).toBe(70_000);
  });

  it("stops at a pending invoice and never funds the next mint", async () => {
    const ctx = await harness({
      balances: { [MINT_A]: 70, [MINT_B]: 40 },
      acceptedMints: [MINT_A],
      pending: true,
    });

    const result = await ctx.manager.ensureBalance(ensure());

    expect(result).toMatchObject({ success: false, lightningPending: true });
    expect(ctx.melts).toHaveLength(1);
    // The Cashu credit stays; no second source was touched.
    expect(ctx.providerBalance()).toBe(70_000);
  });

  it("downsizes a single deposit to the requirement instead of giving up", async () => {
    // The 120-sat deposit policy needs 140, but the request needs 100 and one
    // accepted mint holds exactly that.
    const ctx = await harness({ balances: { [MINT_A]: 100 }, acceptedMints: [MINT_A] });

    const result = await ctx.manager.ensureBalance(ensure());

    expect(result).toMatchObject({ success: true, toppedUpAmount: 100 });
    expect(ctx.deposits).toEqual([{ mintUrl: MINT_A, amount: 100 }]);
    expect(ctx.melts).toHaveLength(0);
  });

  it("does not split when the key already covers the request", async () => {
    const ctx = await harness({ balances: { [MINT_A]: 1, [MINT_B]: 500 }, acceptedMints: [MINT_A] });
    ctx.setProviderBalanceSats(120);

    const result = await ctx.manager.ensureBalance(ensure());

    // Upstream can now use a single inactive Lightning mint for the buffer.
    expect(result).toMatchObject({ success: true, toppedUpAmount: 21 });
    expect(ctx.deposits).toHaveLength(0);
    expect(ctx.melts).toMatchObject([{ mintUrl: MINT_B, expectedAmountSats: 21 }]);
  });
});

describe("melt fee cap", () => {
  it("reserves the upstream minimum when no cap is configured", async () => {
    const ctx = await harness({
      balances: { [MINT_A]: 70, [MINT_B]: 34 },
      acceptedMints: [MINT_A],
      maxFeeSats: undefined,
    });

    const result = await ctx.manager.ensureBalance(ensure({ lightningMaxFeeSats: undefined }));

    expect(result).toMatchObject({ success: true, toppedUpAmount: 100 });
    expect(ctx.melts).toHaveLength(1);
    expect(ctx.melts[0]).toMatchObject({ mintUrl: MINT_B, expectedAmountSats: 30 });
    expect(ctx.melts[0].maxFee).toBe(4);
  });

  it("reserves and dispatches the configured cap on the fallback melt", async () => {
    // Key already covers the request: this is a pure-buffer top-up, so the
    // legacy whole-amount fallback runs (no plan) and must still respect the cap.
    const ctx = await harness({
      balances: { [MINT_A]: 0, [MINT_B]: 40 },
      acceptedMints: [MINT_A],
      activeMint: MINT_B,
    });
    ctx.setProviderBalanceSats(120);

    const result = await ctx.manager.ensureBalance(ensure());

    expect(result).toMatchObject({ success: true, toppedUpAmount: 21 });
    expect(ctx.melts).toHaveLength(1);
    expect(ctx.melts[0]).toMatchObject({ expectedAmountSats: 21, maxFee: 3 });
  });

  it("passes the configured cap to the initial unpinned create melt", async () => {
    const ctx = await harness({
      balances: { [MINT_A]: 0, [MINT_B]: 200 },
      acceptedMints: [MINT_A],
      activeMint: MINT_B,
    });
    ctx.storage.removeApiKey(BASE);

    await (ctx.client as any)._spendToken({
      mode: "off",
      mintUrl: MINT_A,
      amount: 100,
      baseUrl: BASE,
    });

    expect(ctx.deposits).toHaveLength(0);
    expect(ctx.melts).toHaveLength(1);
    expect(ctx.melts[0]).toMatchObject({ mintUrl: MINT_B, expectedAmountSats: 140, maxFee: 3 });
  });
});

describe("creation: single-source melt from an untried mint", () => {
  const createKey = (ctx: Harness, amount = 100) =>
    (ctx.client as any)._spendToken({
      mode: "off",
      mintUrl: MINT_A,
      amount,
      baseUrl: BASE,
    }) as Promise<{ token: string }>;

  it("melts the preferred amount from a funded mint the active attempt never used", async () => {
    // Active mint A holds nothing, so the unpinned melt attempt could only fail
    // there. Mint B can carry the whole bootstrap amount: one melt, no split.
    const ctx = await harness({
      balances: { [MINT_A]: 0, [MINT_B]: 150 },
      acceptedMints: [MINT_A],
      activeMint: MINT_A,
    });
    ctx.storage.removeApiKey(BASE);

    const result = await createKey(ctx);

    expect(ctx.deposits).toHaveLength(0);
    expect(ctx.invoiceAmounts()).toEqual([140]);
    expect(ctx.melts).toHaveLength(1);
    expect(ctx.melts[0]).toMatchObject({ mintUrl: MINT_B, expectedAmountSats: 140, maxFee: 3 });
    expect(result.token).toBe(CANONICAL);
  });

  it("does not replay a definitive melt from the same active mint", async () => {
    // The unpinned attempt used active mint B and was refused. Planning would
    // offer the same mint and amount again, so creation must not melt twice.
    const ctx = await harness({
      balances: { [MINT_A]: 0, [MINT_B]: 150 },
      acceptedMints: [MINT_A],
      activeMint: MINT_B,
      failFirstMelt: true,
    });
    ctx.storage.removeApiKey(BASE);

    await expect(createKey(ctx)).rejects.toThrow(/No funded mint accepted|insufficient|Failed to create|Need \d+ sats on a mint/i);

    expect(ctx.melts).toHaveLength(1);
    expect(ctx.providerBalance()).toBe(0);
  });
});

describe("provider key creation across mints", () => {
  const createKey = (ctx: Harness, amount = 100) =>
    (ctx.client as any)._spendToken({
      mode: "off",
      mintUrl: MINT_A,
      amount,
      baseUrl: BASE,
    }) as Promise<{ token: string; tokenBalance: number }>;

  it("creates the key with cashu and tops it up over Lightning (cashu then lightning)", async () => {
    const ctx = await harness({
      balances: { [MINT_A]: 70, [MINT_B]: 40 },
      acceptedMints: [MINT_A],
    });
    ctx.storage.removeApiKey(BASE);

    const result = await createKey(ctx);

    expect(ctx.deposits[0]).toMatchObject({ mintUrl: MINT_A, amount: 70 });
    expect(ctx.melts).toHaveLength(1);
    expect(ctx.melts[0]).toMatchObject({ mintUrl: MINT_B, expectedAmountSats: 30, maxFee: 3 });
    expect(ctx.providerBalance()).toBe(100_000);
    // A melt can only credit the canonical key, so the bootstrap token was
    // promoted before it.
    expect(result.token).toBe(CANONICAL);
    expect(ctx.storage.getApiKey(BASE)?.key).toBe(CANONICAL);
  });

  it("creates the key from two cashu deposits (cashu then cashu)", async () => {
    const ctx = await harness({
      balances: { [MINT_A]: 60, [MINT_B]: 60 },
      acceptedMints: [MINT_A, MINT_B],
    });
    ctx.storage.removeApiKey(BASE);

    const continuation = vi.spyOn(ctx.client.getBalanceManager() as any, "_plannedTopUpLocked");
    const result = await createKey(ctx);
    expect(continuation).toHaveBeenCalledWith(expect.objectContaining({ requiredSats: 40, startAvailableSats: 60 }));
    await expect(continuation.mock.results[0].value).resolves.toMatchObject({ success: true, creditedSats: 40 });


    expect(ctx.deposits.map((entry) => entry.amount)).toEqual([60, 40]);
    expect(ctx.melts).toHaveLength(0);
    // No melt ran, so nothing needed the canonical key yet: the bootstrap
    // Cashu credential remains until the next provider read promotes it.
    expect(result.token).toBe("cashu_60");
    expect(ctx.storage.getApiKey(BASE)?.key).toBe("cashu_60");
  });

  it("creates the key from two separate invoices (lightning then lightning)", async () => {
    const ctx = await harness({ balances: { [MINT_A]: 0, [MINT_B]: 70, [MINT_C]: 40 }, acceptedMints: [MINT_A] });
    ctx.storage.removeApiKey(BASE);

    const result = await createKey(ctx);

    expect(ctx.deposits).toHaveLength(0);
    expect(ctx.invoiceAmounts()).toEqual([67, 33]);
    expect(ctx.melts.map((melt) => melt.mintUrl)).toEqual([MINT_B, MINT_C]);
    expect(result.token).toBe(CANONICAL);
  });

  it("makes no deposit when the wallet cannot cover the request", async () => {
    const ctx = await harness({ balances: { [MINT_A]: 40, [MINT_B]: 30 }, acceptedMints: [MINT_A] });
    ctx.storage.removeApiKey(BASE);

    await expect(createKey(ctx)).rejects.toThrow(/No funded mint accepted|insufficient|Failed to create|Need \d+ sats on a mint/i);

    expect(ctx.deposits).toHaveLength(0);
    expect(ctx.melts).toHaveLength(0);
  });

  it("keeps the bootstrap key and its credit when a later leg cannot settle", async () => {
    const ctx = await harness({
      balances: { [MINT_A]: 70, [MINT_B]: 40 },
      acceptedMints: [MINT_A],
      // The melt source is gone by the time its leg runs.
      afterSend: () => { delete ctx.balances[MINT_B]; },
    });
    ctx.storage.removeApiKey(BASE);
    const result = await createKey(ctx);

    // The deposit that settled is preserved instead of being thrown away; the
    // request proceeds and reactive funding can plan again from fresh balances.
    // The credential was promoted before the melt was attempted, which is safe:
    // the node resolves both spellings to the same key row.
    expect(result.token).toBe(CANONICAL);
    expect(ctx.storage.getApiKey(BASE)?.key).toBe(CANONICAL);
    expect(ctx.providerBalance()).toBe(70_000);
  });
});

describe("pinned deposits", () => {
  it("never falls back to another mint when the pinned one cannot cover", async () => {
    const ctx = await harness({ balances: { [MINT_A]: 10, [MINT_B]: 500 }, acceptedMints: [MINT_A, MINT_B] });

    const token = await ctx.manager.createProviderToken({
      mintUrl: MINT_A,
      baseUrl: BASE,
      amount: 100,
      pinnedMintUrl: MINT_A,
    });

    expect(token.success).toBe(false);
    expect(token.error).toMatch(/Pinned mint/);
    expect(ctx.deposits).toHaveLength(0);
  });

  it("creates the token from the pinned mint when it can cover", async () => {
    const ctx = await harness({ balances: { [MINT_A]: 100, [MINT_B]: 500 }, acceptedMints: [MINT_A, MINT_B] });

    const token = await ctx.manager.createProviderToken({
      mintUrl: MINT_B,
      baseUrl: BASE,
      amount: 100,
      pinnedMintUrl: MINT_A,
    });

    expect(token).toMatchObject({ success: true, selectedMintUrl: MINT_A });
    expect(ctx.deposits).toEqual([{ mintUrl: MINT_A, amount: 100 }]);
  });
});

describe("manual top-up behaviour", () => {
  it("stays additive and does not plan across mints", async () => {
    const ctx = await harness({ balances: { [MINT_A]: 70, [MINT_B]: 40 }, acceptedMints: [MINT_A] });

    const result: TopUpResult = await ctx.manager.topUp({
      mintUrl: MINT_A,
      baseUrl: BASE,
      amount: 100,
      token: API_KEY,
    });

    // 70 on the accepted mint cannot cover 100 and manual top-up never splits.
    expect(result.success).toBe(false);
    expect(ctx.deposits).toHaveLength(0);
    expect(ctx.melts).toHaveLength(0);
  });
});

describe("funding review regressions", () => {
  it("reports only confirmed credit when the provider credits less than sent", async () => {
    const ctx = await harness({ balances: { [MINT_A]: 60, [MINT_B]: 60 },
      acceptedMints: [MINT_A, MINT_B], creditToken: amount => amount - 5 });
    const result = await ctx.manager.ensureBalance(ensure({ sizingPolicy: PROPORTIONAL_TOPUP_POLICY }));
    expect(ctx.providerBalance()).toBe(90_000);
    expect(result).toMatchObject({ success: false, partial: true, creditedSats: 90 });
  });

  it("executes the full preferred invoice rather than the success threshold", async () => {
    const ctx = await harness({ balances: { [MINT_B]: 160 }, acceptedMints: [MINT_A] });
    const result = await ctx.manager.plannedTopUp({ baseUrl: BASE, token: API_KEY, requiredSats: 100,
      legs: [{ rail: "lightning", mintUrl: MINT_B, amountSats: 140, maxFeeSats: 3 }] });
    expect(ctx.invoiceAmounts()).toEqual([140]);
    expect(result).toMatchObject({ success: true, creditedSats: 140 });
  });

  it("sizes against both mints and subtracts existing key credit without splitting", async () => {
    const ctx = await harness({ balances: { [MINT_A]: 600, [MINT_B]: 600 }, acceptedMints: [MINT_A, MINT_B] });
    ctx.setProviderBalanceSats(50);
    await ctx.manager.ensureBalance(ensure({ sizingPolicy: PROPORTIONAL_TOPUP_POLICY }));
    expect(ctx.deposits).toEqual([{ mintUrl: MINT_A, amount: 190 }]);
    expect(ctx.providerBalance()).toBe(240_000);
  });

  it("forwards the bootstrap pin through CashuSpender.spend", async () => {
    const ctx = await harness({ balances: { [MINT_A]: 10, [MINT_B]: 500 }, acceptedMints: [MINT_A, MINT_B] });
    await expect((ctx.client as any).cashuSpender.spend({ baseUrl: BASE, mintUrl: MINT_A,
      pinnedMintUrl: MINT_A, amount: 60 })).rejects.toThrow();
    expect(ctx.deposits).toHaveLength(0);
  });

  it("separates manual batches with different mint or fee restrictions", async () => {
    const ctx = await harness({ balances: { [MINT_A]: 200, [MINT_B]: 200 }, acceptedMints: [MINT_A, MINT_B] });
    const send = (pinnedMintUrl: string, lightningMaxFeeSats?: number, lightningFallback: "never" | "auto" = "auto") =>
      ctx.manager.topUp({ baseUrl: BASE, mintUrl: MINT_A, token: API_KEY, amount: 20,
        pinnedMintUrl, lightningMaxFeeSats, lightningFallback });
    const results = await Promise.all([send(MINT_A), send(MINT_A, 0), send(MINT_A, 0, "never"), send(MINT_B, 0, "never")]);
    expect(results.every(r => r.success)).toBe(true);
    expect(ctx.deposits).toEqual([MINT_A, MINT_A, MINT_A, MINT_B].map(mintUrl => ({ mintUrl, amount: 20 })));
  });
});

describe("settlement and recovery boundaries", () => {
  const setup = () => harness({ balances: { [MINT_A]: 60, [MINT_B]: 60 }, acceptedMints: [MINT_A, MINT_B] });
  const plan = { baseUrl: BASE, token: API_KEY, requiredSats: 100, legs: [
    { rail: "cashu" as const, mintUrl: MINT_A, amountSats: 60 },
    { rail: "cashu" as const, mintUrl: MINT_B, amountSats: 40 },
  ] };

  it("returns partial credit on cancellation inside the second leg", async () => {
    const ctx = await setup();
    const controller = new AbortController();
    const create = ctx.manager.createProviderToken.bind(ctx.manager);
    vi.spyOn(ctx.manager, "createProviderToken").mockImplementation((options, ...args) => {
      if (options.pinnedMintUrl === MINT_B) controller.abort();
      return create(options, ...args);
    });
    const result = await ctx.manager.plannedTopUp({ ...plan, signal: controller.signal });
    expect(result).toMatchObject({ success: false, partial: true, creditedSats: 60 });
    expect(ctx.deposits).toHaveLength(1);
  });

  it("retains the funded bootstrap when its continuation is cancelled", async () => {
    const ctx = await setup();
    ctx.storage.removeApiKey(BASE);
    vi.spyOn(ctx.client.getBalanceManager() as any, "_plannedTopUpLocked")
      .mockRejectedValueOnce(new DOMException("Cancelled", "AbortError"));
    const result = await (ctx.client as any)._spendToken({ baseUrl: BASE, amount: 100, mintUrl: MINT_A, mode: "off" });
    expect(result.token).toBe("cashu_60");
    expect(ctx.storage.getApiKey(BASE)?.key).toBe(result.token);
    expect(ctx.deposits).toHaveLength(1);
  });

  it("waits for the existing provider settlement before a public plan reads or pays", async () => {
    const ctx = await setup();
    let release!: () => void;
    const held = ctx.manager.settleProviderFunding(BASE, () => new Promise<void>(r => { release = r; }));
    const read = vi.spyOn(ctx.manager, "getTokenBalance");
    const run = ctx.manager.plannedTopUp(plan);
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(read).not.toHaveBeenCalled();
    release();
    await held;
    expect((await run).success).toBe(true);
  });

  it("stops on released reservations without claiming them as deposit credit", async () => {
    const ctx = await harness({ balances: { [MINT_A]: 60, [MINT_B]: 60 }, acceptedMints: [MINT_A, MINT_B],
      creditToken: amount => amount + 50 });
    expect(await ctx.manager.plannedTopUp(plan)).toMatchObject({ success: true, creditedSats: 60, toppedUpAmount: 60 });
    expect(ctx.providerBalance()).toBe(110_000);
    expect(ctx.deposits).toHaveLength(1);
  });

  it("validates every leg before the first payment", async () => {
    const ctx = await setup();
    for (const invalid of [{ mintUrl: "" }, { mintUrl: "  " }, { amountSats: 1.5 }, { maxFeeSats: -1 }]) {
      const result = await ctx.manager.plannedTopUp({ ...plan, legs: [plan.legs[0], { ...plan.legs[1], ...invalid }] });
      expect(result.success).toBe(false);
    }
    expect(ctx.deposits).toHaveLength(0);
  });

  it("replans with both remaining mints after a recovered Cashu failure", async () => {
    const ctx = await harness({ balances: { [MINT_A]: 1000, [MINT_B]: 400, [MINT_C]: 400 },
      acceptedMints: [MINT_A, MINT_B, MINT_C] });
    vi.spyOn(ctx.manager as any, "_recoverFailedTopUp").mockResolvedValue(true);
    vi.spyOn(ctx.manager as any, "_postTopUp").mockResolvedValueOnce({ success: false,
      parsedError: { type: "untrusted_mint", code: "cashu_untrusted_source_mint", raw: false } });
    const result = await ctx.manager.ensureBalance(ensure({ sizingPolicy: PROPORTIONAL_TOPUP_POLICY }));
    expect(result).toMatchObject({ success: true, toppedUpAmount: 160 });
    expect(ctx.deposits.map(d => d.amount)).toEqual([300, 160]);
    expect(ctx.deposits[1].mintUrl).not.toBe(MINT_A);
  });
});
