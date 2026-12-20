import { describe, expect, it, vi } from "vitest";
import { BalanceManager, ProviderTopUpUnresolvedError } from "../../wallet/BalanceManager";
import type { DiscoveryAdapter } from "../../discovery/interfaces";
import type { StorageAdapter, WalletAdapter } from "../../wallet/interfaces";
import { PROPORTIONAL_TOPUP_POLICY } from "../../wallet/topupSizing";

const PROVIDER = "https://provider.example.com/";
const MINT_A = "https://mint-a.example.com";
const MINT_B = "https://mint-b.example.com";
const UNSUPPORTED_MINT = "https://mint-unsupported.example.com";

const storage = {
  getApiKey: () => null,
  getApiKeyDistribution: () => [],
  getXcashuTokens: () => ({}),
  addXcashuToken: () => {},
  removeXcashuToken: () => {},
  getAllApiKeys: () => [],
} as unknown as StorageAdapter;

const discovery = {
  getCachedMints: () => ({ [PROVIDER]: [MINT_A, MINT_B] }),
} as unknown as DiscoveryAdapter;

function wallet(sendToken: WalletAdapter["sendToken"] = vi.fn(async (mint: string) => `token:${mint}`)) {
  return {
    getBalances: async () => ({
      [MINT_A]: 100,
      [MINT_B]: 100,
      [UNSUPPORTED_MINT]: 100,
    }),
    getMintUnits: () => ({
      [MINT_A]: "sat",
      [MINT_B]: "sat",
      [UNSUPPORTED_MINT]: "sat",
    }),
    sendToken,
  } as unknown as WalletAdapter;
}

