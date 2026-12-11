import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ambientProviderFetch,
  guardedProviderFetch,
  ProviderDeadlineError,
  ProviderPrewriteError,
  type ProviderFetch,
} from "../../client/ProviderFetch";
import {
  createMemoryDriver,
  createSdkStore,
  createStorageAdapterFromStore,
  SDK_STORAGE_KEYS,
} from "../../storage";
import { BalanceManager, ProviderTopUpUnresolvedError } from "../../wallet/BalanceManager";
import { CashuSpender } from "../../wallet/CashuSpender";
import type { WalletAdapter } from "../../wallet/interfaces";

const BASE = "https://provider.example/prefix";
const MINT = "https://mint.example";
const KEY = "sk-key";
const TOPUP = "cashu-topup";
const TOPUP_OPTIONS = { mintUrl: MINT, baseUrl: BASE, token: KEY, amount: 10 };
const REFUND_OPTIONS = { mintUrl: MINT, baseUrl: BASE, apiKey: KEY, forceRefund: true };

async function fixture(fetchImpl: ProviderFetch, recovered = true) {
  const driver = createMemoryDriver();
  const sdk = createSdkStore({ driver });
  await sdk.hydrate;
  const storage = createStorageAdapterFromStore(sdk.store);
  const viewOnDisk = async () => {
    const reloaded = createSdkStore({ driver });
    await reloaded.hydrate;
    return createStorageAdapterFromStore(reloaded.store);
  };
  const wallet: WalletAdapter = {
    getBalances: async () => ({ [MINT]: 100 }),
    getMintUnits: () => ({ [MINT]: "sat" }),
    getActiveMintUrl: () => MINT,
    sendToken: vi.fn(async () => TOPUP),
    receiveToken: vi.fn(async () => ({ success: recovered, amount: 10, unit: "sat" as const })),
  };
  storage.setApiKey(BASE, KEY);
  const manager = new BalanceManager(wallet, storage, undefined, undefined, undefined, () => fetchImpl);
  return { manager, storage, wallet, viewOnDisk, store: sdk.store, driver };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("sensitive provider fetch dispatch", () => {
  it("does not let ambient fetch replay a POST to a configured origin", async () => {
    const initial = "https://ordinary.example/v1/chat/completions";
    const target = BASE + "/v1/chat/completions";
    const native = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init).toMatchObject({ redirect: "manual", method: "POST", body: "prompt" });
      return new Response(null, { status: 307, headers: { location: target } });
    });
    vi.stubGlobal("fetch", native);
    const response = await ambientProviderFetch(initial)(initial, { method: "POST", body: "prompt", redirect: "follow" });
    expect(response.status).toBe(307);
    expect(native).toHaveBeenCalledOnce();
    expect(native.mock.calls[0][0]).toBe(initial);
  });

  it("rejects a mismatched final origin even if the transport resolver would allow it", async () => {
    const dispatch = vi.fn(async () => new Response());
    const send = guardedProviderFetch(BASE, dispatch);
    await expect(send(new Request("https://provider.examplev1/wallet/info"))).rejects.toBeInstanceOf(ProviderPrewriteError);
    await expect(send("https://bob:secret@provider.example/v1/wallet/info")).rejects.toBeInstanceOf(ProviderPrewriteError);
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe("wallet provider transport", () => {
  it("uses the resolver for bootstrap info, top-up, canonical refund and delegated legacy claims", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/info")) return Response.json({ balance: 1000, api_key: KEY });
      if (path.endsWith("/topup")) return Response.json({}, { headers: { "x-routstr-request-id": "topup-id" } });
      return Response.json({ token: "cashu-refunded" });
    });
    const { manager, storage, wallet } = await fixture(fetchImpl);
    const ambient = vi.fn(() => { throw new Error("unexpected ambient fetch"); });
    vi.stubGlobal("fetch", ambient);

    await expect(manager.getTokenBalance("cashu-bootstrap", BASE)).resolves.toMatchObject({ apiKey: KEY, amount: 1000 });
    await expect(manager.topUp(TOPUP_OPTIONS)).resolves.toMatchObject({ success: true, requestId: "topup-id" });
    const spender = new CashuSpender(wallet, storage, undefined, manager);
    storage.addXcashuToken(BASE, "cashu-legacy");
    await expect(spender.refundXcashuTokens(MINT)).resolves.toMatchObject([{ success: true }]);
    // Use an independent wallet to avoid the genuine top-up/refund cooldown.
    const next = new BalanceManager({ ...wallet }, storage, undefined, undefined, undefined, () => fetchImpl);
    await expect(next.refundApiKey(REFUND_OPTIONS)).resolves.toMatchObject({ success: true });

    const calls = fetchImpl.mock.calls;
    expect(calls.map(([url]) => url)).toEqual([
      `${BASE}/v1/wallet/info`, `${BASE}/v1/wallet/topup`,
      `${BASE}/v1/wallet/refund`, `${BASE}/v1/wallet/refund`,
    ]);
    expect(new Headers(calls[0][1]?.headers).get("authorization")).toBe("Bearer cashu-bootstrap");
    expect(JSON.parse(calls[1][1]?.body as string)).toEqual({ cashu_token: TOPUP });
    expect(new Headers(calls[2][1]?.headers).get("x-cashu")).toBe("cashu-legacy");
    expect(new Headers(calls[3][1]?.headers).get("authorization")).toBe(`Bearer ${KEY}`);
    expect(ambient).not.toHaveBeenCalled();
  });

  it("surfaces a typed balance failure rather than an unknown/invalid balance", async () => {
    const error = new ProviderPrewriteError("appraisal rejected");
    const { manager, storage, wallet } = await fixture(async () => { throw error; });
    storage.replaceApiKey!(BASE, "cashu-bootstrap");
    await expect(manager.getTokenBalance("cashu-bootstrap", BASE)).rejects.toBe(error);
    expect(storage.getApiKey(BASE)?.key).toBe("cashu-bootstrap");
    await expect(manager.ensureBalance({
      ...TOPUP_OPTIONS, requiredSats: 10, targetSats: 10, minimumDeposit: 1, minimumFraction: 0,
    })).rejects.toBe(error);
    expect(wallet.sendToken).not.toHaveBeenCalled();
  });

  it.each([false, true])("a pre-write top-up failure tries local recovery before bubbling the typed error (recovered=%s)", async (recovered) => {
    const error = new ProviderPrewriteError("appraisal rejected");
    const { manager, storage, wallet, viewOnDisk } = await fixture(async () => {
      expect((await viewOnDisk()).getXcashuTokensForBaseUrl(BASE).map(row => row.token)).toEqual([TOPUP]);
      throw error;
    }, recovered);
    await expect(manager.topUp(TOPUP_OPTIONS)).rejects.toBe(error);
    expect(wallet.sendToken).toHaveBeenCalledOnce();
    expect(wallet.receiveToken).toHaveBeenCalledWith(TOPUP);
    await storage.flush!();
    expect((await viewOnDisk()).getXcashuTokensForBaseUrl(BASE).map(row => row.token)).toEqual(recovered ? [] : [TOPUP]);
    if (!recovered) {
      const restarted = await viewOnDisk();
      expect(restarted.getXcashuTokensForBaseUrl(BASE)).toMatchObject([{ token: TOPUP, topUpState: "unsent" }]);
      const provider = vi.fn(async () => { throw error; });
      const next = new BalanceManager(wallet, restarted, undefined, undefined, undefined, () => provider);
      expect(() => next.assertNoUnresolvedTopUp(BASE)).not.toThrow();
      vi.mocked(wallet.receiveToken).mockResolvedValueOnce({ success: true, amount: 10, unit: "sat" });
      await expect(new CashuSpender(wallet, restarted, undefined, next).refundXcashuTokens(MINT)).resolves.toMatchObject([{ success: true }]);
      expect(provider).not.toHaveBeenCalled();
      expect((await viewOnDisk()).getXcashuTokensForBaseUrl(BASE)).toEqual([]);
    }

  });

  it.each([false, true])("rolls back only a new refund marker after pre-write failure (preexisting=%s)", async (preexisting) => {
    const error = new ProviderPrewriteError("appraisal rejected");
    const { manager, viewOnDisk } = await fixture(async () => {
      expect((await viewOnDisk()).getApiKey(BASE)?.refundPendingAt).toBeDefined();
      throw error;
    });
    if (preexisting) manager.markApiKeyRefundPending(BASE, KEY);
    await expect(manager.refundApiKey(REFUND_OPTIONS)).rejects.toBe(error);
    expect(manager.isApiKeyRefundPending(BASE, KEY)).toBe(preexisting);
    expect((await viewOnDisk()).getApiKey(BASE)?.refundPendingAt !== undefined).toBe(preexisting);
  });

  it("does not clear quarantine when a concurrent claimant may have sent its request", async () => {
    let block!: () => void;
    const wait = new Promise<void>(resolve => { block = resolve; });
    let dispatch!: () => void;
    const dispatched = new Promise<void>(resolve => { dispatch = resolve; });
    const error = new ProviderPrewriteError("appraisal rejected");
    const t = await fixture(async () => {
      dispatch();
      await wait;
      throw new Error("lost refund response");
    });
    const peer = new BalanceManager(t.wallet, t.storage, undefined, undefined, undefined,
      () => async () => { throw error; });
    const ambiguous = t.manager.refundApiKey(REFUND_OPTIONS);
    await dispatched;
    const waiting = expect(peer.refundApiKey(REFUND_OPTIONS)).rejects.toBe(error);
    expect(peer.isApiKeyRefundPending(BASE, KEY)).toBe(true);
    block();
    await expect(ambiguous).resolves.toMatchObject({ success: false });
    await waiting;
    expect((await t.viewOnDisk()).getApiKey(BASE)?.refundPendingAt).toBeDefined();
  });

  it("does not merge an attested top-up into another manager's ambient deposit", async () => {
    const error = new ProviderPrewriteError("appraisal rejected");
    const attested = vi.fn(async () => { throw error; });
    const { manager, wallet, storage } = await fixture(attested);
    const ambientFetch = vi.fn(async () => Response.json({}));
    const ambient = new BalanceManager(wallet, storage, undefined, undefined, undefined, () => ambientFetch);
    // Schedule both before the first queue entry gets its turn.
    const paid = ambient.topUp(TOPUP_OPTIONS);
    const blocked = manager.topUp(TOPUP_OPTIONS);
    await expect(paid).resolves.toMatchObject({ success: true, toppedUpAmount: TOPUP_OPTIONS.amount });
    await expect(blocked).rejects.toBe(error);
    expect(ambientFetch).toHaveBeenCalledOnce();
    expect(attested).toHaveBeenCalledOnce();
  });

  it.each(["Error", "ProviderPrewriteError"])("durably blocks a second deposit after an ambiguous, unbranded %s", async name => {
    let notify!: () => void;
    let release!: () => void;
    const posted = new Promise<void>(resolve => { notify = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const provider = vi.fn(async () => {
      notify();
      await wait;
      throw Object.assign(new Error("lost reply after possible settlement"), { name });
    });
    const { manager, wallet, storage, viewOnDisk } = await fixture(provider, false);
    const first = manager.topUp(TOPUP_OPTIONS);
    await posted;
    const peer = new BalanceManager(wallet, storage, undefined, undefined, undefined, () => provider);
    const second = peer.topUp({ ...TOPUP_OPTIONS, token: "sk-replacement" });
    const pending = Promise.allSettled([first, second]);
    expect(wallet.sendToken).toHaveBeenCalledOnce();
    release();
    for (const outcome of await pending) {
      expect(outcome).toMatchObject({ status: "rejected", reason: expect.any(ProviderTopUpUnresolvedError) });
    }
    expect(wallet.sendToken).toHaveBeenCalledOnce();
    expect(provider).toHaveBeenCalledOnce();
    const restarted = await viewOnDisk();
    expect(restarted.getXcashuTokensForBaseUrl(BASE)).toMatchObject([{ token: TOPUP, topUpPending: true }]);
    const restartedManager = new BalanceManager(wallet, restarted, undefined, undefined, undefined, () => provider);
    await expect(restartedManager.topUp(TOPUP_OPTIONS)).rejects.toBeInstanceOf(ProviderTopUpUnresolvedError);
    expect(wallet.sendToken).toHaveBeenCalledOnce();

    const recovery = new CashuSpender(wallet, restarted, undefined, restartedManager);
    await expect(recovery.refundXcashuTokens(MINT)).resolves.toMatchObject([{ success: false }]);
    expect(provider).toHaveBeenCalledOnce(); // not a legacy X-Cashu claim
    expect(() => restartedManager.assertNoUnresolvedTopUp(BASE)).toThrow(ProviderTopUpUnresolvedError);
    vi.mocked(wallet.receiveToken).mockResolvedValueOnce({ success: true, amount: 10, unit: "sat" });
    await expect(recovery.refundXcashuTokens(MINT)).resolves.toMatchObject([{ success: true }]);
    await restarted.flush!();
    expect((await viewOnDisk()).getXcashuTokensForBaseUrl(BASE)).toEqual([]);
  });

  it("does not let a completed refund remove quarantine for a later dispatch", async () => {
    let firstEntered!: () => void, finishFirst!: () => void;
    const firstStarted = new Promise<void>(resolve => { firstEntered = resolve; });
    const firstWait = new Promise<void>(resolve => { finishFirst = resolve; });
    const t = await fixture(async () => {
      firstEntered();
      await firstWait;
      return Response.json({ detail: "Balance too small to refund" }, { status: 400 });
    });
    let secondEntered!: () => void, finishSecond!: () => void;
    const secondStarted = new Promise<void>(resolve => { secondEntered = resolve; });
    const secondWait = new Promise<void>(resolve => { finishSecond = resolve; });
    const nextFetch = vi.fn(async () => {
      secondEntered();
      await secondWait;
      throw new Error("lost claim response");
    });
    const peerStorage = createStorageAdapterFromStore(t.store);
    const peer = new BalanceManager({ ...t.wallet }, peerStorage, undefined, undefined, undefined, () => nextFetch);
    const first = t.manager.refundApiKey(REFUND_OPTIONS);
    await firstStarted;
    const second = peer.refundApiKey(REFUND_OPTIONS);
    expect(nextFetch).not.toHaveBeenCalled();
    finishFirst();
    await first;
    await secondStarted;
    expect(peer.isApiKeyRefundPending(BASE, KEY)).toBe(true);
    finishSecond();
    await second;
    expect(peer.isApiKeyRefundPending(BASE, KEY)).toBe(true);
  });

  it("re-reads an automatic deficit only after a preceding manual deposit settles", async () => {
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    let balance = 0;
    const reads = vi.fn(() => Response.json({ balance, api_key: KEY }));
    const t = await fixture(async (_url, init) => {
      if (!init?.body) return reads();
      entered();
      await wait;
      balance += 10_000;
      return Response.json({});
    });
    const manual = t.manager.topUp(TOPUP_OPTIONS);
    await started;
    const automatic = t.manager.ensureBalance({
      ...TOPUP_OPTIONS, requiredSats: 10, targetSats: 10, minimumDeposit: 1, minimumFraction: 0,
    });
    expect(reads).not.toHaveBeenCalled();
    release();
    await expect(manual).resolves.toMatchObject({ success: true });
    await expect(automatic).resolves.toMatchObject({ success: true, toppedUpAmount: 0 });
    expect(reads).toHaveBeenCalledOnce();
    expect(t.wallet.sendToken).toHaveBeenCalledOnce();
  });

  it.each([false, true])("flushes removal of a settled top-up before resolving (local recovery=%s)", async recovered => {
    const t = await fixture(async () => recovered ? new Response(null, { status: 502 }) : Response.json({}));
    await expect(t.manager.topUp(TOPUP_OPTIONS)).resolves.toMatchObject({ success: !recovered });
    expect((await t.viewOnDisk()).getXcashuTokensForBaseUrl(BASE)).toEqual([]);
  });

  it("does not retry payment or local recovery after settled-ledger cleanup fails", async () => {
    const post = vi.fn(async () => Response.json({}));
    const t = await fixture(post);
    const flush = t.storage.flush!.bind(t.storage);
    vi.spyOn(t.storage, "flush").mockImplementation(async () => {
      if (!t.storage.getXcashuTokensForBaseUrl(BASE).length) throw new Error("could not persist deletion");
      await flush();
    });
    await expect(t.manager.topUp(TOPUP_OPTIONS)).rejects.toBeInstanceOf(ProviderTopUpUnresolvedError);
    await expect(t.manager.topUp(TOPUP_OPTIONS)).rejects.toBeInstanceOf(ProviderTopUpUnresolvedError);
    expect(post).toHaveBeenCalledOnce();
    expect(t.wallet.sendToken).toHaveBeenCalledOnce();
    expect(t.wallet.receiveToken).not.toHaveBeenCalled();
    const restarted = await t.viewOnDisk();
    expect(restarted.getXcashuTokensForBaseUrl(BASE)).toMatchObject([{ topUpState: "settled_cleanup_pending" }]);
    const other = new BalanceManager(t.wallet, restarted, undefined, undefined, undefined, () => post);
    expect(() => other.assertNoUnresolvedTopUp(BASE)).toThrow(ProviderTopUpUnresolvedError);
    const spender = new CashuSpender(t.wallet, restarted, undefined, other);
    await expect(spender.refundXcashuTokens(MINT)).resolves.toMatchObject([{ success: true }]);
    expect(post).toHaveBeenCalledOnce();
    expect(t.wallet.receiveToken).not.toHaveBeenCalled();
    expect((await t.viewOnDisk()).getXcashuTokensForBaseUrl(BASE)).toEqual([]);
  });

  it("holds the settled cleanup barrier until deletion reaches storage", async () => {
    const provider = vi.fn(async () => Response.json({}));
    const t = await fixture(provider);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const flush = t.storage.flush!.bind(t.storage);
    vi.spyOn(t.storage, "flush").mockImplementation(async () => {
      if (!t.storage.getXcashuTokensForBaseUrl(BASE).length) {
        entered();
        await wait;
      }
      await flush();
    });
    const settling = t.manager.topUp(TOPUP_OPTIONS);
    await started;
    const peer = new BalanceManager({ ...t.wallet }, createStorageAdapterFromStore(t.store));
    try {
      expect(t.storage.getXcashuTokensForBaseUrl(BASE)).toEqual([]);
      expect(() => peer.assertNoUnresolvedTopUp(BASE)).toThrow(ProviderTopUpUnresolvedError);
    } finally {
      release();
    }
    await expect(settling).resolves.toMatchObject({ success: true });
    expect(() => peer.assertNoUnresolvedTopUp(BASE)).not.toThrow();
  });

  it.each([false, true])("sweeps pending top-ups with legacy adapter fallback (boolean setter=%s)", async oldSetter => {
    const provider = vi.fn(async () => { throw new Error("lost deposit response"); });
    const t = await fixture(provider, false);
    const { setXcashuTopUpState: _state, setXcashuTopUpPending, ...legacy } = t.storage;
    const storage = oldSetter ? { ...legacy, setXcashuTopUpPending } : legacy;
    const manager = new BalanceManager(t.wallet, storage, undefined, undefined, undefined, () => provider);
    await expect(manager.topUp(TOPUP_OPTIONS)).rejects.toBeInstanceOf(ProviderTopUpUnresolvedError);
    const spender = new CashuSpender(t.wallet, storage, undefined, manager);
    await expect(spender.refundXcashuTokens(MINT)).resolves.toMatchObject([{ success: false }]);
    expect(provider).toHaveBeenCalledOnce();
    expect(() => manager.assertNoUnresolvedTopUp(BASE)).toThrow(ProviderTopUpUnresolvedError);
    vi.mocked(t.wallet.receiveToken).mockResolvedValueOnce({ success: true, amount: 10, unit: "sat" });
    await expect(spender.refundXcashuTokens(MINT)).resolves.toMatchObject([{ success: true }]);
    expect(() => manager.assertNoUnresolvedTopUp(BASE)).not.toThrow();
    expect(provider).toHaveBeenCalledOnce();
  });

  it.each([false, true])("releases the live funding block after operator reconciliation (legacy adapter=%s)", async legacyAdapter => {
    const provider = vi.fn(async () => { throw new Error("lost deposit response"); });
    const t = await fixture(provider, false);
    const { setXcashuTopUpState: _state, setXcashuTopUpPending: _pending, ...legacy } = t.storage;
    const storage = legacyAdapter ? legacy : t.storage;
    const manager = new BalanceManager(t.wallet, storage, undefined, undefined, undefined, () => provider);
    await expect(manager.topUp(TOPUP_OPTIONS)).rejects.toBeInstanceOf(ProviderTopUpUnresolvedError);
    expect(() => manager.assertNoUnresolvedTopUp(BASE)).toThrow(ProviderTopUpUnresolvedError);
    if (legacyAdapter) {
      await manager.reconcileSettledTopUp(BASE, TOPUP);
    } else {
      const operator = createStorageAdapterFromStore(t.store);
      operator.removeXcashuToken(BASE, TOPUP);
      await operator.flush!();
    }
    expect(() => manager.assertNoUnresolvedTopUp(BASE)).not.toThrow();
    expect((await t.viewOnDisk()).getXcashuTokensForBaseUrl(BASE)).toEqual([]);
    expect(t.wallet.receiveToken).toHaveBeenCalledOnce(); // only the first attempt
    expect(provider).toHaveBeenCalledOnce();
  });

  it("reads the old persisted boolean marker as pending", async () => {
    const provider = vi.fn(async () => new Response());
    const t = await fixture(provider, false);
    await t.driver.setItem(SDK_STORAGE_KEYS.XCASHU_TOKENS, { [`${BASE}/`]: [
      { baseUrl: `${BASE}/`, token: TOPUP, createdAt: Date.now(), tryCount: 0, topUpPending: true },
    ] });
    const storage = await t.viewOnDisk();
    const manager = new BalanceManager(t.wallet, storage, undefined, undefined, undefined, () => provider);
    expect(() => manager.assertNoUnresolvedTopUp(BASE)).toThrow(ProviderTopUpUnresolvedError);
    const spender = new CashuSpender(t.wallet, storage, undefined, manager);
    await expect(spender.refundXcashuTokens(MINT)).resolves.toMatchObject([{ success: false }]);
    expect(t.wallet.receiveToken).toHaveBeenCalledWith(TOPUP);
    expect(provider).not.toHaveBeenCalled();
  });

  it("does not consume a legacy refund retry when attestation prevented dispatch", async () => {
    const { manager, storage, wallet } = await fixture(async () => {
      throw new ProviderPrewriteError("appraisal rejected");
    });
    storage.addXcashuToken(BASE, "cashu-legacy");
    storage.updateXcashuTokenTryCount("cashu-legacy", 2);
    const spender = new CashuSpender(wallet, storage, undefined, manager);
    await expect(spender.refundXcashuTokens(MINT)).resolves.toMatchObject([{ success: false, error: "appraisal rejected" }]);
    expect(storage.getXcashuTokensForBaseUrl(BASE)).toMatchObject([{ token: "cashu-legacy", tryCount: 2 }]);
    expect(wallet.receiveToken).not.toHaveBeenCalled();
  });
});


describe("wallet HTTP deadlines", () => {
  it.each([200, 502])("times out a stalled refund response body (HTTP %s) without clearing quarantine", async status => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const stalled = new ReadableStream<Uint8Array>({ cancel });
    const { manager } = await fixture(async () => new Response(stalled, { status, headers: { "x-routstr-request-id": "refund-id" } }));
    const refund = manager.refundApiKey(REFUND_OPTIONS);
    const outcome = expect(refund).resolves.toMatchObject({
      success: false, message: "Request timed out after 30 seconds", requestId: "refund-id",
    });
    await vi.advanceTimersByTimeAsync(30_001);
    await outcome;
    expect(cancel).toHaveBeenCalledOnce();
    expect(manager.isApiKeyRefundPending(BASE, KEY)).toBe(true);
  });

  it("bounds a stalled top-up error body, cancels it, and retains the dispatch record", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const { manager, storage } = await fixture(async () => new Response(new ReadableStream({ cancel }), {
      status: 502, headers: { "x-routstr-request-id": "topup-id" },
    }), false);
    const outcome = expect(manager.topUp(TOPUP_OPTIONS)).rejects.toMatchObject({
      name: "ProviderTopUpUnresolvedError", requestId: "topup-id",
    });
    await vi.advanceTimersByTimeAsync(30_001);
    await outcome;
    expect(cancel).toHaveBeenCalledOnce();
    expect(storage.getXcashuTokensForBaseUrl(BASE)).toMatchObject([{ token: TOPUP, topUpPending: true }]);
  });

  it("reads a successful top-up body for its change, giving up on a stalled one at the deadline", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const { manager } = await fixture(async () => new Response(new ReadableStream({ cancel })));
    const topUp = manager.topUp(TOPUP_OPTIONS);
    await vi.advanceTimersByTimeAsync(10_001);
    await expect(topUp).resolves.toMatchObject({ success: true });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("uses the SDK deadline reason and preserves a transport's pre-write proof", async () => {
    vi.useFakeTimers();
    const { manager } = await fixture(async (_input, init) => new Promise((_, reject) => {
      const signal = init!.signal!;
      signal.addEventListener("abort", () => reject(new ProviderPrewriteError("unsent", { cause: signal.reason })));
    }));
    const outcome = expect(manager.getTokenBalance(KEY, BASE)).rejects.toMatchObject({
      name: "ProviderPrewriteError", cause: expect.any(ProviderDeadlineError),
    });
    await vi.advanceTimersByTimeAsync(10_001);
    await outcome;
  });
});
