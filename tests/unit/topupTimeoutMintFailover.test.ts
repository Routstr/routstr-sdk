/**
 * A top-up POST that never answers is the case the mint fallback could not
 * reach: `shouldFailoverToAnotherMint` needs a parsed envelope, and a hang has
 * none, so the operation gave up instead of trying another mint.
 *
 * Field evidence: a provider answered nothing for the full 30 s wallet
 * deadline while our own swap at that mint took 16 ms. The provider redeems the
 * token at the mint inside its handler, so a mint that is slow for the provider
 * hangs every provider that accepts it — and the next attempt picked the same
 * mint again.
 *
 * These tests drive `topUp` with the real mint selection and stub only the two
 * side effects that need a network: the POST and the reclaim.
 */

import { describe, expect, it, vi } from "vitest";
import { BalanceManager, ProviderTopUpUnresolvedError } from "../../wallet/BalanceManager";
import { ProviderDeadlineError } from "../../client/ProviderFetch";
import { CoreErrorCode, CoreErrorType } from "../../core/errorTypes";
import type { DiscoveryAdapter } from "../../discovery/interfaces";
import type { StorageAdapter, WalletAdapter } from "../../wallet/interfaces";

const PROVIDER = "https://provider.example.com/";
const OTHER_PROVIDER = "https://other.example.com/";
const MINT_A = "https://mint-a.example.com";
const MINT_B = "https://mint-b.example.com";

/**
 * Per-test storage: the recovery ledger and the top-up guard are keyed by the
 * storage object, so a shared instance would carry one test's guarded row into
 * the next.
 */
function createStorage(): StorageAdapter {
  return {
    getApiKey: () => null,
    getApiKeyDistribution: () => [],
    getXcashuTokens: () => ({}),
    addXcashuToken: () => {},
    removeXcashuToken: () => {},
    getAllApiKeys: () => [],
    flush: async () => {},
  } as unknown as StorageAdapter;
}

const discovery = {
  getCachedMints: () => ({ [PROVIDER]: [MINT_A, MINT_B], [OTHER_PROVIDER]: [MINT_A] }),
} as unknown as DiscoveryAdapter;

function wallet() {
  return {
    getBalances: async () => ({ [MINT_A]: 100, [MINT_B]: 100 }),
    getMintUnits: () => ({ [MINT_A]: "sat", [MINT_B]: "sat" }),
    sendToken: vi.fn(async (mint: string) => `token:${mint}`),
  } as unknown as WalletAdapter;
}

const timeout = {
  success: false,
  timedOut: true,
  error: "Request timed out after 30 seconds",
};