describe("BalanceManager request-scoped mint selection", () => {
  it("excludes the failed mint and selects another provider-supported mint", async () => {
    const sendToken = vi.fn(async (mint: string) => `token:${mint}`);
    const manager = new BalanceManager(wallet(sendToken), storage, discovery);

    const result = await manager.createProviderToken({
      mintUrl: MINT_A,
      baseUrl: PROVIDER,
      amount: 10,
      excludeMints: [MINT_A],
    });

    expect(result).toMatchObject({
      success: true,
      selectedMintUrl: MINT_B,
      token: `token:${MINT_B}`,
    });
    expect(sendToken).toHaveBeenCalledWith(
      MINT_B,
      10,
      undefined,
      expect.any(Function),
      undefined
    );
  });

  it("never falls back to a funded mint the provider does not advertise", async () => {
    const sendToken = vi.fn(async (mint: string) => `token:${mint}`);
    const onlyMintADiscovery = {
      getCachedMints: () => ({ [PROVIDER]: [MINT_A] }),
    } as unknown as DiscoveryAdapter;
    const manager = new BalanceManager(
      wallet(sendToken),
      storage,
      onlyMintADiscovery
    );

    const result = await manager.createProviderToken({
      mintUrl: MINT_A,
      baseUrl: PROVIDER,
      amount: 10,
      excludeMints: [MINT_A],
    });

    expect(result.success).toBe(false);
    expect(sendToken).not.toHaveBeenCalled();
  });

  it.each(["429 Too Many Requests", "Not enough funds available to send"])(
    "pays from the next provider-supported mint when the first fails with %j",
    async (message) => {
      const sendToken = vi.fn(async (mint: string) => {
        if (mint === MINT_A) throw new Error(message);
        return `token:${mint}`;
      });
      const manager = new BalanceManager(wallet(sendToken), storage, discovery);

      const result = await manager.createProviderToken({ mintUrl: MINT_A, baseUrl: PROVIDER, amount: 10 });

      expect(result).toMatchObject({ success: true, selectedMintUrl: MINT_B });
      expect(sendToken.mock.calls.map((call) => call[0])).toEqual([MINT_A, MINT_B]);
    }
  );

  it("does not try another mint if the wallet cancels the send", async () => {
    const cancelled = new DOMException("Payment source changed", "AbortError");
    const sendToken = vi.fn().mockRejectedValue(cancelled);
    const manager = new BalanceManager(wallet(sendToken), storage, discovery);

    await expect(manager.createProviderToken({
      mintUrl: MINT_A, baseUrl: PROVIDER, amount: 10,
    })).rejects.toBe(cancelled);
    expect(sendToken).toHaveBeenCalledOnce();
  });

  it("does not make a second token when saving the first fails with a network error", async () => {
    const sendToken = vi.fn<WalletAdapter["sendToken"]>(async (mint, _amount, _key, persist) => {
      const token = `token:${mint}`;
      await persist?.(token);
      return token;
    });
    const manager = new BalanceManager(wallet(sendToken), {
      ...storage,
      flush: async () => { throw new Error("Failed to fetch"); },
    }, discovery);

    const result = await manager.createProviderToken({ mintUrl: MINT_A, baseUrl: PROVIDER, amount: 10 });

    expect(result).toMatchObject({ success: false, error: "Failed to fetch" });
    expect(sendToken).toHaveBeenCalledOnce();
  });

  it("keeps a pinned planned leg on its mint when the send fails before handoff", async () => {
    const sendToken = vi.fn(async (mint: string) => {
      if (mint === MINT_A) throw new Error("429 Too Many Requests");
      return `token:${mint}`;
    });
    const manager = new BalanceManager(wallet(sendToken), storage, discovery);

    const result = await manager.createProviderToken({
      mintUrl: MINT_B,
      baseUrl: PROVIDER,
      amount: 10,
      pinnedMintUrl: MINT_A,
    });

    expect(result).toMatchObject({ success: false, error: "429 Too Many Requests" });
    expect(sendToken.mock.calls.map((call) => call[0])).toEqual([MINT_A]);
  });

  it("reports a throttled accepted mint without trying another mint", async () => {
    const sendToken = vi.fn(async (mint: string) => `token:${mint}`);
    const manager = new BalanceManager(wallet(sendToken), storage, discovery);

    const result = await manager.createProviderToken({
      mintUrl: MINT_A,
      baseUrl: PROVIDER,
      amount: 50,
      excludeMints: [MINT_A, MINT_B],
      rateLimitedMints: [MINT_A, MINT_B],
    });

    expect(result).toMatchObject({ success: false, fundingUnavailable: "rate-limited-mint" });
    expect(sendToken).not.toHaveBeenCalled();
  });

  it("does not create a second token when the top-up ledger flush fails after handoff", async () => {
    const sendToken = vi.fn<WalletAdapter["sendToken"]>(async (mint, _amount, _key, persist) => {
      const token = `token:${mint}`;
      await persist?.(token);
      return token;
    });
    let flushes = 0;
    const manager = new BalanceManager(wallet(sendToken), {
      ...storage,
      flush: async () => {
        flushes += 1;
        if (flushes === 2) throw new Error("Failed to fetch");
      },
    }, discovery);
    vi.spyOn(manager as any, "_recoverFailedTopUp").mockResolvedValue(true);

    const result = await manager.topUp({
      mintUrl: MINT_A,
      baseUrl: PROVIDER,
      amount: 10,
      token: "api-key",
    });

    expect(result.success).toBe(false);
    expect(result.message).toBe(`Failed to connect to the mint: ${MINT_A}`);
    expect(sendToken.mock.calls.map((call) => call[0])).toEqual([MINT_A]);
  });

  it("does not retry topup network failures as mint fallback", async () => {
    const manager = new BalanceManager(wallet(), storage, discovery);
    const createTokenSpy = vi
      .spyOn(manager, "createProviderToken")
      .mockResolvedValue({
        success: true,
        token: "token-a",
        selectedMintUrl: MINT_A,
      });
    vi.spyOn(manager as any, "_recoverFailedTopUp").mockResolvedValue(true);
    vi.spyOn(manager as any, "_postTopUp").mockResolvedValue({
      success: false,
      error: "network unavailable",
    });

    const result = await manager.topUp({
      mintUrl: MINT_A,
      baseUrl: PROVIDER,
      amount: 10,
      token: "api-key",
    });

    expect(result).toMatchObject({
      success: false,
      message: "network unavailable",
    });
    expect(createTokenSpy).toHaveBeenCalledOnce();
  });

  it("retries a topup with the rejected source mint excluded", async () => {
    const manager = new BalanceManager(wallet(), storage, discovery);
    const createTokenSpy = vi
      .spyOn(manager, "createProviderToken")
      .mockResolvedValueOnce({
        success: true,
        token: "token-a",
        selectedMintUrl: MINT_A,
      })
      .mockResolvedValueOnce({
        success: true,
        token: "token-b",
        selectedMintUrl: MINT_B,
      });
    vi.spyOn(manager as any, "_recoverFailedTopUp").mockResolvedValue(true);
    vi.spyOn(manager as any, "_postTopUp")
      .mockResolvedValueOnce({
        success: false,
        error: "Foreign mint swap failed",
        parsedError: {
          type: "mint_error",
          code: "cashu_foreign_mint_swap_failed",
          raw: false,
        },
      })
      .mockResolvedValueOnce({ success: true });

    const result = await manager.topUp({
      mintUrl: MINT_A,
      baseUrl: PROVIDER,
      amount: 10,
      token: "api-key",
    });

    expect(result.success).toBe(true);
    expect(createTokenSpy).toHaveBeenNthCalledWith(1, {
      mode: "off",
      signal: expect.any(AbortSignal),
      mintUrl: MINT_A,
      baseUrl: PROVIDER,
      amount: 10,
      excludeMints: [],
      rateLimitedMints: [],
    }, true);
    expect(createTokenSpy).toHaveBeenNthCalledWith(2, {
      mode: "off",
      signal: expect.any(AbortSignal),
      mintUrl: MINT_A,
      baseUrl: PROVIDER,
      amount: 10,
      excludeMints: [MINT_A],
      rateLimitedMints: [],
    }, true);
  });

  it("retries a topup rejected as untrusted_mint with that mint excluded", async () => {
    const manager = new BalanceManager(wallet(), storage, discovery);
    const createTokenSpy = vi
      .spyOn(manager, "createProviderToken")
      .mockResolvedValueOnce({
        success: true,
        token: "token-a",
        selectedMintUrl: MINT_A,
      })
      .mockResolvedValueOnce({
        success: true,
        token: "token-b",
        selectedMintUrl: MINT_B,
      });
    vi.spyOn(manager as any, "_recoverFailedTopUp").mockResolvedValue(true);
    const postSpy = vi
      .spyOn(manager as any, "_postTopUp")
      .mockResolvedValueOnce({
        success: false,
        error: "Source mint not trusted",
        parsedError: {
          type: "untrusted_mint",
          code: "cashu_untrusted_source_mint",
          raw: false,
        },
      })
      .mockResolvedValueOnce({ success: true });

    const result = await manager.topUp({
      mintUrl: MINT_A,
      baseUrl: PROVIDER,
      amount: 10,
      token: "api-key",
    });

    expect(result.success).toBe(true);
    expect(postSpy).toHaveBeenCalledTimes(2);
    expect(createTokenSpy).toHaveBeenNthCalledWith(2, {
      mode: "off",
      signal: expect.any(AbortSignal),
      mintUrl: MINT_A,
      baseUrl: PROVIDER,
      amount: 10,
      excludeMints: [MINT_A],
      rateLimitedMints: [],
    }, true);
  });

  it("retries a rate-limited topup with the throttled mint excluded", async () => {
    const manager = new BalanceManager(wallet(), storage, discovery);
    const createTokenSpy = vi
      .spyOn(manager, "createProviderToken")
      .mockResolvedValueOnce({
        success: true,
        token: "token-a",
        selectedMintUrl: MINT_A,
      })
      .mockResolvedValueOnce({
        success: true,
        token: "token-b",
        selectedMintUrl: MINT_B,
      });
    vi.spyOn(manager as any, "_recoverFailedTopUp").mockResolvedValue(true);
    const postSpy = vi
      .spyOn(manager as any, "_postTopUp")
      .mockResolvedValueOnce({
        success: false,
        error: "Cashu mint is rate-limiting requests; retry later",
        parsedError: {
          type: "mint_rate_limited",
          code: "cashu_mint_rate_limited",
          raw: false,
        },
      })
      .mockResolvedValueOnce({ success: true });

    const result = await manager.topUp({
      mintUrl: MINT_A,
      baseUrl: PROVIDER,
      amount: 10,
      token: "api-key",
    });

    expect(result.success).toBe(true);
    expect(postSpy).toHaveBeenCalledTimes(2);
    // The throttled mint is excluded, so the retry draws from the wallet's
    // other provider-supported mint instead of the same rate-limited bucket.
    expect(createTokenSpy).toHaveBeenNthCalledWith(2, {
      mode: "off",
      signal: expect.any(AbortSignal),
      mintUrl: MINT_A,
      baseUrl: PROVIDER,
      amount: 10,
      excludeMints: [MINT_A],
      rateLimitedMints: [MINT_A],
    }, true);

    createTokenSpy.mockResolvedValueOnce({ success: true, token: "token-b2", selectedMintUrl: MINT_B });
    postSpy.mockResolvedValueOnce({ success: true });
    await manager.topUp({ mintUrl: MINT_A, baseUrl: PROVIDER, amount: 10, token: "api-key" });
    // A fresh top-up still carries the recorded throttle, which is what lets
    // the funding path tell a throttled mint from wallet exhaustion.
    expect(createTokenSpy).toHaveBeenNthCalledWith(3, {
      mode: "off",
      signal: expect.any(AbortSignal),
      mintUrl: MINT_A,
      baseUrl: PROVIDER,
      amount: 10,
      excludeMints: [MINT_A],
      rateLimitedMints: [MINT_A],
    }, true);
  });
});

