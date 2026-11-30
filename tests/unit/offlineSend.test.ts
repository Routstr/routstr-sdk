import { getEncodedToken } from "@cashu/cashu-ts";
import { describe, expect, it, vi } from "vitest";
import { BalanceManager } from "../../wallet/BalanceManager";
import { CashuSpender } from "../../wallet/CashuSpender";
import {
  ONLINE_ONLY,
  offlineSendPolicyFor,
  tryOfflineSend,
} from "../../wallet/offlineSend";
import type { StorageAdapter, WalletAdapter } from "../../wallet/interfaces";
import type { XCashuTokenEntry } from "../../wallet/interfaces";

const MINT = "https://mint.example.com";
const BASE_URL = "https://provider.example.com";
const API_KEY = "cashu_api_key";
const KEYSET = `00${"11".repeat(32)}`;
const POINT = `02${"22".repeat(32)}`;

function tokenOf(amount: number, mint = MINT): string {
  return getEncodedToken({
    mint,
    unit: "sat",
    proofs: [
      {
        id: KEYSET,
        amount,
        secret: `secret-${amount}-${Math.random().toString(36).slice(2)}`,
        C: POINT,
      },
    ],
  });
}

const createWallet = (overrides?: Partial<WalletAdapter>): WalletAdapter => ({
  getBalances: async () => ({}),
  getMintUnits: () => ({}),
  getActiveMintUrl: () => null,
  sendToken: vi.fn(async () => tokenOf(1000)),
  receiveToken: vi.fn(async () => ({
    success: true,
    amount: 1000,
    unit: "sat" as const,
  })),
  ...overrides,
});

