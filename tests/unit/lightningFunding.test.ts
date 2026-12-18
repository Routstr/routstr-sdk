import { describe, expect, it, vi } from "vitest";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import {
  createMemoryDriver,
  createSdkStore,
  createStorageAdapterFromStore,
} from "../../storage";
import type { StorageDriver } from "../../storage";
import { noopLogger } from "../../core/types";
import { LightningFunding } from "../../wallet/LightningFunding";
import { LightningPayments } from "../../wallet/LightningPayments";
import type {
  Bolt11PaymentResult,
  LightningInvoiceEntry,
  StorageAdapter,
  WalletAdapter,
} from "../../wallet/interfaces";
import type { LightningInvoice, LightningInvoiceStatus } from "../../wallet/LightningPayments";
import { bolt11Fixture, bolt11WithHrp } from "../fixtures/bolt11";
import { PROPORTIONAL_TOPUP_POLICY } from "../../wallet/topupSizing";

const baseUrl = "https://provider.example/";
const fingerprint = (key: string) => bytesToHex(sha256(utf8ToBytes(key)));
const mintUrl = "https://mint.example/";
const future = Math.floor(Date.now() / 1000) + 3_600;
const past = 1;

const invoiceFor = (id: string, overrides: Partial<LightningInvoice> = {}): LightningInvoice => ({
  invoice_id: id,
  bolt11: bolt11Fixture(id, overrides.amount_sats ?? 100),
  amount_sats: 100,
  payment_hash: `hash-${id}`,
  expires_at: future,
  ...overrides,
});

const pendingStatus = (
  overrides: Partial<LightningInvoiceStatus> = {},
): LightningInvoiceStatus => ({
  status: "pending",
  api_key: null,
  amount_sats: 100,
  created_at: 10,
  expires_at: future,
  ...overrides,
});

const paidStatus = (
  apiKey: string | null = null,
  overrides: Partial<LightningInvoiceStatus> = {},
): LightningInvoiceStatus => ({
  status: "paid",
  api_key: apiKey,
  amount_sats: 100,
  paid_at: 20,
  created_at: 10,
  expires_at: future,
  ...overrides,
});

const paidMelt = (
  overrides: Partial<Extract<Bolt11PaymentResult, { state: "paid" }>> = {},
): Extract<Bolt11PaymentResult, { state: "paid" }> => ({
  state: "paid",
  mintUrl,
  quoteId: "quote-1",
  amount: 100,
  unit: "sat",
  feePaid: 2,
  ...overrides,
});

const pendingMelt = (overrides: Partial<Extract<Bolt11PaymentResult, { state: "pending" }>> = {}) => ({
  state: "pending" as const,
  mintUrl,
  quoteId: "quote-pending",
  operationId: "op-pending",
  ...overrides,
});

const failedMelt = (reason = "maxFee exceeded"): Extract<Bolt11PaymentResult, { state: "failed" }> => ({
  state: "failed",
  mintUrl,
  quoteId: "quote-failed",
  reason,
});

type QueuedResponse = unknown | (() => Response | Promise<Response>);

function queueFetch(initial: QueuedResponse[] = []) {
  const queue = [...initial];
  const calls: Array<{
    url: string;
    method: string;
    headers: Headers;
    body: unknown;
  }> = [];
  const fetcherMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init.method ?? "GET", headers, body });
    const next = queue.shift();
    if (next === undefined) throw new Error(`Unexpected provider fetch: ${url}`);
    if (next instanceof Response) return next;
    if (typeof next === "function") return await next();
    return new Response(JSON.stringify(next), { status: 200 });
  });
  return {
    fetcher: fetcherMock as unknown as typeof fetch,
    fetcherMock,
    calls,
    enqueue: (...responses: QueuedResponse[]) => queue.push(...responses),
  };
}

async function setupStorage(driver: StorageDriver = createMemoryDriver()) {
  const { store, hydrate } = createSdkStore({ driver });
  await hydrate;
  const storage = createStorageAdapterFromStore(store);
  return { driver, store, storage };
}

function setupWallet(overrides: Partial<WalletAdapter> = {}) {
  const sendBolt11 = vi.fn<NonNullable<WalletAdapter["sendBolt11"]>>(
    async () => paidMelt(),
  );
  const wallet: WalletAdapter = {
    getBalances: async () => ({ [mintUrl]: 1_000 }),
    getMintUnits: () => ({ [mintUrl]: "sat" }),
    getActiveMintUrl: () => mintUrl,
    sendToken: async () => "cashu_unused",
    receiveToken: async () => ({ success: true, amount: 0, unit: "sat" }),
    sendBolt11,
    ...overrides,
  };
  return { wallet, sendBolt11: wallet.sendBolt11 as ReturnType<typeof vi.fn> };
}

function funding(
  wallet: WalletAdapter,
  storage: StorageAdapter,
  fetcher: typeof fetch,
) {
  return new LightningFunding(
    wallet,
    storage,
    new LightningPayments(fetcher),
    noopLogger,
  );
}

