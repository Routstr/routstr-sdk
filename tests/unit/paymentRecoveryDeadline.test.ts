import { afterEach, describe, expect, it, vi } from "vitest";
import { CashuSpender } from "../../wallet/CashuSpender";
import { RoutstrClient } from "../../client/RoutstrClient";
import { SDK_STORAGE_KEYS, createMemoryDriver, createSdkStore } from "../../storage";
import { createStorageAdapterFromStore } from "../../storage/store";
import type { RecoveryCredential, WalletAdapter, StorageAdapter } from "../../wallet/interfaces";

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
const baseUrl = "https://provider.example/";
const xcashu: RecoveryCredential = { mode: "xcashu", baseUrl, token: "cashu-original" };
const bootstrap: RecoveryCredential = { mode: "apikeys", baseUrl, token: "cashu-bootstrap" };
const success = { success: true, amount: 7, unit: "sat" as const };
const transient = { success: false, amount: 7, unit: "sat" as const, message: "mint unavailable" };

function setup() {
  let cached: any[] = [];
  const late = gate<any>();
  const receiveToken = vi.fn(() => late.promise);
  const storage = {
    getCachedReceiveTokens: () => cached,
    setCachedReceiveTokens: (value: any[]) => { cached = value; },
    flush: vi.fn(async () => {}),
    removeXcashuToken: vi.fn(),
  } as unknown as StorageAdapter;
  const wallet = { receiveToken } as unknown as WalletAdapter;
  const spender = new CashuSpender(wallet, storage);
  return { spender, storage, late, receiveToken };
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("payment recovery foreground deadline", () => {
  it("bounds a hung receive, preserves its token, deduplicates retries and settles late", async () => {
    vi.useFakeTimers();
    const ctx = setup();
    const result = ctx.spender.receiveTokenForRecovery("cashu-test", undefined, xcashu);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toMatchObject({ success: false, message: expect.stringContaining("timed out") });
    expect(ctx.storage.getCachedReceiveTokens()).toHaveLength(1);
    await ctx.spender.recoverCachedReceiveTokens();
    expect(ctx.receiveToken).toHaveBeenCalledTimes(1);
    const retry = ctx.spender.receiveTokenForRecovery("cashu-test");
    ctx.late.resolve({ success: true, amount: 7, unit: "sat" });
    expect(await retry).toMatchObject({ success: true });
    expect(ctx.storage.removeXcashuToken).toHaveBeenCalledExactlyOnceWith(baseUrl, xcashu.token);
    expect(ctx.storage.getCachedReceiveTokens()).toEqual([]);
    expect(ctx.receiveToken).toHaveBeenCalledTimes(1);
  });

  it("stops awaiting on abort but observes late settlement", async () => {
    const ctx = setup();
    const controller = new AbortController();
    const result = ctx.spender.receiveTokenForRecovery("cashu-test", controller.signal, xcashu);
    await vi.waitFor(() => expect(ctx.receiveToken).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(ctx.storage.getCachedReceiveTokens()).toHaveLength(1);
    ctx.late.resolve({ success: true, amount: 7, unit: "sat" });
    await vi.waitFor(() => expect(ctx.storage.removeXcashuToken).toHaveBeenCalledExactlyOnceWith(baseUrl, xcashu.token));
    expect(ctx.storage.getCachedReceiveTokens()).toEqual([]);
  });

  it("does not start recovery for an already aborted request", async () => {
    const ctx = setup();
    const controller = new AbortController(); controller.abort();
    await expect(ctx.spender.receiveTokenForRecovery("cashu-test", controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(ctx.receiveToken).not.toHaveBeenCalled();
  });

  it("shares a receive already started by cached recovery", async () => {
    const ctx = setup();
    ctx.spender.cacheReceiveToken("cashu-test");
    const background = ctx.spender.recoverCachedReceiveTokens();
    const foreground = ctx.spender.receiveTokenForRecovery("cashu-test");
    await vi.waitFor(() => expect(ctx.receiveToken).toHaveBeenCalledTimes(1));
    ctx.late.resolve({ success: true, amount: 7, unit: "sat" });
    await background; await foreground;
    expect(ctx.receiveToken).toHaveBeenCalledTimes(1);
    expect(ctx.storage.getCachedReceiveTokens()).toEqual([]);
  });

  it("keeps shared recovery alive when its first caller aborts during the flush", async () => {
    const ctx = setup();
    const flush = gate<void>();
    vi.mocked(ctx.storage.flush!).mockImplementationOnce(() => flush.promise);
    const controller = new AbortController();
    const first = ctx.spender.receiveTokenForRecovery("cashu-test", controller.signal);
    const second = ctx.spender.receiveTokenForRecovery("cashu-test");
    await Promise.resolve();
    expect(ctx.receiveToken).not.toHaveBeenCalled();
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    flush.resolve();
    ctx.late.resolve(success);
    await expect(second).resolves.toMatchObject({ success: true });
    expect(ctx.receiveToken).toHaveBeenCalledTimes(1);
  });

  it.each(["cashu-refund", xcashu.token])("cleans up the original IOU when a cached retry succeeds after restart (%s)", async (refund) => {
    const driver = createMemoryDriver({});
    const initial = createSdkStore({ driver });
    await initial.hydrate;
    const storage = createStorageAdapterFromStore(initial.store);
    storage.addXcashuToken(baseUrl, xcashu.token);
    storage.addXcashuToken(baseUrl, "cashu-other");
    const receiveToken = vi.fn().mockResolvedValueOnce(transient).mockResolvedValueOnce(success);
    const wallet = { receiveToken } as unknown as WalletAdapter;
    const spender = new CashuSpender(wallet, storage);
    await expect(spender.receiveTokenForRecovery(refund, undefined, xcashu)).resolves.toEqual(transient);
    expect(storage.getCachedReceiveTokens()).toMatchObject([{ token: refund, cleanup: [xcashu] }]);

    const reloaded = createSdkStore({ driver });
    await reloaded.hydrate;
    const reloadedStorage = createStorageAdapterFromStore(reloaded.store);
    const restarted = new CashuSpender(wallet, reloadedStorage);
    await expect(restarted.recoverCachedReceiveTokens()).resolves.toEqual([{ token: refund, success: true }]);
    expect(reloadedStorage.getCachedReceiveTokens()).toEqual([]);
    await reloadedStorage.flush!();
    const settled = createSdkStore({ driver });
    await settled.hydrate;
    const settledStorage = createStorageAdapterFromStore(settled.store);
    expect(settledStorage.getCachedReceiveTokens()).toEqual([]);
    expect(settledStorage.getXcashuTokensForBaseUrl(baseUrl).map(entry => entry.token)).toEqual(["cashu-other"]);
  });

  it.each([false, true])("cleans up a recovered bootstrap only if it is current (replacement=%s)", async (replaced) => {
    const { store, hydrate } = createSdkStore({ driver: createMemoryDriver({}) });
    await hydrate;
    const storage = createStorageAdapterFromStore(store);
    storage.setApiKey(baseUrl, bootstrap.token);
    const receiveToken = vi.fn().mockResolvedValueOnce(transient).mockResolvedValueOnce(success);
    const spender = new CashuSpender({ receiveToken } as unknown as WalletAdapter, storage);
    await spender.receiveTokenForRecovery(bootstrap.token, undefined, bootstrap);
    if (replaced) {
      storage.removeApiKey(baseUrl);
      storage.setApiKey(baseUrl, "canonical-new");
    }
    await spender.recoverCachedReceiveTokens();
    expect(storage.getApiKey(baseUrl)?.key).toBe(replaced ? "canonical-new" : undefined);
    expect(storage.getCachedReceiveTokens()).toEqual([]);
  });

  it("retries a failed credential write after restart without redeeming twice", async () => {
    const disk = createMemoryDriver({});
    let rejectRemoval = false;
    const driver = {
      ...disk,
      async setItem<T>(key: string, data: T) {
        if (rejectRemoval && key === SDK_STORAGE_KEYS.XCASHU_TOKENS) throw new Error("credential write failed");
        return disk.setItem(key, data);
      },
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const initial = createSdkStore({ driver });
    await initial.hydrate;
    const storage = createStorageAdapterFromStore(initial.store);
    storage.addXcashuToken(baseUrl, xcashu.token);
    const receiveToken = vi.fn(async () => {
      rejectRemoval = true;
      return success;
    });
    const wallet = { receiveToken } as unknown as WalletAdapter;
    const spender = new CashuSpender(wallet, storage);
    await expect(spender.receiveTokenForRecovery(xcashu.token, undefined, xcashu)).rejects.toThrow("credential write failed");

    rejectRemoval = false;
    const reloaded = createSdkStore({ driver });
    await reloaded.hydrate;
    const reloadedStorage = createStorageAdapterFromStore(reloaded.store);
    expect(reloadedStorage.getXcashuTokensForBaseUrl(baseUrl)).toHaveLength(1);
    expect(reloadedStorage.getCachedReceiveTokens()).toMatchObject([{ token: xcashu.token, received: true }]);
    await expect(new CashuSpender(wallet, reloadedStorage).recoverCachedReceiveTokens()).resolves.toEqual([
      { token: xcashu.token, success: true },
    ]);
    expect(receiveToken).toHaveBeenCalledOnce();
    expect(reloadedStorage.getXcashuTokensForBaseUrl(baseUrl)).toEqual([]);
    expect(reloadedStorage.getCachedReceiveTokens()).toEqual([]);
  });

  it.each(["cashu-refund", xcashu.token])("only removes the IOU for known spent refund proofs (%s)", async (token) => {
    const ctx = setup();
    ctx.receiveToken.mockResolvedValueOnce({ ...transient, message: "Proofs already spent" });
    ctx.spender.cacheReceiveToken(token, xcashu);
    await ctx.spender.recoverCachedReceiveTokens();
    expect(ctx.storage.removeXcashuToken).toHaveBeenCalledTimes(token === xcashu.token ? 0 : 1);
    expect(ctx.storage.getCachedReceiveTokens()).toEqual([]);
  });

  it("prunes conclusive malformed-token errors but retains ambiguous mint errors", async () => {
    const ctx = setup();
    ctx.receiveToken.mockResolvedValueOnce({ ...transient, message: "Invalid token" });
    await ctx.spender.receiveTokenForRecovery("cashu-invalid");
    expect(ctx.storage.getCachedReceiveTokens()).toEqual([]);
    ctx.receiveToken.mockResolvedValueOnce(transient);
    await ctx.spender.receiveTokenForRecovery("cashu-unknown");
    expect(ctx.storage.getCachedReceiveTokens()).toMatchObject([{ token: "cashu-unknown" }]);
    ctx.receiveToken.mockResolvedValueOnce({ ...transient, message: "Invalid token: missing proofs" });
    await ctx.spender.recoverCachedReceiveTokens();
    expect(ctx.storage.getCachedReceiveTokens()).toEqual([]);
  });

  it("error handling stops before funding or dispatch when aborted", async () => {
    const controller = new AbortController(); controller.abort();
    const spend = vi.fn();
    const dispatch = vi.fn();
    const client = Object.create(RoutstrClient.prototype);
    client._spendToken = spend;
    client._makeRequest = dispatch;
    await expect(client._handleErrorResponse({ signal: controller.signal }, "cashu-test", -1)).rejects.toMatchObject({ name: "AbortError" });
    expect(spend).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("does not fund or dispatch when a pending bootstrap receive is aborted", async () => {
    const ctx = setup();
    const client = Object.create(RoutstrClient.prototype) as any;
    client.cashuSpender = ctx.spender;
    client.storageAdapter = ctx.storage;
    client._log = () => {};
    const spend = vi.fn();
    const dispatch = vi.fn();
    client._spendToken = spend;
    client._makeRequest = dispatch;
    const controller = new AbortController();
    const params = {
      signal: controller.signal,
      baseUrl,
      token: "cashu-bootstrap",
      mintUrl: "https://mint.example",
      path: "/v1/chat/completions",
      method: "POST",
      body: {},
      headers: {},
      baseHeaders: {},
    };

    const pending = client._handleErrorResponse(
      params,
      "cashu-bootstrap",
      500,
      "req-abort-during-recovery",
      "{}",
      0
    );
    await vi.waitFor(() => expect(ctx.receiveToken).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(spend).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    // The proofs stay cached for a later sweep; the abort did not discard them.
    expect(ctx.storage.getCachedReceiveTokens()).toHaveLength(1);
  });

  it("keeps a timed-out bootstrap receive pending and fails over without a mint retry", async () => {
    vi.useFakeTimers();
    const ctx = setup();
    const nextUrl = "https://next.example/";
    const mint = "https://mint.example";
    const model = {
      id: "gpt-4o-mini",
      name: "GPT-4o Mini",
      sats_pricing: { prompt: 1, completion: 1, max_cost: 100 },
    } as any;
    const client = Object.create(RoutstrClient.prototype) as any;
    client.cashuSpender = ctx.spender;
    client.storageAdapter = ctx.storage;
    client.walletAdapter = {
      getBalances: async () => ({ [mint]: 1000 }),
      getMintUnits: () => ({}),
      getActiveMintUrl: () => mint,
    };
    client.discoveryAdapter = { getModelIdMappings: () => undefined };
    client._log = () => {};
    client.providerManager = {
      markFailed: vi.fn(),
      findNextBestProvider: vi.fn(() => nextUrl),
      getModelForProvider: vi.fn(async () => model),
      getRequiredSatsForModel: vi.fn(() => 100),
      getModelPathProviderRanking: vi.fn(async () => []),
    };
    const spend = vi.fn(async () => ({
      token: "cashu-fresh",
      tokenBalance: 100,
      tokenBalanceUnit: "sat",
      tokenBalanceUnknown: false,
    }));
    const dispatch = vi.fn(async () => new Response("ok", { status: 200 }));
    client._spendToken = spend;
    client._makeRequest = dispatch;
    client._withAuthAndTinfoilHeaders = () => ({});
    const params = {
      baseUrl,
      token: "cashu-bootstrap",
      mintUrl: mint,
      path: "/v1/chat/completions",
      method: "POST",
      body: {},
      headers: {},
      baseHeaders: {},
      requiredSats: 100,
      selectedModel: model,
    };

    const pending = client._handleErrorResponse(
      params,
      "cashu-bootstrap",
      500,
      "req-timeout-recovery",
      "{}",
      0
    );
    await vi.advanceTimersByTimeAsync(10_000);
    const response = await pending;

    expect(response.status).toBe(200);
    // No same-provider mint retry: every spend omits the exclusion list.
    for (const [options] of spend.mock.calls) {
      expect((options as any).excludeMints).toBeUndefined();
    }
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0][0].baseUrl).toBe(nextUrl);
    // Recovery remains pending rather than being discarded on timeout.
    expect(ctx.storage.getCachedReceiveTokens()).toHaveLength(1);
  });
});