const createStorage = (
  overrides?: Partial<StorageAdapter>
): StorageAdapter => ({
  getXcashuTokens: () => ({}),
  getXcashuTokensForBaseUrl: () => [],
  addXcashuToken: vi.fn(),
  removeXcashuToken: vi.fn(),
  clearXcashuTokensForBaseUrl: vi.fn(),
  updateXcashuTokenTryCount: vi.fn(),
  getApiKeyDistribution: () => [],
  removeApiKey: vi.fn(),
  saveProviderInfo: () => {},
  getProviderInfo: () => null,
  getApiKey: (baseUrl) =>
    baseUrl.startsWith(BASE_URL)
      ? { baseUrl: BASE_URL, key: API_KEY, balance: 0, lastUsed: null }
      : null,
  setApiKey: vi.fn(),
  updateApiKeyBalance: vi.fn(),
  touchApiKeyLastUsed: vi.fn(),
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

describe("offlineSendPolicyFor", () => {
  it("allows 3x while the worst case stays under half the largest balance", () => {
    expect(offlineSendPolicyFor(1000, 10_000)).toEqual({
      enabled: true,
      overpayCap: 3,
    });
    // 3000 < 3000.5
    expect(offlineSendPolicyFor(100, 601)).toEqual({
      enabled: true,
      overpayCap: 3,
    });
  });

  it("falls back to the online send at or above half the largest balance", () => {
    // 3000 is not below 3000
    expect(offlineSendPolicyFor(1000, 6000)).toBe(ONLINE_ONLY);
    expect(offlineSendPolicyFor(100, 600)).toBe(ONLINE_ONLY);
    expect(offlineSendPolicyFor(100, 100)).toBe(ONLINE_ONLY);
  });

  it("never asks for a no-swap send without a balance to judge", () => {
    expect(offlineSendPolicyFor(100, 0)).toBe(ONLINE_ONLY);
    expect(offlineSendPolicyFor(0, 10_000)).toBe(ONLINE_ONLY);
    expect(offlineSendPolicyFor(Number.NaN, 10_000)).toBe(ONLINE_ONLY);
    expect(offlineSendPolicyFor(100, Number.POSITIVE_INFINITY)).toBe(
      ONLINE_ONLY
    );
  });
});

describe("tryOfflineSend", () => {
  it("returns null when the wallet cannot send without a swap", async () => {
    const wallet = createWallet();
    expect(
      await tryOfflineSend({
        walletAdapter: wallet,
        mintUrl: MINT,
        amount: 100,
        policy: { enabled: true, overpayCap: 3 },
      })
    ).toBeNull();
  });

  it("skips a wallet that reports itself unavailable", async () => {
    const sendTokenOffline = vi.fn();
    const wallet = createWallet({
      supportsOfflineSend: () => false,
      sendTokenOffline,
    });
    expect(
      await tryOfflineSend({
        walletAdapter: wallet,
        mintUrl: MINT,
        amount: 100,
        policy: { enabled: true, overpayCap: 3 },
      })
    ).toBeNull();
    expect(sendTokenOffline).not.toHaveBeenCalled();
  });

  it("never asks for a p2pk or msat no-swap send", async () => {
    const sendTokenOffline = vi.fn();
    const wallet = createWallet({ sendTokenOffline });
    const base = { walletAdapter: wallet, mintUrl: MINT, amount: 100 };

    expect(
      await tryOfflineSend({
        ...base,
        policy: { enabled: true, overpayCap: 3 },
        p2pkPubkey: POINT,
      })
    ).toBeNull();
    expect(
      await tryOfflineSend({
        ...base,
        policy: { enabled: true, overpayCap: 3 },
        unit: "msat",
      })
    ).toBeNull();
    expect(sendTokenOffline).not.toHaveBeenCalled();
  });

  it("reports the token's real face value and keeps a cap violation", async () => {
    const wallet = createWallet({
      sendTokenOffline: async () => ({
        token: tokenOf(400),
        mintUrl: MINT,
        amount: 400,
        mode: "offline",
        operationId: "op-cap",
      }),
    });
    const logger = {
      log: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      child: () => logger,
    };

    const outcome = await tryOfflineSend({
      walletAdapter: wallet,
      mintUrl: MINT,
      amount: 100,
      policy: { enabled: true, overpayCap: 3 },
      logger,
    });

    // 400 > 3 x 100, but the token exists: report it rather than lose it.
    expect(outcome).toMatchObject({
      amount: 400,
      mode: "offline",
      operationId: "op-cap",
      capViolated: true,
    });
    expect(logger.error).toHaveBeenCalled();
  });

  it("rejects a token from another mint", async () => {
    const wallet = createWallet({
      sendTokenOffline: async () => ({
        token: tokenOf(100, "https://other.example.com"),
        mintUrl: MINT,
        amount: 100,
        mode: "offline",
        operationId: "op-mint",
      }),
    });
    await expect(
      tryOfflineSend({
        walletAdapter: wallet,
        mintUrl: MINT,
        amount: 100,
        policy: { enabled: true, overpayCap: 3 },
      })
    ).rejects.toThrow(/not https:\/\/mint\.example\.com/);
  });
});

describe("BalanceManager no-swap spends", () => {
  const funded = (overrides?: Partial<WalletAdapter>) =>
    createWallet({
      getBalances: async () => ({ [MINT]: 10_000 }),
      getMintUnits: () => ({ [MINT]: "sat" }),
      ...overrides,
    });

  it("hands over whole proofs while 3x stays under half the balance", async () => {
    const sendTokenOffline = vi.fn(async () => ({
      token: tokenOf(1024),
      mintUrl: MINT,
      amount: 1024,
      mode: "offline" as const,
      operationId: "op-1",
    }));
    const wallet = funded({ sendTokenOffline });
    const storage = createStorage();
    const manager = new BalanceManager(wallet, storage);

    const result = await manager.createProviderToken({
      mintUrl: MINT,
      baseUrl: BASE_URL,
      amount: 1000,
    });

    expect(result).toMatchObject({
      success: true,
      mode: "offline",
      amountSpent: 1024,
      requestedAmount: 1000,
      selectedMintUrl: MINT,
      offline: { operationId: "op-1", mintUrl: MINT },
    });
    expect(wallet.sendToken).not.toHaveBeenCalled();
    expect(storage.addXcashuToken).toHaveBeenCalledWith(
      expect.stringContaining("provider.example.com"),
      expect.any(String),
      { operationId: "op-1", mintUrl: MINT }
    );
  });

  it("swaps for the exact amount when 3x would be half the balance or more", async () => {
    const sendTokenOffline = vi.fn();
    const wallet = createWallet({
      getBalances: async () => ({ [MINT]: 6000 }),
      getMintUnits: () => ({ [MINT]: "sat" }),
      sendToken: vi.fn(async () => tokenOf(1000)),
      sendTokenOffline,
    });
    const manager = new BalanceManager(wallet, createStorage());

    const result = await manager.createProviderToken({
      mintUrl: MINT,
      baseUrl: BASE_URL,
      amount: 1000,
    });

    expect(sendTokenOffline).not.toHaveBeenCalled();
    expect(wallet.sendToken).toHaveBeenCalled();
    expect(result).toMatchObject({
      success: true,
      mode: "online",
      amountSpent: 1000,
      requestedAmount: 1000,
    });
    expect(result.offline).toBeUndefined();
  });

  it("keeps the no-swap path one sat below the half-balance line", async () => {
    const sendTokenOffline = vi.fn(async () => ({
      token: tokenOf(1024),
      mintUrl: MINT,
      amount: 1024,
      mode: "offline" as const,
      operationId: "op-edge",
    }));
    const wallet = createWallet({
      getBalances: async () => ({ [MINT]: 6001 }),
      getMintUnits: () => ({ [MINT]: "sat" }),
      sendTokenOffline,
    });
    const manager = new BalanceManager(wallet, createStorage());

    const result = await manager.createProviderToken({
      mintUrl: MINT,
      baseUrl: BASE_URL,
      amount: 1000,
    });

    // 3 x 1000 = 3000 < 3000.5
    expect(sendTokenOffline).toHaveBeenCalled();
    expect(result).toMatchObject({ mode: "offline" });
  });

  it("keeps the swap path for an msat mint", async () => {
    const sendTokenOffline = vi.fn();
    const wallet = createWallet({
      getBalances: async () => ({ [MINT]: 1_000_000 }),
      getMintUnits: () => ({ [MINT]: "msat" }),
      sendToken: vi.fn(async () => tokenOf(1000)),
      sendTokenOffline,
    });
    const manager = new BalanceManager(wallet, createStorage());

    const result = await manager.createProviderToken({
      mintUrl: MINT,
      baseUrl: BASE_URL,
      amount: 100,
    });

    expect(sendTokenOffline).not.toHaveBeenCalled();
    expect(result).toMatchObject({ mode: "online" });
  });

  it("uses the adapter's own swap when it cannot meet the cap", async () => {
    const wallet = funded({
      sendTokenOffline: vi.fn(async () => ({
        token: tokenOf(1000),
        mintUrl: MINT,
        amount: 1000,
        mode: "online" as const,
      })),
    });
    const manager = new BalanceManager(wallet, createStorage());

    const result = await manager.createProviderToken({
      mintUrl: MINT,
      baseUrl: BASE_URL,
      amount: 1000,
    });

    expect(wallet.sendToken).not.toHaveBeenCalled();
    expect(result).toMatchObject({ mode: "online", amountSpent: 1000 });
    expect(result.offline).toBeUndefined();
  });

  it("keeps the swap path for a p2pk spend", async () => {
    const sendTokenOffline = vi.fn();
    const wallet = funded({ sendTokenOffline });
    const manager = new BalanceManager(wallet, createStorage());

    const result = await manager.createProviderToken({
      mintUrl: MINT,
      baseUrl: BASE_URL,
      amount: 1000,
      p2pkPubkey: POINT,
    });

    expect(sendTokenOffline).not.toHaveBeenCalled();
    expect(wallet.sendToken).toHaveBeenCalled();
    expect(result).toMatchObject({ mode: "online" });
  });

  it("settles the no-swap operation once the provider takes the token", async () => {
    const finalizeOfflineSend = vi.fn(async () => {});
    const wallet = funded({
      sendTokenOffline: async () => ({
        token: tokenOf(1024),
        mintUrl: MINT,
        amount: 1024,
        mode: "offline",
        operationId: "op-settled",
      }),
      finalizeOfflineSend,
    });
    const storage = createStorage();
    const manager = new BalanceManager(wallet, storage);
    vi.spyOn(manager as never as { _postTopUp: () => Promise<unknown> }, "_postTopUp")
      .mockResolvedValue({ success: true, requestId: "req-1" });

    const result = await manager.topUp({
      mintUrl: MINT,
      baseUrl: BASE_URL,
      amount: 1000,
      token: API_KEY,
    });

    expect(result.success).toBe(true);
    // The deposit credited the token's real face value, not the request.
    expect(result.toppedUpAmount).toBe(1024);
    expect(result.mode).toBe("offline");
    expect(finalizeOfflineSend).toHaveBeenCalledWith("op-settled");
  });

  it("reclaims the no-swap operation when the top-up fails", async () => {
    const reclaimOfflineSend = vi.fn(async () => "reclaimed" as const);
    const wallet = funded({
      sendTokenOffline: async () => ({
        token: tokenOf(1024),
        mintUrl: MINT,
        amount: 1024,
        mode: "offline",
        operationId: "op-refused",
      }),
      reclaimOfflineSend,
    });
    const storage = createStorage();
    const manager = new BalanceManager(wallet, storage);
    vi.spyOn(manager as never as { _postTopUp: () => Promise<unknown> }, "_postTopUp")
      .mockResolvedValue({ success: false, error: "Untrusted mint", requestId: "req-2" });

    const result = await manager.topUp({
      mintUrl: MINT,
      baseUrl: BASE_URL,
      amount: 1000,
      token: API_KEY,
    });

    expect(result.success).toBe(false);
    expect(reclaimOfflineSend).toHaveBeenCalledWith("op-refused");
    // Receiving the token again would swap twice and pay twice.
    expect(wallet.receiveToken).not.toHaveBeenCalled();
    expect(result.recoveredToken).toBe(true);
  });

  it("settles instead of reclaiming when the recipient took the token anyway", async () => {
    const finalizeOfflineSend = vi.fn(async () => {});
    const reclaimOfflineSend = vi.fn(async () => "already-spent" as const);
    const wallet = funded({
      sendTokenOffline: async () => ({
        token: tokenOf(1024),
        mintUrl: MINT,
        amount: 1024,
        mode: "offline",
        operationId: "op-taken",
      }),
      finalizeOfflineSend,
      reclaimOfflineSend,
    });
    const storage = createStorage();
    const manager = new BalanceManager(wallet, storage);
    vi.spyOn(manager as never as { _postTopUp: () => Promise<unknown> }, "_postTopUp")
      .mockResolvedValue({ success: false, error: "Mint unreachable" });

    const result = await manager.topUp({
      mintUrl: MINT,
      baseUrl: BASE_URL,
      amount: 1000,
      token: API_KEY,
    });

    expect(reclaimOfflineSend).toHaveBeenCalledWith("op-taken");
    expect(finalizeOfflineSend).toHaveBeenCalledWith("op-taken");
    expect(wallet.receiveToken).not.toHaveBeenCalled();
    // Not recovered: the value is at the provider, so nothing may be re-spent.
    expect(result.recoveredToken).toBe(false);
    // The record survives so a refund sweep can still claim the credit.
    expect(storage.removeXcashuToken).not.toHaveBeenCalled();
  });

  it("still receives an ordinary token back", async () => {
    const wallet = createWallet({
      getBalances: async () => ({ [MINT]: 1000 }),
      getMintUnits: () => ({ [MINT]: "sat" }),
      sendToken: vi.fn(async () => tokenOf(1000)),
      receiveToken: vi.fn(async () => ({ success: true, amount: 1000, unit: "sat" })),
    });
    const manager = new BalanceManager(wallet, createStorage());
    vi.spyOn(manager as never as { _postTopUp: () => Promise<unknown> }, "_postTopUp")
      .mockResolvedValue({ success: false, error: "Mint unreachable" });

    const result = await manager.topUp({
      mintUrl: MINT,
      baseUrl: BASE_URL,
      amount: 1000,
      token: API_KEY,
    });

    expect(wallet.receiveToken).toHaveBeenCalled();
    expect(result.recoveredToken).toBe(true);
  });
});

describe("CashuSpender refund recovery of a no-swap token", () => {
  it("reclaims through the wallet operation instead of receiving", async () => {
    const reclaimOfflineSend = vi.fn(async () => "reclaimed" as const);
    const receiveToken = vi.fn(async () => ({
      success: true,
      amount: 1024,
      unit: "sat" as const,
    }));
    const spender = new CashuSpender(
      createWallet({ reclaimOfflineSend, receiveToken }),
      createStorage()
    );

    const result = await spender.recoverOutgoingToken(tokenOf(1024), {
      operationId: "op-refund",
      mintUrl: MINT,
    });

    expect(result.success).toBe(true);
    expect(reclaimOfflineSend).toHaveBeenCalledWith("op-refund");
    expect(receiveToken).not.toHaveBeenCalled();
  });

  it("settles and reports an already-spent no-swap token", async () => {
    const finalizeOfflineSend = vi.fn(async () => {});
    const receiveToken = vi.fn();
    const spender = new CashuSpender(
      createWallet({
        reclaimOfflineSend: async () => "already-spent",
        finalizeOfflineSend,
        receiveToken,
      }),
      createStorage()
    );

    const result = await spender.recoverOutgoingToken(tokenOf(1024), {
      operationId: "op-spent",
      mintUrl: MINT,
    });

    expect(result.success).toBe(false);
    expect(result.message).toMatch(/already spent/i);
    expect(finalizeOfflineSend).toHaveBeenCalledWith("op-spent");
    expect(receiveToken).not.toHaveBeenCalled();
  });
});

describe("storage bookkeeping", () => {
  it("keeps the offline operation with the recovery record", async () => {
    const entries: XCashuTokenEntry[] = [];
    const wallet = createWallet({
      getBalances: async () => ({ [MINT]: 10_000 }),
      getMintUnits: () => ({ [MINT]: "sat" }),
      sendTokenOffline: async () => ({
        token: tokenOf(1024),
        mintUrl: MINT,
        amount: 1024,
        mode: "offline",
        operationId: "op-record",
      }),
    });
    const storage = createStorage({
      addXcashuToken: (baseUrl, token, offline) => {
        entries.push({ baseUrl, token, createdAt: Date.now(), tryCount: 0, offline });
      },
    });
    const manager = new BalanceManager(wallet, storage);

    await manager.createProviderToken({
      mintUrl: MINT,
      baseUrl: BASE_URL,
      amount: 1000,
    });

    expect(entries).toHaveLength(1);
    expect(entries[0]?.offline).toEqual({
      operationId: "op-record",
      mintUrl: MINT,
    });
  });
});
