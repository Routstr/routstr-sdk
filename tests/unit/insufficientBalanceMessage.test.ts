/**
 * Unit tests: insufficient-balance wording.
 *
 * The old message reported the whole wallet total as "available" and then the
 * largest mint as "Largest mint balance" — even when that largest mint was the
 * one the request could not spend from (rate-limited or excluded). So a wallet
 * with 40035 sats on a throttled minibits and 2 sats elsewhere said:
 *
 *   "Insufficient balance: need 49 sats, have 40037 sats available.
 *    Largest mint balance: 40035 sats from https://mint.minibits.cash/Bitcoin"
 *
 * The message must instead separate what this request can spend from sats it
 * cannot, and end with the real shortfall.
 */

import { describe, expect, it, vi } from "vitest";
import { BalanceManager } from "../../wallet/BalanceManager";
import { CashuSpender } from "../../wallet/CashuSpender";
import { InsufficientBalanceError, formatMintShortfall } from "../../core/errors";
import type { DiscoveryAdapter } from "../../discovery/interfaces";
import type { StorageAdapter, WalletAdapter } from "../../wallet/interfaces";

const PROVIDER = "https://ai.redsh1ft.com/";
const MINIBITS = "https://mint.minibits.cash/Bitcoin";
const CUBABITCOIN = "https://mint.cubabitcoin.org";

const discovery = {
  getCachedMints: () => ({ [PROVIDER]: [MINIBITS, CUBABITCOIN] }),
} as unknown as DiscoveryAdapter;

const storage = {
  getApiKey: () => ({ key: "sk-test", balance: 0, lastUsed: null }),
  getApiKeyDistribution: () => [],
  getAllApiKeys: () => [],
  getXcashuTokens: () => ({}),
  addXcashuToken: () => {},
  removeXcashuToken: () => {},
  getCachedReceiveTokens: () => [],
  setCachedReceiveTokens: () => {},
  flush: async () => {},
} as unknown as StorageAdapter;

function wallet(balances: Record<string, number>) {
  return {
    getBalances: async () => balances,
    getMintUnits: () =>
      Object.fromEntries(Object.keys(balances).map((m) => [m, "sat"])) as Record<
        string,
        "sat"
      >,
    getActiveMintUrl: () => MINIBITS,
    sendToken: vi.fn(async (mint: string) => `token:${mint}`),
    receiveToken: async () => ({ success: true, amount: 100, unit: "sat" }),
    checkTokenProofsSpent: async () => new Set<string>(),
  } as unknown as WalletAdapter;
}

describe("formatMintShortfall", () => {
  it("names the excluded accepted mint and the usable sats instead of calling everything available", () => {
    expect(
      formatMintShortfall({
        required: 49,
        usableSats: 2,
        largestUsableMint: { mintUrl: CUBABITCOIN, sats: 2 },
        held: [{ mintUrl: MINIBITS, sats: 40035, reason: "excluded" }],
        providerBaseUrl: PROVIDER,
      })
    ).toBe(
      `Need 49 sats on a mint this provider accepts; have 40035 sats on ${MINIBITS} ` +
        `(accepted, excluded for this request) and 2 sats on other accepted mints. ` +
        "Short by 47 sats."
    );
  });

  it("names a rate-limiting mint as unusable and asks for a retry", () => {
    expect(
      formatMintShortfall({
        required: 49,
        usableSats: 2,
        held: [{ mintUrl: MINIBITS, sats: 40035, reason: "rate-limited" }],
        rateLimitedMint: { mintUrl: MINIBITS, sats: 40035 },
        providerBaseUrl: PROVIDER,
      })
    ).toBe(
      `Mint ${MINIBITS} is rate-limiting requests right now: 40035 sats there are ` +
        "unusable until it recovers, other accepted mints hold 2 sats, and this request " +
        "needs 49 sats. Retry in a moment, or add funds on another mint this provider accepts."
    );
  });

  it("names funds on a mint the provider does not accept", () => {
    expect(
      formatMintShortfall({
        required: 105,
        usableSats: 63,
        largestUsableMint: { mintUrl: CUBABITCOIN, sats: 63 },
        unaccepted: [{ mintUrl: MINIBITS, sats: 434 }],
        providerBaseUrl: PROVIDER,
      })
    ).toBe(
      `Need 105 sats on a mint this provider accepts; have 434 sats on ${MINIBITS} ` +
        `(not accepted by ${PROVIDER}) and 63 sats on other accepted mints. Short by 42 sats.`
    );
  });

  it("does not claim a shortfall when the sats exist but no single mint covers the amount", () => {
    expect(
      formatMintShortfall({
        required: 105,
        usableSats: 126,
        largestUsableMint: { mintUrl: CUBABITCOIN, sats: 63 },
        providerBaseUrl: PROVIDER,
      })
    ).toBe(
      "Need 105 sats on a mint this provider accepts; accepted mints hold 126 sats, " +
        `largest 63 sats on ${CUBABITCOIN}, but no single mint covers it.`
    );
  });
});