describe("topup recovery spending invariant", () => {
  it("calls sendToken once when recovery fails and preserves the emitted token", async () => {
    const tokens: string[] = [];
    let cached: ReturnType<StorageAdapter["getCachedReceiveTokens"]> = [];
    const sendToken = vi.fn(async (mint: string) => `token:${mint}`);
    const manager = new BalanceManager({
      ...wallet(sendToken),
      receiveToken: async () => ({ success: false, amount: 10, unit: "sat" }),
    }, {
      ...storage,
      addXcashuToken: (_baseUrl, token) => { if (!tokens.includes(token)) tokens.push(token); },
      getCachedReceiveTokens: () => cached,
      setCachedReceiveTokens: (entries) => {
        cached = entries.map((entry) => ({ ...entry, createdAt: entry.createdAt ?? Date.now() }));
      },
    }, discovery);
    const create = vi.spyOn(manager, "createProviderToken");
    vi.spyOn(manager as any, "_postTopUp").mockResolvedValue({
      success: false,
      parsedError: { type: "mint_unreachable", code: "cashu_mint_unreachable", raw: false },
    });
    await expect(manager.topUp({ mintUrl: MINT_A, baseUrl: PROVIDER, amount: 10, token: "api-key" }))
      .rejects.toBeInstanceOf(ProviderTopUpUnresolvedError);
    expect(sendToken).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledOnce();
    expect(tokens).toEqual([`token:${MINT_A}`]);
    expect(cached).toEqual([]);
  });

  it("re-sizes a sized top-up against the next mint after mint failover", async () => {
    const testWallet = wallet();
    testWallet.getBalances = async () => ({ [MINT_A]: 4_000, [MINT_B]: 120 });
    const manager = new BalanceManager(testWallet, storage, discovery);
    vi.spyOn(manager, "getTokenBalance").mockResolvedValue({
      amount: 0, reserved: 0, unit: "sat", apiKey: "api-key", readSeq: 1,
    });
    const createSpy = vi
      .spyOn(manager, "createProviderToken")
      .mockResolvedValueOnce({ success: true, token: "token-a", selectedMintUrl: MINT_A })
      .mockResolvedValueOnce({ success: true, token: "token-b", selectedMintUrl: MINT_B });
    vi.spyOn(manager as any, "_recoverFailedTopUp").mockResolvedValue(true);
    vi.spyOn(manager as any, "_postTopUp")
      .mockResolvedValueOnce({
        success: false,
        error: "Source mint not trusted",
        parsedError: {
          type: "untrusted_mint",
          code: "cashu_untrusted_source_mint",
          raw: false,
        },
      })
      .mockResolvedValueOnce({ success: true });

    const result = await (manager as any)._topUpImpl({
      mintUrl: MINT_A,
      baseUrl: PROVIDER,
      amount: 300,
      token: "api-key",
      mode: "off",
      sizing: {
        requiredSats: 100,
        providerKeyAvailableSats: 0,
        policy: PROPORTIONAL_TOPUP_POLICY,
      },
    });

    expect(result.success).toBe(true);
    expect(createSpy).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ amount: 300 }),
      true,
    );
    expect(createSpy).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ amount: 120, excludeMints: [MINT_A] }),
      true,
    );
  });

});