describe("LightningFunding coordinator", () => {
  it("funds a create key from a paid melt and stores the provider key", async () => {
    const storage = (await setupStorage()).storage;
    const { wallet, sendBolt11 } = setupWallet();
    const provider = queueFetch([
      invoiceFor("inv-1"),
      paidStatus("sk-new"),
      { balance: 98_750, reserved: 0 },
    ]);
    const fundingCoordinator = funding(wallet, storage, provider.fetcher);

    const result = await fundingCoordinator.fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(result).toMatchObject({
      state: "funded",
      baseUrl,
      purpose: "create",
      invoice: invoiceFor("inv-1"),
      payment: paidMelt(),
    });
    expect(provider.calls[0]).toMatchObject({
      url: `${baseUrl}v2/lightning/invoice`,
      method: "POST",
      body: { amount_sats: 100, purpose: "create" },
    });
    expect(provider.calls[0].headers.has("authorization")).toBe(false);
    expect(provider.calls[2]).toMatchObject({ url: `${baseUrl}v1/wallet/info` });
    expect(provider.calls[2].headers.get("authorization")).toBe("Bearer sk-new");
    expect(sendBolt11).toHaveBeenCalledWith(bolt11Fixture("inv-1"), {
      mintUrl,
      maxFee: undefined,
      expectedAmountSats: 100,
    });
    expect(storage.getApiKey(baseUrl)).toMatchObject({
      key: "sk-new",
      balance: 98.75,
      reserved: 0,
    });
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
  });

  it.each([
    ["larger", bolt11Fixture("oversized", 10_000)],
    ["amountless", bolt11WithHrp("lnbc")],
    ["malformed", "lnbc1000n1not-an-invoice"],
  ])("refuses the %s provider BOLT11 without storing or paying it", async (_label, bolt11) => {
    const { storage } = await setupStorage();
    const { wallet, sendBolt11 } = setupWallet();
    const provider = queueFetch([invoiceFor("invalid-invoice", { bolt11 })]);

    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(result).toMatchObject({
      state: "failed",
      reason: expect.stringContaining("BOLT11"),
    });
    expect(JSON.stringify(result)).not.toContain(bolt11);
    expect(sendBolt11).not.toHaveBeenCalled();
    expect(provider.fetcherMock).toHaveBeenCalledOnce();
    expect(storage.getApiKey(baseUrl)).toBeFalsy();
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
  });

  describe.each(["create", "topup"] as const)("%s invoice isolation", (purpose) => {
    it.each([1_000, 100])("never pays a stored unpaid %i sat invoice for a new 100 sat request", async (amountSats) => {
      const { storage } = await setupStorage();
      if (purpose === "topup") storage.setApiKey(baseUrl, "sk-existing");
      storage.addLightningInvoice!(baseUrl, {
        baseUrl, purpose, invoiceId: "old", bolt11: bolt11Fixture("old", amountSats),
        amountSats, paymentHash: "hash-old", expiresAt: future, createdAt: 1,
        targetKeyFingerprint: purpose === "topup" ? fingerprint("sk-existing") : undefined,
      });
      const { wallet, sendBolt11 } = setupWallet();
      sendBolt11.mockResolvedValueOnce(pendingMelt());
      const provider = queueFetch([pendingStatus({ amount_sats: amountSats }), invoiceFor("new")]);
      const result = await funding(wallet, storage, provider.fetcher).fund({ baseUrl, purpose, amountSats: 100 });

      expect(sendBolt11).toHaveBeenCalledOnce();
      expect(sendBolt11).toHaveBeenCalledWith(bolt11Fixture("new"), {
        mintUrl, maxFee: undefined, expectedAmountSats: 100,
      });
      expect(provider.calls[1]).toMatchObject({ method: "POST", body: { purpose, amount_sats: 100 } });
      expect(result).toMatchObject({ state: "pending", invoice: invoiceFor("new") });
      expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toMatchObject([
        { invoiceId: "new", paymentPendingAt: expect.any(Number) },
      ]);
    });

    it("recovers an expired legacy payment after restart without a payer", async () => {
      const { storage, driver } = await setupStorage();
      if (purpose === "topup") storage.setApiKey(baseUrl, "sk-existing");
      storage.addLightningInvoice!(baseUrl, {
        baseUrl, purpose, invoiceId: "settling", bolt11: bolt11Fixture("settling", 1_000),
        amountSats: 1_000, paymentHash: "hash-settling", expiresAt: past, createdAt: 1,
        targetKeyFingerprint: purpose === "topup" ? fingerprint("sk-existing") : undefined,
      });
      const { wallet } = setupWallet({ sendBolt11: undefined });
      const provider = queueFetch([
        pendingStatus({ status: "settlement_pending", amount_sats: 1_000 }),
        paidStatus(purpose === "create" ? "sk-paid" : null, { amount_sats: 1_000 }),
        { balance: 990_000, reserved: 0 },
      ]);
      const request = { baseUrl, purpose, amountSats: 100 };
      expect(await funding(wallet, storage, provider.fetcher).fund(request)).toMatchObject({ state: "pending" });
      const restarted = (await setupStorage(driver)).storage;
      const coordinator = funding(wallet, restarted, provider.fetcher);
      expect(coordinator.hasOpenPendingInvoice(baseUrl, purpose)).toBe(true);
      expect(await coordinator.fund(request)).toMatchObject({
        state: "funded", invoice: { invoice_id: "settling", amount_sats: 1_000 },
      });
      expect(restarted.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
      expect(provider.calls.some(({ method }) => method === "POST")).toBe(false);
    });
  });

  it("retires an oversized, never-dispatched invoice from storage before melting", async () => {
    const { storage } = await setupStorage();
    const { wallet, sendBolt11 } = setupWallet();
    const provider = queueFetch([
      pendingStatus(),
      invoiceFor("replacement", { bolt11: bolt11Fixture("invalid", 10_000) }),
    ]);
    const bolt11 = bolt11Fixture("legacy-oversized", 10_000);
    storage.addLightningInvoice!(baseUrl, {
      baseUrl,
      purpose: "create",
      invoiceId: "legacy-oversized",
      bolt11,
      amountSats: 100,
      paymentHash: "hash-legacy-oversized",
      expiresAt: future,
      createdAt: 1,
    });
    const update = vi.spyOn(storage, "updateLightningInvoice");
    const coordinator = funding(wallet, storage, provider.fetcher);

    expect(await coordinator.fund({ baseUrl, purpose: "create", amountSats: 100 })).toMatchObject({
      state: "failed",
      reason: expect.stringContaining("BOLT11"),
    });
    expect(sendBolt11).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(provider.calls.map(({ method }) => method)).toEqual(["GET", "POST"]);
    expect(coordinator.hasOpenPendingInvoice(baseUrl, "create")).toBe(false);
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
  });

  it("funds a topup with the stored key and refreshes its balance", async () => {
    const storage = (await setupStorage()).storage;
    storage.setApiKey(baseUrl, "sk-top");
    const { wallet } = setupWallet();
    const provider = queueFetch([
      invoiceFor("inv-top"),
      // Both providers return api_key: null for a paid top-up.
      paidStatus(null),
      { balance: 250_000, reserved: 5_000 },
    ]);
    const fundingCoordinator = funding(wallet, storage, provider.fetcher);

    const result = await fundingCoordinator.fund({
      baseUrl,
      purpose: "topup",
      amountSats: 100,
      maxFee: 10,
    });

    expect(result).toMatchObject({ state: "funded", purpose: "topup" });
    expect(provider.calls[0]).toMatchObject({
      url: `${baseUrl}v2/lightning/invoice`,
      method: "POST",
      body: { amount_sats: 100, purpose: "topup" },
    });
    expect(provider.calls[0].headers.get("authorization")).toBe("Bearer sk-top");
    expect(provider.calls[2].headers.get("authorization")).toBe("Bearer sk-top");
    expect(storage.getApiKey(baseUrl)).toMatchObject({
      key: "sk-top",
      balance: 250,
      reserved: 5,
    });
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
  });

  it("returns unavailable when the wallet adapter cannot pay a BOLT11", async () => {
    const storage = (await setupStorage()).storage;
    const wallet: WalletAdapter = {
      getBalances: async () => ({ [mintUrl]: 1_000 }),
      getMintUnits: () => ({ [mintUrl]: "sat" }),
      getActiveMintUrl: () => mintUrl,
      sendToken: async () => "cashu_unused",
      receiveToken: async () => ({ success: true, amount: 0, unit: "sat" }),
    };
    const provider = queueFetch();
    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(result).toMatchObject({
      state: "unavailable",
      reason: "adapter-cannot-pay",
    });
    expect(provider.fetcherMock).not.toHaveBeenCalled();
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
  });

  it("returns unavailable without a provider call when no active or funded mint exists", async () => {
    const storage = (await setupStorage()).storage;
    const { wallet, sendBolt11 } = setupWallet({
      getActiveMintUrl: () => null,
      getBalances: async () => ({}),
      getMintUnits: () => ({}),
    });
    const provider = queueFetch();
    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(result).toMatchObject({ state: "unavailable", reason: "no-active-mint" });
    expect(provider.fetcherMock).not.toHaveBeenCalled();
    expect(sendBolt11).not.toHaveBeenCalled();
  });

  it("checks the active mint balance with maxFee before creating an invoice", async () => {
    const storage = (await setupStorage()).storage;
    // 150_000 msat = 150 sats, short of 100 + 60 maxFee. Also asserts msat units.
    const { wallet, sendBolt11 } = setupWallet({
      getBalances: async () => ({ [mintUrl]: 150_000 }),
      getMintUnits: () => ({ [mintUrl]: "msat" }),
    });
    const provider = queueFetch();
    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
      maxFee: 60,
    });

    expect(result).toMatchObject({
      state: "unavailable",
      reason: "insufficient-balance",
    });
    expect(provider.fetcherMock).not.toHaveBeenCalled();
    expect(sendBolt11).not.toHaveBeenCalled();
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
  });

  it("falls back to another funded mint when the active mint is too small", async () => {
    const otherMint = "https://mint-b.example/";
    const storage = (await setupStorage()).storage;
    const { wallet, sendBolt11 } = setupWallet({
      getBalances: async () => ({ [mintUrl]: 50, [otherMint]: 500 }),
      getMintUnits: () => ({ [mintUrl]: "sat", [otherMint]: "sat" }),
    });
    const provider = queueFetch([
      invoiceFor("inv-other", { amount_sats: 140 }),
      paidStatus("sk-other", { amount_sats: 140 }),
      { balance: 140_000, reserved: 0 },
    ]);

    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      sizing: {
        requiredSats: 100,
        providerKeyAvailableSats: 0,
        policy: PROPORTIONAL_TOPUP_POLICY,
      },
      maxFee: 10,
    });

    expect(result).toMatchObject({ state: "funded", invoice: invoiceFor("inv-other", { amount_sats: 140 }) });
    expect(sendBolt11).toHaveBeenCalledWith(bolt11Fixture("inv-other", 140), {
      mintUrl: otherMint,
      maxFee: 10,
      expectedAmountSats: 140,
    });
    expect(provider.calls[0].body).toEqual({ amount_sats: 140, purpose: "create" });
  });

  it("sizes per mint after subtracting the Lightning fee reserve", async () => {
    const storage = (await setupStorage()).storage;
    // 130 sats − 10 maxFee = 120 spendable → target 140 clamped to 120.
    const { wallet, sendBolt11 } = setupWallet({
      getBalances: async () => ({ [mintUrl]: 130 }),
    });
    const provider = queueFetch([
      invoiceFor("inv-fee", { amount_sats: 120 }),
      paidStatus("sk-fee", { amount_sats: 120 }),
      { balance: 120_000, reserved: 0 },
    ]);

    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      sizing: {
        requiredSats: 100,
        providerKeyAvailableSats: 0,
        policy: PROPORTIONAL_TOPUP_POLICY,
      },
      maxFee: 10,
    });

    expect(result).toMatchObject({ state: "funded", invoice: invoiceFor("inv-fee", { amount_sats: 120 }) });
    expect(sendBolt11).toHaveBeenCalledWith(bolt11Fixture("inv-fee", 120), {
      mintUrl,
      maxFee: 10,
      expectedAmountSats: 120,
    });
  });

  it("tries the next funded mint when the adapter refuses a mint before melting", async () => {
    const otherMint = "https://mint-b.example/";
    const storage = (await setupStorage()).storage;
    const { wallet, sendBolt11 } = setupWallet({
      getBalances: async () => ({ [mintUrl]: 1_000, [otherMint]: 900 }),
      getMintUnits: () => ({ [mintUrl]: "sat", [otherMint]: "sat" }),
    });
    sendBolt11.mockRejectedValueOnce(new Error("No trusted mint available for Lightning payment"));
    const provider = queueFetch([
      invoiceFor("inv-a", { amount_sats: 198 }),
      invoiceFor("inv-b", { amount_sats: 178 }),
      paidStatus("sk-multi", { amount_sats: 178 }),
      { balance: 178_000, reserved: 0 },
    ]);

    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      sizing: {
        requiredSats: 100,
        providerKeyAvailableSats: 0,
        policy: PROPORTIONAL_TOPUP_POLICY,
      },
      maxFee: 10,
    });

    expect(result).toMatchObject({ state: "funded", invoice: invoiceFor("inv-b", { amount_sats: 178 }) });
    expect(sendBolt11).toHaveBeenNthCalledWith(1, bolt11Fixture("inv-a", 198), {
      mintUrl,
      maxFee: 10,
      expectedAmountSats: 198,
    });
    expect(sendBolt11).toHaveBeenNthCalledWith(2, bolt11Fixture("inv-b", 178), {
      mintUrl: otherMint,
      maxFee: 10,
      expectedAmountSats: 178,
    });
    expect(provider.calls.filter((call) => call.url.endsWith("/v2/lightning/invoice"))).toHaveLength(2);
  });

  it("scales the fee reserve cap for larger sized invoices", async () => {
    const storage = (await setupStorage()).storage;
    const { wallet, sendBolt11 } = setupWallet({
      getBalances: async () => ({ [mintUrl]: 10_000 }),
    });
    const provider = queueFetch([
      invoiceFor("inv-large", { amount_sats: 1500 }),
      paidStatus("sk-large", { amount_sats: 1500 }),
      { balance: 1_500_000, reserved: 0 },
    ]);

    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      sizing: {
        requiredSats: 500,
        providerKeyAvailableSats: 0,
        policy: PROPORTIONAL_TOPUP_POLICY,
      },
    });

    expect(result).toMatchObject({ state: "funded", invoice: invoiceFor("inv-large", { amount_sats: 1500 }) });
    expect(sendBolt11).toHaveBeenCalledWith(bolt11Fixture("inv-large", 1500), {
      mintUrl,
      maxFee: 45,
      expectedAmountSats: 1500,
    });
  });

  it("fits an exact invoice-plus-fee boundary without dropping the mint", async () => {
    const storage = (await setupStorage()).storage;
    // 100 invoice + 4 minimum fee reserve = 104 fits exactly.
    const { wallet, sendBolt11 } = setupWallet({
      getBalances: async () => ({ [mintUrl]: 104 }),
    });
    const provider = queueFetch([
      invoiceFor("inv-boundary", { amount_sats: 100 }),
      paidStatus("sk-boundary", { amount_sats: 100 }),
      { balance: 100_000, reserved: 0 },
    ]);

    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      sizing: {
        requiredSats: 100,
        providerKeyAvailableSats: 0,
        policy: PROPORTIONAL_TOPUP_POLICY,
      },
    });

    expect(result).toMatchObject({ state: "funded", invoice: invoiceFor("inv-boundary", { amount_sats: 100 }) });
    expect(sendBolt11).toHaveBeenCalledWith(bolt11Fixture("inv-boundary", 100), {
      mintUrl,
      maxFee: 4,
      expectedAmountSats: 100,
    });
  });

  it("does not try another mint after a pending melt", async () => {
    const otherMint = "https://mint-b.example/";
    const storage = (await setupStorage()).storage;
    const { wallet, sendBolt11 } = setupWallet({
      getBalances: async () => ({ [mintUrl]: 1_000, [otherMint]: 900 }),
      getMintUnits: () => ({ [mintUrl]: "sat", [otherMint]: "sat" }),
    });
    sendBolt11.mockResolvedValueOnce(pendingMelt());
    const provider = queueFetch([invoiceFor("inv-pending")]);

    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(result).toMatchObject({ state: "pending", invoice: invoiceFor("inv-pending") });
    expect(sendBolt11).toHaveBeenCalledTimes(1);
    expect(provider.calls.filter((call) => call.url.endsWith("/v2/lightning/invoice"))).toHaveLength(1);
  });

  it("requires a stored key before creating a top-up invoice", async () => {
    const storage = (await setupStorage()).storage;
    const { wallet, sendBolt11 } = setupWallet();
    const provider = queueFetch();
    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "topup",
      amountSats: 100,
    });

    expect(result).toMatchObject({ state: "unavailable", reason: "no-stored-key" });
    expect(provider.fetcherMock).not.toHaveBeenCalled();
    expect(sendBolt11).not.toHaveBeenCalled();
  });

  it("flushes the marker before dispatch and blocks a second payment after a restart and failed lookups", async () => {
    const { storage, driver } = await setupStorage();
    const { wallet, sendBolt11 } = setupWallet();
    let persisted: LightningInvoiceEntry[] | undefined;
    sendBolt11.mockImplementationOnce(async () => {
      persisted = (await setupStorage(driver)).storage.getLightningInvoicesForBaseUrl?.(baseUrl);
      return { state: "pending", mintUrl };
    });
    const provider = queueFetch([
      invoiceFor("ambiguous", { amount_sats: 1_000 }),
      new Response(null, { status: 503 }),
      new Response(null, { status: 503 }),
    ]);
    const request = { baseUrl, purpose: "create" as const, amountSats: 1_000 };
    expect(await funding(wallet, storage, provider.fetcher).fund(request)).toMatchObject({ state: "pending" });
    expect(persisted).toMatchObject([{ invoiceId: "ambiguous", paymentPendingAt: expect.any(Number) }]);
    const restarted = (await setupStorage(driver)).storage;
    const coordinator = funding(wallet, restarted, provider.fetcher);
    expect(await coordinator.fund({ ...request, amountSats: 100 })).toMatchObject({
      state: "pending", invoice: { invoice_id: "ambiguous" },
    });
    expect(coordinator.hasOpenPendingInvoice(baseUrl, "create")).toBe(true);
    expect(sendBolt11).toHaveBeenCalledOnce();
    expect(provider.calls).toHaveLength(3);
  });

  it("returns pending for an open invoice without creating another or re-paying", async () => {
    const storage = (await setupStorage()).storage;
    const { wallet, sendBolt11 } = setupWallet();
    sendBolt11.mockResolvedValueOnce(pendingMelt());
    const provider = queueFetch([invoiceFor("inv-pending")]);
    const fundingCoordinator = funding(wallet, storage, provider.fetcher);

    const first = await fundingCoordinator.fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });
    expect(first).toMatchObject({ state: "pending", invoice: invoiceFor("inv-pending") });
    expect(sendBolt11).toHaveBeenCalledTimes(1);
    const open = storage.getLightningInvoicesForBaseUrl?.(baseUrl)?.[0];
    expect(open).toMatchObject({
      invoiceId: "inv-pending",
      quoteId: "quote-pending",
      operationId: "op-pending",
    });
    expect(open?.paymentPendingAt).toBeTypeOf("number");

    provider.enqueue(pendingStatus());
    const second = await fundingCoordinator.fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(second).toMatchObject({
      state: "pending",
      invoice: invoiceFor("inv-pending"),
    });
    expect(sendBolt11).toHaveBeenCalledTimes(1);
    expect(provider.calls.filter((call) => call.url.endsWith("/v2/lightning/invoice"))).toHaveLength(1);
    expect(provider.calls.at(-1)?.url).toBe(`${baseUrl}v2/lightning/invoice/inv-pending/status`);
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toHaveLength(1);
  });

  it("settles a pending melt on the next fund call when the provider reports paid", async () => {
    const storage = (await setupStorage()).storage;
    const { wallet, sendBolt11 } = setupWallet();
    sendBolt11.mockResolvedValueOnce(pendingMelt());
    const provider = queueFetch([invoiceFor("inv-pending")]);
    const fundingCoordinator = funding(wallet, storage, provider.fetcher);

    await fundingCoordinator.fund({ baseUrl, purpose: "create", amountSats: 100 });
    provider.enqueue(paidStatus("sk-settled"), { balance: 50_000, reserved: 0 });

    const result = await fundingCoordinator.fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(result).toMatchObject({ state: "funded", invoice: invoiceFor("inv-pending") });
    expect(result.state === "funded" && result.payment).toBeUndefined();
    expect(sendBolt11).toHaveBeenCalledTimes(1);
    expect(provider.calls.filter((call) => call.url.endsWith("/v2/lightning/invoice"))).toHaveLength(1);
    expect(storage.getApiKey(baseUrl)?.key).toBe("sk-settled");
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
  });

  it("keeps a paid melt pending when the provider has not settled yet, then settles without re-paying", async () => {
    const storage = (await setupStorage()).storage;
    const { wallet, sendBolt11 } = setupWallet();
    const provider = queueFetch([
      invoiceFor("inv-lag"),
      pendingStatus(),
    ]);
    const fundingCoordinator = funding(wallet, storage, provider.fetcher);

    const first = await fundingCoordinator.fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(first).toMatchObject({ state: "pending", invoice: invoiceFor("inv-lag") });
    expect(sendBolt11).toHaveBeenCalledTimes(1);
    const open = storage.getLightningInvoicesForBaseUrl?.(baseUrl)?.[0];
    expect(open).toMatchObject({ invoiceId: "inv-lag", quoteId: "quote-1" });
    expect(open?.paymentPendingAt).toBeTypeOf("number");
    expect(storage.getApiKey(baseUrl)).toBeNull();

    provider.enqueue(paidStatus("sk-lagged"), { balance: 75_000, reserved: 0 });
    const second = await fundingCoordinator.fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(second).toMatchObject({ state: "funded" });
    expect(sendBolt11).toHaveBeenCalledTimes(1);
    expect(storage.getApiKey(baseUrl)?.key).toBe("sk-lagged");
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
  });

  it("clears the record on a failed melt so a later fund creates a fresh invoice", async () => {
    const storage = (await setupStorage()).storage;
    const { wallet, sendBolt11 } = setupWallet();
    sendBolt11
      .mockResolvedValueOnce(failedMelt("quote expired"))
      .mockResolvedValueOnce(paidMelt({ quoteId: "quote-2" }));
    const provider = queueFetch([
      invoiceFor("inv-old"),
      invoiceFor("inv-new"),
      paidStatus("sk-retry"),
      { balance: 90_000, reserved: 0 },
    ]);
    const fundingCoordinator = funding(wallet, storage, provider.fetcher);

    const first = await fundingCoordinator.fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });
    expect(first).toMatchObject({
      state: "failed",
      reason: "quote expired",
      recoverable: false,
    });
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);

    const second = await fundingCoordinator.fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });
    expect(second).toMatchObject({
      state: "funded",
      invoice: invoiceFor("inv-new"),
    });
    expect(sendBolt11).toHaveBeenCalledTimes(2);
    expect(provider.calls.filter((call) => call.url.endsWith("/v2/lightning/invoice"))).toHaveLength(2);
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
  });

  it("discards the invoice after a pre-melt refusal and pays a different invoice next time", async () => {
    const storage = (await setupStorage()).storage;
    const { wallet, sendBolt11 } = setupWallet();
    sendBolt11
      .mockRejectedValueOnce(new Error("No trusted mint available for Lightning payment"))
      .mockResolvedValueOnce(paidMelt());
    const provider = queueFetch([
      invoiceFor("inv-throw"),
      invoiceFor("inv-after-throw"),
      paidStatus("sk-after-throw"),
      { balance: 80_000, reserved: 0 },
    ]);
    const fundingCoordinator = funding(wallet, storage, provider.fetcher);

    const first = await fundingCoordinator.fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });
    expect(first).toMatchObject({
      state: "failed",
      reason: "No trusted mint available for Lightning payment",
      recoverable: false,
    });
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);

    const second = await fundingCoordinator.fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(second).toMatchObject({
      state: "funded",
      invoice: invoiceFor("inv-after-throw"),
      payment: paidMelt(),
    });
    expect(sendBolt11).toHaveBeenCalledTimes(2);
    expect(sendBolt11).toHaveBeenNthCalledWith(2, bolt11Fixture("inv-after-throw"), {
      mintUrl,
      maxFee: undefined,
      expectedAmountSats: 100,
    });
    expect(provider.calls.filter((call) => call.url.endsWith("/v2/lightning/invoice"))).toHaveLength(2);
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
  });

  it("replaces an expired never-dispatched invoice with a fresh one", async () => {
    const storage = (await setupStorage()).storage;
    const oldEntry: LightningInvoiceEntry = {
      baseUrl,
      purpose: "create",
      invoiceId: "inv-expired",
      bolt11: "lnbc-expired",
      amountSats: 100,
      paymentHash: "hash-expired",
      expiresAt: past,
      createdAt: 1,
    };
    storage.addLightningInvoice!(baseUrl, oldEntry);
    const { wallet } = setupWallet();
    const provider = queueFetch([
      pendingStatus({ expires_at: past }),
      invoiceFor("inv-fresh"),
      paidStatus("sk-fresh"),
      { balance: 60_000, reserved: 0 },
    ]);
    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(result).toMatchObject({
      state: "funded",
      invoice: invoiceFor("inv-fresh"),
    });
    expect(provider.calls[0]?.url).toBe(`${baseUrl}v2/lightning/invoice/inv-expired/status`);
    expect(provider.calls.filter((call) => call.url.endsWith("/v2/lightning/invoice"))).toHaveLength(1);
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
  });

  it("keeps a dispatched melt whose invoice is settlement_pending past local expiry", async () => {
    const storage = (await setupStorage()).storage;
    storage.addLightningInvoice!(baseUrl, {
      baseUrl,
      purpose: "create",
      invoiceId: "inv-settling",
      bolt11: "lnbc-settling",
      amountSats: 100,
      paymentHash: "hash-settling",
      expiresAt: past,
      createdAt: 1,
      paymentPendingAt: Date.now(),
    });
    const { wallet, sendBolt11 } = setupWallet();
    const provider = queueFetch([
      pendingStatus({ status: "settlement_pending", expires_at: past }),
    ]);
    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(result).toMatchObject({
      state: "pending",
      invoice: invoiceFor("inv-settling", {
        expires_at: past,
        bolt11: "lnbc-settling",
        payment_hash: "hash-settling",
      }),
    });
    expect(sendBolt11).not.toHaveBeenCalled();
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toMatchObject([
      { invoiceId: "inv-settling", paymentPendingAt: expect.any(Number) },
    ]);
  });

  it("keeps a dispatched melt pending when provider status is pending past local expiry", async () => {
    const storage = (await setupStorage()).storage;
    storage.addLightningInvoice!(baseUrl, {
      baseUrl,
      purpose: "create",
      invoiceId: "inv-stuck",
      bolt11: "lnbc-stuck",
      amountSats: 100,
      paymentHash: "hash-stuck",
      expiresAt: past,
      createdAt: 1,
      paymentPendingAt: Date.now(),
    });
    const { wallet, sendBolt11 } = setupWallet();
    // Status says pending, then recovery also says pending: within the
    // provider's grace window the invoice may still settle.
    const provider = queueFetch([
      pendingStatus({ expires_at: past }),
      pendingStatus({ expires_at: past }),
    ]);
    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(result).toMatchObject({ state: "pending" });
    expect(sendBolt11).not.toHaveBeenCalled();
    expect(provider.calls.map((call) => call.url)).toEqual([
      `${baseUrl}v2/lightning/invoice/inv-stuck/status`,
      `${baseUrl}v2/lightning/recover`,
    ]);
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toMatchObject([
      { invoiceId: "inv-stuck" },
    ]);
  });

  it("settles a dispatched melt recovered as paid after local expiry", async () => {
    const storage = (await setupStorage()).storage;
    storage.addLightningInvoice!(baseUrl, {
      baseUrl,
      purpose: "create",
      invoiceId: "inv-late-paid",
      // Even an invoice from before amount enforcement must be reconciled
      // if we might have dispatched it.
      bolt11: bolt11Fixture("late-paid", 10_000),
      amountSats: 100,
      paymentHash: "hash-late-paid",
      expiresAt: past,
      createdAt: 1,
      paymentPendingAt: Date.now(),
    });
    const { wallet, sendBolt11 } = setupWallet();
    const provider = queueFetch([
      pendingStatus({ expires_at: past }),
      paidStatus("sk-late"),
      { balance: 80_000, reserved: 0 },
    ]);
    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(result).toMatchObject({ state: "funded" });
    expect(sendBolt11).not.toHaveBeenCalled();
    expect(provider.calls[1]).toMatchObject({
      url: `${baseUrl}v2/lightning/recover`,
      method: "POST",
      body: { bolt11: bolt11Fixture("late-paid", 10_000) },
    });
    expect(storage.getApiKey(baseUrl)?.key).toBe("sk-late");
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
  });

  it("clears a dispatched melt only on an authoritative terminal unpaid status", async () => {
    const storage = (await setupStorage()).storage;
    storage.addLightningInvoice!(baseUrl, {
      baseUrl,
      purpose: "create",
      invoiceId: "inv-expired",
      bolt11: "lnbc-expired",
      amountSats: 100,
      paymentHash: "hash-expired",
      expiresAt: past,
      createdAt: 1,
      paymentPendingAt: Date.now(),
    });
    const { wallet, sendBolt11 } = setupWallet();
    const provider = queueFetch([
      pendingStatus({ status: "expired", expires_at: past }),
    ]);
    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(result).toMatchObject({
      state: "failed",
      invoice: invoiceFor("inv-expired", {
        expires_at: past,
        bolt11: "lnbc-expired",
        payment_hash: "hash-expired",
      }),
      recoverable: false,
    });
    expect(sendBolt11).not.toHaveBeenCalled();
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
  });

  it.each(["paid", "settlement_pending"])("marks a legacy %s invoice pending when settlement is incomplete", async (status) => {
    const storage = (await setupStorage()).storage;
    storage.addLightningInvoice!(baseUrl, {
      baseUrl,
      purpose: "create",
      invoiceId: "inv-settlement_pending",
      bolt11: "lnbc-settlement_pending",
      amountSats: 100,
      paymentHash: "hash-settlement_pending",
      expiresAt: future,
      createdAt: 1,
    });
    const { wallet, sendBolt11 } = setupWallet();
    const provider = queueFetch([
      status === "paid" ? paidStatus(null) : pendingStatus({ status }),
    ]);
    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(result).toMatchObject(status === "paid" ? { state: "failed", recoverable: true } : { state: "pending" });
    expect(sendBolt11).not.toHaveBeenCalled();
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toMatchObject([
      { invoiceId: "inv-settlement_pending", paymentPendingAt: expect.any(Number) },
    ]);
  });

  it.each(["failed", "cancelled"])(
    "drops a fresh %s invoice and creates a replacement without melting the dead one",
    async (status) => {
      const storage = (await setupStorage()).storage;
      storage.addLightningInvoice!(baseUrl, {
        baseUrl,
        purpose: "create",
        invoiceId: `inv-${status}`,
        bolt11: `lnbc-${status}`,
        amountSats: 100,
        paymentHash: `hash-${status}`,
        expiresAt: future,
        createdAt: 1,
      });
      const { wallet, sendBolt11 } = setupWallet();
      const provider = queueFetch([
        pendingStatus({ status }),
        invoiceFor(`inv-replacement-${status}`),
        paidStatus("sk-replaced"),
        { balance: 50_000, reserved: 0 },
      ]);
      const result = await funding(wallet, storage, provider.fetcher).fund({
        baseUrl,
        purpose: "create",
        amountSats: 100,
      });

      expect(result).toMatchObject({
        state: "funded",
        invoice: invoiceFor(`inv-replacement-${status}`),
      });
      expect(sendBolt11).toHaveBeenCalledWith(bolt11Fixture(`inv-replacement-${status}`), {
        mintUrl,
        maxFee: undefined,
        expectedAmountSats: 100,
      });
      expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
    },
  );

  it("rejects invalid maxFee before any provider call", async () => {
    const storage = (await setupStorage()).storage;
    const { wallet, sendBolt11 } = setupWallet();
    const provider = queueFetch();
    for (const maxFee of [NaN, -1, Infinity, 1.5]) {
      const result = await funding(wallet, storage, provider.fetcher).fund({
        baseUrl,
        purpose: "create",
        amountSats: 100,
        maxFee,
      });
      expect(result).toMatchObject({ state: "failed" });
    }
    expect(provider.fetcherMock).not.toHaveBeenCalled();
    expect(sendBolt11).not.toHaveBeenCalled();
  });

  it("returns refund-pending without a provider call for a quarantined key", async () => {
    const storage = (await setupStorage()).storage;
    storage.setApiKey(baseUrl, "sk-quarantined");
    storage.markApiKeyRefundPending?.(baseUrl, "sk-quarantined");
    const { wallet, sendBolt11 } = setupWallet();
    const provider = queueFetch();
    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "topup",
      amountSats: 100,
    });

    expect(result).toMatchObject({ state: "unavailable", reason: "refund-pending" });
    expect(provider.fetcherMock).not.toHaveBeenCalled();
    expect(sendBolt11).not.toHaveBeenCalled();
  });

  it("keeps the paid invoice and does not overwrite a different stored provider key", async () => {
    const storage = (await setupStorage()).storage;
    const { wallet, sendBolt11 } = setupWallet();
    // The conflicting key appears after the invoice/melt started, so create
    // cannot pre-check it; acceptPaidInvoice must refuse to overwrite it.
    sendBolt11.mockImplementationOnce(async () => {
      storage.setApiKey(baseUrl, "sk-other");
      return paidMelt();
    });
    const provider = queueFetch([
      invoiceFor("inv-conflict"),
      paidStatus("sk-new"),
    ]);
    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(result).toMatchObject({
      state: "failed",
      recoverable: true,
    });
    expect(result.state === "failed" && result.reason).toContain("different provider key");
    expect(storage.getApiKey(baseUrl)?.key).toBe("sk-other");
    expect(storage.getApiKey(baseUrl)?.balance).toBe(0);
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toMatchObject([
      { invoiceId: "inv-conflict", quoteId: "quote-1" },
    ]);
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)?.[0]?.paymentPendingAt).toBeTypeOf("number");
    // No balance read was attempted after the key conflict was detected.
    expect(provider.fetcherMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the open-invoice invariant in memory when storage has no invoice methods", async () => {
    const storage = {
      getApiKey: () => null,
    } as unknown as StorageAdapter;
    const { wallet, sendBolt11 } = setupWallet();
    sendBolt11.mockResolvedValueOnce(pendingMelt());
    const provider = queueFetch([invoiceFor("inv-memory"), pendingStatus()]);
    const fundingCoordinator = funding(wallet, storage, provider.fetcher);

    const first = await fundingCoordinator.fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });
    const second = await fundingCoordinator.fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(first).toMatchObject({ state: "pending", invoice: invoiceFor("inv-memory") });
    expect(second).toMatchObject({ state: "pending", invoice: invoiceFor("inv-memory") });
    expect(sendBolt11).toHaveBeenCalledTimes(1);
    expect(provider.calls.filter((call) => call.url.endsWith("/v2/lightning/invoice"))).toHaveLength(1);
  });

  it("refuses create with no provider call when a provider key is already stored", async () => {
    const storage = (await setupStorage()).storage;
    storage.setApiKey(baseUrl, "sk-existing");
    const { wallet, sendBolt11 } = setupWallet();
    const provider = queueFetch();
    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(result).toMatchObject({
      state: "unavailable",
      reason: "key-already-stored",
    });
    expect(provider.fetcherMock).not.toHaveBeenCalled();
    expect(sendBolt11).not.toHaveBeenCalled();
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
  });

  it("coalesces concurrent fund calls for the same baseUrl and purpose", async () => {
    const storage = (await setupStorage()).storage;
    const { wallet, sendBolt11 } = setupWallet();
    const provider = queueFetch([
      invoiceFor("inv-concurrent"),
      paidStatus("sk-concurrent"),
      { balance: 50_000, reserved: 0 },
    ]);
    const fundingCoordinator = funding(wallet, storage, provider.fetcher);

    const [first, second] = await Promise.all([
      fundingCoordinator.fund({ baseUrl, purpose: "create", amountSats: 100 }),
      fundingCoordinator.fund({ baseUrl, purpose: "create", amountSats: 100 }),
    ]);

    expect(first).toMatchObject({ state: "funded", invoice: invoiceFor("inv-concurrent") });
    expect(second).toBe(first);
    expect(sendBolt11).toHaveBeenCalledTimes(1);
    expect(provider.calls.filter((call) => call.url.endsWith("/v2/lightning/invoice"))).toHaveLength(1);
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
  });

  it("returns failed before any provider call when already aborted", async () => {
    const storage = (await setupStorage()).storage;
    const { wallet, sendBolt11 } = setupWallet();
    const provider = queueFetch();
    const controller = new AbortController();
    controller.abort();

    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
      signal: controller.signal,
    });

    expect(result).toMatchObject({ state: "failed" });
    expect(result.state === "failed" && result.reason).toContain("Aborted");
    expect(provider.fetcherMock).not.toHaveBeenCalled();
    expect(sendBolt11).not.toHaveBeenCalled();
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
  });

  it("does not dispatch a melt when aborted while checking a fresh invoice", async () => {
    const storage = (await setupStorage()).storage;
    const freshEntry: LightningInvoiceEntry = {
      baseUrl,
      purpose: "create",
      invoiceId: "inv-fresh-abort",
      bolt11: "lnbc-fresh-abort",
      amountSats: 100,
      paymentHash: "hash-fresh-abort",
      expiresAt: future,
      createdAt: 1,
    };
    storage.addLightningInvoice!(baseUrl, freshEntry);
    const { wallet, sendBolt11 } = setupWallet();
    const controller = new AbortController();
    const provider = queueFetch([
      () => {
        controller.abort();
        return new Response(JSON.stringify(pendingStatus()), { status: 200 });
      },
    ]);

    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
      signal: controller.signal,
    });

    expect(result).toMatchObject({
      state: "failed",
      reason: expect.stringContaining("Aborted"),
    });
    expect(sendBolt11).not.toHaveBeenCalled();
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
  });

  it.each(["creation", "flush", "flush failure"])("discards the unsent top-up after cancellation or failure during %s", async (stage) => {
    const { storage, driver } = await setupStorage();
    storage.setApiKey(baseUrl, "sk-existing");
    const { wallet, sendBolt11 } = setupWallet();
    const controller = new AbortController();
    const provider = queueFetch([
      () => {
        if (stage === "creation") controller.abort();
        return new Response(JSON.stringify(invoiceFor("aborted")));
      },
      invoiceFor("retry"),
    ]);
    const flush = storage.flush!;
    if (stage !== "creation") {
      vi.spyOn(storage, "flush").mockImplementationOnce(async () => {
        await flush();
        if (stage === "flush failure") throw new Error("quota");
        controller.abort();
      });
    }
    const request = { baseUrl, purpose: "topup" as const, amountSats: 100 };
    const result = await funding(wallet, storage, provider.fetcher).fund({ ...request, signal: controller.signal });
    expect(result).toMatchObject({
      state: "failed",
      reason: expect.stringContaining(stage === "flush failure" ? "persist" : "Aborted"),
    });
    expect(sendBolt11).not.toHaveBeenCalled();
    const restarted = (await setupStorage(driver)).storage;
    expect(restarted.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
    sendBolt11.mockResolvedValueOnce(pendingMelt());
    expect(await funding(wallet, restarted, provider.fetcher).fund(request)).toMatchObject({ state: "pending" });
    expect(sendBolt11).toHaveBeenCalledOnce();
    expect(sendBolt11).toHaveBeenCalledWith(bolt11Fixture("retry"), expect.objectContaining({ expectedAmountSats: 100 }));
  });

  it("prioritizes an unresolved melt without discarding unchecked legacy records", async () => {
    const storage = (await setupStorage()).storage;
    storage.addLightningInvoice!(baseUrl, {
      baseUrl,
      purpose: "create",
      invoiceId: "inv-pending-melt",
      bolt11: "lnbc-pending-melt",
      amountSats: 100,
      paymentHash: "hash-pending-melt",
      expiresAt: future,
      createdAt: 1,
      paymentPendingAt: Date.now(),
    });
    storage.addLightningInvoice!(baseUrl, {
      baseUrl,
      purpose: "create",
      invoiceId: "inv-stale-fresh",
      bolt11: "lnbc-stale-fresh",
      amountSats: 100,
      paymentHash: "hash-stale-fresh",
      expiresAt: future,
      createdAt: 2,
    });
    const { wallet, sendBolt11 } = setupWallet();
    const provider = queueFetch([pendingStatus()]);

    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(result).toMatchObject({
      state: "pending",
      invoice: invoiceFor("inv-pending-melt", {
        bolt11: "lnbc-pending-melt",
        payment_hash: "hash-pending-melt",
      }),
    });
    expect(sendBolt11).not.toHaveBeenCalled();
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toMatchObject([
      { invoiceId: "inv-pending-melt" },
      { invoiceId: "inv-stale-fresh" },
    ]);
  });

  it("fails create settlement and keeps the record when a paid status has no api_key", async () => {
    const storage = (await setupStorage()).storage;
    const { wallet } = setupWallet();
    const provider = queueFetch([
      invoiceFor("inv-no-key"),
      paidStatus(null),
    ]);
    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(result).toMatchObject({
      state: "failed",
      invoice: invoiceFor("inv-no-key"),
      recoverable: true,
    });
    expect(result.state === "failed" && result.reason).toContain("provider API key");
    expect(storage.getApiKey(baseUrl)).toBeNull();
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toMatchObject([
      { invoiceId: "inv-no-key", quoteId: "quote-1" },
    ]);
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)?.[0]?.paymentPendingAt).toBeTypeOf("number");
    // No balance refresh is attempted without a key.
    expect(provider.fetcherMock).toHaveBeenCalledTimes(2);
  });

  it("does not melt a fresh top-up invoice after the target key is removed", async () => {
    const storage = (await setupStorage()).storage;
    storage.addLightningInvoice!(baseUrl, {
      baseUrl,
      purpose: "topup",
      invoiceId: "inv-old-key",
      bolt11: "lnbc-old-key",
      amountSats: 100,
      paymentHash: "hash-old-key",
      expiresAt: future,
      createdAt: 1,
      targetKeyFingerprint: fingerprint("sk-old"),
    });
    const { wallet, sendBolt11 } = setupWallet();
    const provider = queueFetch([pendingStatus()]);
    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "topup",
      amountSats: 100,
    });

    expect(result).toMatchObject({ state: "unavailable", reason: "no-stored-key" });
    expect(sendBolt11).not.toHaveBeenCalled();
    // The stale record is dropped rather than kept for an absent key.
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
  });

  it("drops a fresh top-up invoice when the key is replaced during the status call", async () => {
    const storage = (await setupStorage()).storage;
    storage.setApiKey(baseUrl, "sk-old");
    storage.addLightningInvoice!(baseUrl, {
      baseUrl,
      purpose: "topup",
      invoiceId: "inv-race",
      bolt11: "lnbc-race",
      amountSats: 100,
      paymentHash: "hash-race",
      expiresAt: future,
      createdAt: 1,
      targetKeyFingerprint: fingerprint("sk-old"),
    });
    const { wallet, sendBolt11 } = setupWallet();
    const provider = queueFetch([
      () => {
        storage.replaceApiKey?.(baseUrl, "sk-new");
        return new Response(JSON.stringify(pendingStatus()), { status: 200 });
      },
      invoiceFor("inv-for-new"),
      paidStatus(null),
      { balance: 100_000, reserved: 0 },
    ]);
    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "topup",
      amountSats: 100,
    });

    expect(result).toMatchObject({ state: "funded", invoice: invoiceFor("inv-for-new") });
    expect(sendBolt11).toHaveBeenCalledWith(bolt11Fixture("inv-for-new"), {
      mintUrl,
      maxFee: undefined,
      expectedAmountSats: 100,
    });
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
  });

  it("creates a new invoice when a fresh top-up record belongs to a different key", async () => {
    const storage = (await setupStorage()).storage;
    storage.setApiKey(baseUrl, "sk-new");
    storage.addLightningInvoice!(baseUrl, {
      baseUrl,
      purpose: "topup",
      invoiceId: "inv-old",
      bolt11: "lnbc-old",
      amountSats: 100,
      paymentHash: "hash-old",
      expiresAt: future,
      createdAt: 1,
      targetKeyFingerprint: fingerprint("sk-old"),
    });
    const { wallet, sendBolt11 } = setupWallet();
    const provider = queueFetch([
      pendingStatus(),
      invoiceFor("inv-new"),
      paidStatus(null),
      { balance: 100_000, reserved: 0 },
    ]);
    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "topup",
      amountSats: 100,
    });

    expect(result).toMatchObject({ state: "funded", invoice: invoiceFor("inv-new") });
    expect(sendBolt11).toHaveBeenCalledWith(bolt11Fixture("inv-new"), {
      mintUrl,
      maxFee: undefined,
      expectedAmountSats: 100,
    });
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toEqual([]);
  });

  it("does not report funded after a top-up melt credits a replaced key", async () => {
    const storage = (await setupStorage()).storage;
    storage.setApiKey(baseUrl, "sk-old");
    const { wallet, sendBolt11 } = setupWallet();
    sendBolt11.mockImplementationOnce(async () => {
      storage.replaceApiKey?.(baseUrl, "sk-new");
      return paidMelt();
    });
    const provider = queueFetch([
      invoiceFor("inv-old-key"),
      paidStatus(null),
    ]);
    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "topup",
      amountSats: 100,
    });

    expect(result).toMatchObject({ state: "failed", recoverable: true });
    expect(result.state === "failed" && result.reason).toContain("different provider key");
    expect(storage.getApiKey(baseUrl)?.key).toBe("sk-new");
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toMatchObject([
      { invoiceId: "inv-old-key", paymentPendingAt: expect.any(Number) },
    ]);
  });

  it("keeps the invoice record and fails when persisting the new create key rejects", async () => {
    const disk = createMemoryDriver();
    let failFlush = false;
    const driver = {
      ...disk,
      setItem: async (key: string, value: unknown) => {
        if (failFlush && key === "api_keys") throw new Error("quota");
        await disk.setItem(key, value as never);
      },
    };
    const { store, hydrate } = createSdkStore({ driver });
    await hydrate;
    const storage = createStorageAdapterFromStore(store);
    const { wallet } = setupWallet();
    const provider = queueFetch([
      invoiceFor("inv-key-fail"),
      paidStatus("sk-new"),
      { balance: 50_000, reserved: 0 },
    ]);
    const sendBolt11 = vi.fn(async () => {
      // Fail writes when settlement stores the new key; the store's flush()
      // retries and rejects, so the invoice record must stay.
      failFlush = true;
      return paidMelt();
    });
    wallet.sendBolt11 = sendBolt11;
    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(result).toMatchObject({ state: "failed", recoverable: true });
    expect(result.state === "failed" && result.reason).toContain("persist");
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toMatchObject([
      { invoiceId: "inv-key-fail" },
    ]);
  });

  it("returns failed for an already-aborted joiner without waiting on the shared run", async () => {
    const storage = (await setupStorage()).storage;
    const { wallet } = setupWallet();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const sendBolt11 = vi.fn(async () => {
      await gate;
      return paidMelt();
    });
    wallet.sendBolt11 = sendBolt11;
    const coordinator = funding(wallet, storage, queueFetch([
      invoiceFor("inv-shared"),
      paidStatus("sk-shared"),
      { balance: 50_000, reserved: 0 },
    ]).fetcher);
    const controller = new AbortController();
    controller.abort();

    const first = coordinator.fund({ baseUrl, purpose: "create", amountSats: 100 });
    const second = await coordinator.fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
      signal: controller.signal,
    });
    expect(second).toMatchObject({ state: "failed" });
    expect(second.state === "failed" && second.reason).toContain("Aborted");
    release();
    await expect(first).resolves.toMatchObject({ state: "funded" });
    expect(sendBolt11).toHaveBeenCalledTimes(1);
  });

  it("treats an unknown provider status as a recoverable failure and does not melt", async () => {
    const storage = (await setupStorage()).storage;
    storage.addLightningInvoice!(baseUrl, {
      baseUrl,
      purpose: "create",
      invoiceId: "inv-weird",
      bolt11: "lnbc-weird",
      amountSats: 100,
      paymentHash: "hash-weird",
      expiresAt: future,
      createdAt: 1,
    });
    const { wallet, sendBolt11 } = setupWallet();
    const provider = queueFetch([
      pendingStatus({ status: "reconciliation_required" }),
    ]);
    const result = await funding(wallet, storage, provider.fetcher).fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(result).toMatchObject({ state: "failed", recoverable: true });
    expect(sendBolt11).not.toHaveBeenCalled();
    expect(storage.getLightningInvoicesForBaseUrl?.(baseUrl)).toMatchObject([
      { invoiceId: "inv-weird" },
    ]);
  });

  it("recovers a lost status response through recoverInvoice", async () => {
    const storage = (await setupStorage()).storage;
    const { wallet, sendBolt11 } = setupWallet();
    sendBolt11.mockResolvedValueOnce(pendingMelt());
    const provider = queueFetch([invoiceFor("inv-recover")]);
    const fundingCoordinator = funding(wallet, storage, provider.fetcher);
    await fundingCoordinator.fund({ baseUrl, purpose: "create", amountSats: 100 });

    provider.enqueue(
      new Response(JSON.stringify({ detail: "gone" }), { status: 500 }),
      paidStatus("sk-recovered"),
      { balance: 40_000, reserved: 0 },
    );
    const result = await fundingCoordinator.fund({
      baseUrl,
      purpose: "create",
      amountSats: 100,
    });

    expect(result).toMatchObject({ state: "funded" });
    expect(provider.calls.at(-2)).toMatchObject({
      url: `${baseUrl}v2/lightning/recover`,
      method: "POST",
      body: { bolt11: bolt11Fixture("inv-recover") },
    });
    expect(sendBolt11).toHaveBeenCalledTimes(1);
    expect(storage.getApiKey(baseUrl)?.key).toBe("sk-recovered");
  });
});