describe("BalanceManager shortfall wording", () => {
  it("reports the excluded mint's sats as held, not available (the minibits rotation case)", async () => {
    const manager = new BalanceManager(
      wallet({ [MINIBITS]: 40035, [CUBABITCOIN]: 2 }),
      storage,
      discovery
    );

    const result = await manager.createProviderToken({
      mintUrl: MINIBITS,
      baseUrl: PROVIDER,
      amount: 49,
      excludeMints: [MINIBITS],
    });

    expect(result.success).toBe(false);
    expect(result.insufficientBalance).toBe(true);
    expect(result.error).toBe(
      `Need 49 sats on a mint this provider accepts; have 40035 sats on ${MINIBITS} ` +
        `(accepted, excluded for this request) and 2 sats on other accepted mints. ` +
        "Short by 47 sats."
    );
    expect(result.error).not.toContain("sats available");
  });

  it("explains a rate-limited accepted mint with the concrete balances", async () => {
    const manager = new BalanceManager(
      wallet({ [MINIBITS]: 40035, [CUBABITCOIN]: 2 }),
      storage,
      discovery
    );

    const result = await manager.createProviderToken({
      mintUrl: MINIBITS,
      baseUrl: PROVIDER,
      amount: 49,
      excludeMints: [MINIBITS],
      rateLimitedMints: [MINIBITS],
    });

    expect(result.fundingUnavailable).toBe("rate-limited-mint");
    expect(result.error).toBe(
      `Mint ${MINIBITS} is rate-limiting requests right now: 40035 sats there are ` +
        "unusable until it recovers, other accepted mints hold 2 sats, and this request " +
        "needs 49 sats. Retry in a moment, or add funds on another mint this provider accepts."
    );
  });
});

describe("CashuSpender keeps the breakdown instead of rebuilding it from the wallet total", () => {
  it("throws the BalanceManager wording, not the unfiltered wallet snapshot", async () => {
    const w = wallet({ [MINIBITS]: 40035, [CUBABITCOIN]: 2 });
    const manager = new BalanceManager(w, storage, discovery);
    const spender = new CashuSpender(w, storage, discovery, manager);

    const error = await spender
      .spend({
        mintUrl: MINIBITS,
        amount: 49,
        baseUrl: PROVIDER,
        excludeMints: [MINIBITS],
      })
      .catch((e) => e);

    expect(error).toBeInstanceOf(InsufficientBalanceError);
    expect(error.message).toBe(
      `Need 49 sats on a mint this provider accepts; have 40035 sats on ${MINIBITS} ` +
        `(accepted, excluded for this request) and 2 sats on other accepted mints. ` +
        "Short by 47 sats."
    );
    expect(error.message).not.toContain("have 40037 sats available");
  });
});