describe("top-up timeout: mint failover", () => {
  it("reports a wallet deadline as timedOut instead of an unattributed error", async () => {
    // The classification the retry below depends on: a deadline must be
    // distinguishable from a structured refusal, which carries `parsedError`.
    const providerFetch = () => async () => {
      throw new ProviderDeadlineError("Request timed out after 30 seconds");
    };
    const manager = new BalanceManager(
      wallet(),
      createStorage(),
      discovery,
      undefined,
      undefined,
      providerFetch as any
    );

    const result = await (manager as any)._postTopUp(PROVIDER, "api-key", "token:x", "off");

    expect(result).toMatchObject({ success: false, timedOut: true });
    expect(result.parsedError).toBeUndefined();
  });

  it("retries the same provider with another mint once the token is reclaimed", async () => {
    // Real mint selection: only the network side effects (POST, reclaim) are
    // stubbed, so the exclusion has to come from the real selection code.
    const w = wallet();
    const sendToken = (w as any).sendToken as ReturnType<typeof vi.fn>;
    const manager = new BalanceManager(w, createStorage(), discovery);
    vi.spyOn(manager as any, "_recoverFailedTopUp").mockResolvedValue(true);
    const postSpy = vi
      .spyOn(manager as any, "_postTopUp")
      .mockResolvedValueOnce(timeout)
      .mockResolvedValueOnce({ success: true, requestId: "req-2" });

    const result = await manager.topUp({
      mintUrl: MINT_A,
      baseUrl: PROVIDER,
      amount: 10,
      token: "api-key",
    });

    expect(result.success).toBe(true);
    expect(sendToken.mock.calls.map((call) => call[0])).toEqual([MINT_A, MINT_B]);
    expect(postSpy).toHaveBeenCalledTimes(2);
    expect(postSpy.mock.calls[1]![2]).toBe("token:" + MINT_B);
  });

  it("keeps cooling down an unreachable mint after the structured-error path", async () => {
    // Rebase guard: the timeout branch must not replace
    // isProviderMintUnavailable's mint_unreachable coverage.
    const w = wallet();
    const sendToken = (w as any).sendToken as ReturnType<typeof vi.fn>;
    const manager = new BalanceManager(w, createStorage(), discovery);
    vi.spyOn(manager as any, "_recoverFailedTopUp").mockResolvedValue(true);
    vi.spyOn(manager as any, "_postTopUp")
      .mockResolvedValueOnce({
        success: false,
        error: "Mint is unreachable",
        parsedError: {
          type: CoreErrorType.MINT_UNREACHABLE,
          code: CoreErrorCode.CASHU_MINT_UNREACHABLE,
          message: "Mint is unreachable",
          raw: false,
        },
      })
      .mockResolvedValueOnce({ success: true, requestId: "req-2" });

    const result = await manager.topUp({
      mintUrl: MINT_A,
      baseUrl: PROVIDER,
      amount: 10,
      token: "api-key",
    });

    expect(result.success).toBe(true);
    expect(sendToken.mock.calls.map((call) => call[0])).toEqual([MINT_A, MINT_B]);
    expect(manager.getRateLimitedMints(PROVIDER)).toContain(MINT_A);
  });

  it("does not mint a second token when the first could not be reclaimed", async () => {
    const w = wallet();
    const sendToken = (w as any).sendToken as ReturnType<typeof vi.fn>;
    const manager = new BalanceManager(w, createStorage(), discovery);
    vi.spyOn(manager as any, "_recoverFailedTopUp").mockResolvedValue(false);
    vi.spyOn(manager as any, "_postTopUp").mockResolvedValue(timeout);

    await expect(
      manager.topUp({ mintUrl: MINT_A, baseUrl: PROVIDER, amount: 10, token: "api-key" })
    ).rejects.toBeInstanceOf(ProviderTopUpUnresolvedError);

    // The recovery gate: the first token may still be in flight, so spending a
    // second one is exactly the double-charge the guard exists to prevent.
    expect(sendToken).toHaveBeenCalledOnce();
  });

  it("keeps the timeout when the only funded mint times out and no alternate exists", async () => {
    // A provider that accepts only the mint that timed out must not turn the
    // timeout into "insufficient balance": the wallet is funded, the one mint
    // that could cover the deposit is just cooling down.
    const onlyMint: DiscoveryAdapter = {
      getCachedMints: () => ({ [PROVIDER]: [MINT_A] }),
    } as unknown as DiscoveryAdapter;
    const w = {
      getBalances: async () => ({ [MINT_A]: 100 }),
      getMintUnits: () => ({ [MINT_A]: "sat" }),
      sendToken: vi.fn(async (mint: string) => `token:${mint}`),
    } as unknown as WalletAdapter;
    const manager = new BalanceManager(w, createStorage(), onlyMint);
    const sendToken = (w as any).sendToken as ReturnType<typeof vi.fn>;
    vi.spyOn(manager as any, "_recoverFailedTopUp").mockResolvedValue(true);
    vi.spyOn(manager as any, "_postTopUp").mockResolvedValue(timeout);

    const result = await manager.topUp({
      mintUrl: MINT_A,
      baseUrl: PROVIDER,
      amount: 10,
      token: "api-key",
    });

    expect(result.success).toBe(false);
    expect(result.insufficientBalance).not.toBe(true);
    expect(result.fundingUnavailable).toBe("rate-limited-mint");
    expect(result.message).toContain("timed out");
    // No second token was minted: the alternate-mint search came up empty.
    expect(sendToken).toHaveBeenCalledOnce();
  });

  it("keeps the timed-out mint eligible for Lightning and preserves a pending invoice", async () => {
    // The timeout exclusion is Cashu-only: the same mint may still pay the
    // Lightning fallback, and a pending invoice from that fallback must not be
    // lost when the timeout message replaces the retry failure.
    const onlyMint: DiscoveryAdapter = {
      getCachedMints: () => ({ [PROVIDER]: [MINT_A] }),
    } as unknown as DiscoveryAdapter;
    const w = {
      getBalances: async () => ({ [MINT_A]: 100 }),
      getMintUnits: () => ({ [MINT_A]: "sat" }),
      sendToken: vi.fn(async (mint: string) => `token:${mint}`),
    } as unknown as WalletAdapter;
    const manager = new BalanceManager(w, createStorage(), onlyMint);
    vi.spyOn(manager as any, "_recoverFailedTopUp").mockResolvedValue(true);
    vi.spyOn(manager as any, "_postTopUp").mockResolvedValue(timeout);
    const lightning = vi
      .spyOn(manager as any, "_tryLightningTopUp")
      .mockImplementation(async (_base, _key, _amount, _mode, _funding, failure) => ({
        ...failure,
        success: false,
        lightningPending: true,
        message: "A Lightning invoice is open",
      }));

    const result = await manager.topUp({
      mintUrl: MINT_A,
      baseUrl: PROVIDER,
      amount: 10,
      token: "api-key",
    });

    expect(lightning).toHaveBeenCalledOnce();
    expect(lightning.mock.calls[0]![7]?.excludeMints ?? []).not.toContain(MINT_A);
    expect(result.success).toBe(false);
    expect(result.fundingUnavailable).toBe("rate-limited-mint");
    expect(result.lightningPending).toBe(true);
    expect(result.message).toContain("timed out");
  });

  it("normalises endpoint spellings for the mint cooldown", () => {
    const manager = new BalanceManager(wallet(), createStorage(), discovery);
    manager.recordMintRateLimit("https://provider.example.com", MINT_A, Date.now() + 60_000);
    expect(manager.getRateLimitedMints(PROVIDER)).toEqual([MINT_A]);
    manager.recordMintRateLimit(PROVIDER, MINT_B, Date.now() + 60_000);
    expect(manager.getRateLimitedMints("https://provider.example.com").sort()).toEqual(
      [MINT_A, MINT_B].sort()
    );
  });

  it("forgets expired mint cooldowns on lookup", () => {
    const manager = new BalanceManager(wallet(), createStorage(), discovery);
    manager.recordMintRateLimit(PROVIDER, MINT_A, Date.now() - 1);
    expect(manager.getRateLimitedMints(PROVIDER)).toEqual([]);
  });

  it("bounds the live mint cooldown map", () => {
    const manager = new BalanceManager(wallet(), createStorage(), discovery);
    const until = Date.now() + 60_000;
    for (let i = 0; i < 65; i++) {
      manager.recordMintRateLimit(PROVIDER, `https://mint-${i}.example.com`, until);
    }
    const live = manager.getRateLimitedMints(PROVIDER);
    expect(live).toHaveLength(64);
    expect(live).not.toContain("https://mint-0.example.com");
    expect(live).toContain("https://mint-64.example.com");
  });

  it("keeps timedOut when a transport rejects with a cross-realm TimeoutError", async () => {
    // A cross-realm DOMException is not `instanceof Error`; the flag must not
    // be lost just because the message check falls through.
    const providerFetch = () => async () => {
      throw { name: "TimeoutError", message: "The operation timed out." };
    };
    const manager = new BalanceManager(
      wallet(),
      createStorage(),
      discovery,
      undefined,
      undefined,
      providerFetch as any
    );

    const result = await (manager as any)._postTopUp(PROVIDER, "api-key", "token:x", "off");

    expect(result).toMatchObject({
      success: false,
      timedOut: true,
      error: "The operation timed out.",
    });
  });

  it("keeps timedOut when the internal deadline abort surfaces as AbortError", async () => {
    const providerFetch = () => async () => {
      throw { name: "AbortError", message: "The operation was aborted." };
    };
    const manager = new BalanceManager(
      wallet(),
      createStorage(),
      discovery,
      undefined,
      undefined,
      providerFetch as any
    );

    const result = await (manager as any)._postTopUp(PROVIDER, "api-key", "token:x", "off");

    expect(result).toMatchObject({
      success: false,
      timedOut: true,
      error: "The operation was aborted.",
    });
  });

  it("stops selecting the unanswered mint on the next top-up", async () => {
    const manager = new BalanceManager(wallet(), createStorage(), discovery);
    const postSpy = vi
      .spyOn(manager as any, "_postTopUp")
      .mockResolvedValueOnce(timeout) // first attempt, from MINT_A
      .mockResolvedValue({ success: true }); // the retry, and everything after
    vi.spyOn(manager as any, "_recoverFailedTopUp").mockResolvedValue(true);

    const first = await manager.topUp({
      mintUrl: MINT_A,
      baseUrl: PROVIDER,
      amount: 10,
      token: "api-key",
    });
    expect(first.success).toBe(true);
    expect(postSpy.mock.calls.map((call) => call[2])).toEqual(["token:" + MINT_A, "token:" + MINT_B]);

    // A separate operation (new request, same wallet) must not walk into the
    // same 30 s hang: MINT_A is remembered as unanswered for this provider.
    const second = await manager.topUp({
      mintUrl: MINT_A,
      baseUrl: PROVIDER,
      amount: 10,
      token: "api-key",
    });
    expect(second.success).toBe(true);
    expect(postSpy.mock.calls[2]![2]).toBe("token:" + MINT_B);
  });

  it("keeps the memory scoped to the provider that hung", async () => {
    const manager = new BalanceManager(wallet(), createStorage(), discovery);
    const postSpy = vi
      .spyOn(manager as any, "_postTopUp")
      .mockResolvedValueOnce(timeout)
      .mockResolvedValue({ success: true });
    vi.spyOn(manager as any, "_recoverFailedTopUp").mockResolvedValue(true);

    await manager.topUp({ mintUrl: MINT_A, baseUrl: PROVIDER, amount: 10, token: "api-key" });
    postSpy.mockClear();

    // A different provider accepting only MINT_A must still be fundable: the
    // hang was observed on the other provider's deposit path.
    const other = await manager.topUp({
      mintUrl: MINT_A,
      baseUrl: OTHER_PROVIDER,
      amount: 10,
      token: "api-key",
    });

    expect(other.success).toBe(true);
    expect(postSpy.mock.calls[0]![2]).toBe("token:" + MINT_A);
  });
});
