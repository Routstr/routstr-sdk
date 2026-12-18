/**
 * Unit tests: why Cashu funding could not be assembled.
 *
 * Two causes are not wallet exhaustion and both are recoverable by paying a
 * Lightning invoice instead of sending a Cashu token:
 *
 * - the wallet is funded, but not on a mint the provider advertises;
 * - the mint the provider accepts is rate-limiting the provider upstream.
 *
 * The second used to collapse into `InsufficientBalanceError` with
 * `maxMintBalance: 0`, because rate-limited mints were folded into
 * `excludeMints` and the shortfall check only counted mints the provider does
 * NOT accept. Callers then went hunting for balance they already had.
 */

import { describe, expect, it, vi } from "vitest";
import { BalanceManager } from "../../wallet/BalanceManager";
import { CashuSpender } from "../../wallet/CashuSpender";
import { InsufficientBalanceError, ProviderMintBalanceError } from "../../core/errors";
import type { DiscoveryAdapter } from "../../discovery/interfaces";
import type { StorageAdapter, WalletAdapter } from "../../wallet/interfaces";

const PROVIDER = "https://routstr.cypherpunk.today/";
const MINIBITS = "https://mint.minibits.cash/Bitcoin";
const CUBABITCOIN = "https://mint.cubabitcoin.org";
const CASHU_CZ = "https://cashu.cz";

// cypherpunk accepts cubabitcoin and cashu.cz, never minibits.
const discovery = {
  getCachedMints: () => ({ [PROVIDER]: [CUBABITCOIN, CASHU_CZ] }),
} as unknown as DiscoveryAdapter;

function storage() {
  return {
    getApiKey: (baseUrl: string) =>
      baseUrl.replace(/\/$/, "") === PROVIDER.replace(/\/$/, "")
        ? { key: "sk-test", balance: 0, lastUsed: null }
        : null,
    getApiKeyDistribution: () => [],
    getAllApiKeys: () => [],
    getXcashuTokens: () => ({}),
    addXcashuToken: () => {},
    removeXcashuToken: () => {},
    getCachedReceiveTokens: () => [],
    setCachedReceiveTokens: () => {},
    flush: async () => {},
  } as unknown as StorageAdapter;
}

function wallet(
  balances: Record<string, number>,
  sendToken = vi.fn(async (mint: string) => `token:${mint}`),
) {
  return {
    getBalances: async () => balances,
    getMintUnits: () =>
      Object.fromEntries(Object.keys(balances).map((m) => [m, "sat"])) as Record<
        string,
        "sat"
      >,
    getActiveMintUrl: () => CUBABITCOIN,
    sendToken,
    receiveToken: async () => ({ success: true, amount: 100, unit: "sat" }),
    checkTokenProofsSpent: async () => new Set<string>(),
  } as unknown as WalletAdapter;
}

/** The exact body routstr-core sends when the node's mint throttles it. */
const RATE_LIMITED_BODY = JSON.stringify({
  error: {
    message: "Cashu mint is rate-limiting requests; retry later",
    type: "mint_rate_limited",
    code: "cashu_mint_rate_limited",
  },
  request_id: "54ca081a-7657-41d6-a096-61ae9c94c80b",
});

describe("funding unavailable: reason classification", () => {
  it("reports a throttled accepted mint instead of exhaustion", async () => {
    const sendToken = vi.fn(async (mint: string) => `token:${mint}`);
    const manager = new BalanceManager(
      wallet({ [CUBABITCOIN]: 500 }, sendToken),
      storage(),
      discovery,
    );

    const result = await manager.createProviderToken({
      mintUrl: CUBABITCOIN,
      baseUrl: PROVIDER,
      amount: 100,
      excludeMints: [CUBABITCOIN],
      rateLimitedMints: [CUBABITCOIN],
    });

    expect(sendToken).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.fundingUnavailable).toBe("rate-limited-mint");
    // Not the incompatible-mint case: this mint is advertised and funded.
    expect(result.providerMintsShort).toBeFalsy();
    expect(result.maxMintUrl).toBe(CUBABITCOIN);
    expect(result.maxMintBalance).toBe(500);
    expect(result.error).toMatch(/rate-limiting/);
  });

  it.each([CASHU_CZ, MINIBITS])("a larger excluded or incompatible mint (%s) cannot mask a throttle", async (other) => {
    const manager = new BalanceManager(
      wallet({ [CUBABITCOIN]: 300, [other]: 500 }), storage(), discovery,
    );
    const result = await manager.createProviderToken({
      mintUrl: CUBABITCOIN, baseUrl: PROVIDER, amount: 100,
      excludeMints: [CUBABITCOIN, CASHU_CZ], rateLimitedMints: [CUBABITCOIN],
    });
    expect(result).toMatchObject({
      success: false, fundingUnavailable: "rate-limited-mint",
      maxMintUrl: CUBABITCOIN, maxMintBalance: 300,
    });
    expect(result.providerMintsShort).toBeFalsy();
  });

  it("keeps the incompatible-mint reason distinct", async () => {
    const manager = new BalanceManager(
      wallet({ [MINIBITS]: 434, [CUBABITCOIN]: 63 }),
      storage(),
      discovery,
    );

    const result = await manager.createProviderToken({
      mintUrl: MINIBITS,
      baseUrl: PROVIDER,
      amount: 105,
    });

    expect(result.providerMintsShort).toBe(true);
    expect(result.fundingUnavailable).toBe("no-compatible-mint");
    expect(result.maxMintUrl).toBe(CUBABITCOIN);
  });

  it("claims nothing when the funds are simply not there", async () => {
    const manager = new BalanceManager(
      wallet({ [CUBABITCOIN]: 63, [CASHU_CZ]: 63 }),
      storage(),
      discovery,
    );

    const result = await manager.createProviderToken({
      mintUrl: CUBABITCOIN,
      baseUrl: PROVIDER,
      amount: 105,
    });

    // Genuine shortfall across acceptable mints: no Lightning story to tell.
    expect(result.success).toBe(false);
    expect(result.providerMintsShort).toBeFalsy();
    expect(result.fundingUnavailable).toBeUndefined();
    expect(result.insufficientBalance).toBe(true);
    expect(result.error).toBe(
      "Need 105 sats on a mint this provider accepts; accepted mints hold 126 sats, largest 63 sats on https://mint.cubabitcoin.org, but no single mint covers it."
    );
  });

  it("does not call a rate limit what the throttled mint cannot cover", async () => {
    const manager = new BalanceManager(
      wallet({ [CUBABITCOIN]: 40, [CASHU_CZ]: 70 }),
      storage(),
      discovery,
    );

    const result = await manager.createProviderToken({
      mintUrl: CUBABITCOIN,
      baseUrl: PROVIDER,
      amount: 105,
      excludeMints: [CUBABITCOIN],
      rateLimitedMints: [CUBABITCOIN],
    });

    // Throttled or not, 40 sats cannot fund 105, so the reason must stay absent.
    expect(result.fundingUnavailable).toBeUndefined();
    expect(result.insufficientBalance).toBe(true);
    expect(result.error).toBe(
      "Need 105 sats on a mint this provider accepts; have 40 sats on https://mint.cubabitcoin.org (accepted, rate-limiting requests) and 70 sats on other accepted mints. Short by 35 sats."
    );
  });
});

describe("funding unavailable: through topUp", () => {
  const providerFetch = () => async () =>
    new Response(RATE_LIMITED_BODY, {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });

  it("names the throttle on the first top-up and on subsequent calls", async () => {
    const manager = new BalanceManager(
      wallet({ [CUBABITCOIN]: 500 }),
      storage(),
      discovery,
      undefined,
      undefined,
      providerFetch,
    );

    const first = await manager.topUp({
      mintUrl: CUBABITCOIN,
      baseUrl: PROVIDER,
      amount: 100,
    });
    // The node reported the throttle itself; the marker is now recorded.
    expect(first).toMatchObject({
      success: false, fundingUnavailable: "rate-limited-mint",
      required: 100, available: 500, maxMintUrl: CUBABITCOIN, maxMintBalance: 500,
    });
    expect(first.message).toMatch(/rate-limiting/);

    const second = await manager.topUp({
      mintUrl: CUBABITCOIN,
      baseUrl: PROVIDER,
      amount: 100,
    });
    expect(second.success).toBe(false);
    expect(second.fundingUnavailable).toBe("rate-limited-mint");
    expect(second.providerMintsShort).toBeFalsy();
    expect(second.maxMintUrl).toBe(CUBABITCOIN);
  });
});

describe("funding unavailable: creates carry it too", () => {
  it("surfaces the reason on the thrown insufficient-balance error", async () => {
    const manager = new BalanceManager(
      wallet({ [CUBABITCOIN]: 500 }),
      storage(),
      discovery,
    );
    // Drive the create path's spender directly so the throw shape is asserted.
    const spender = new CashuSpender(
      wallet({ [CUBABITCOIN]: 500 }),
      storage(),
      discovery,
      manager,
    );

    const failure = await spender
      .spend({
        enclavaMode: "off",
        mintUrl: CUBABITCOIN,
        baseUrl: PROVIDER,
        amount: 100,
        excludeMints: [CUBABITCOIN],
        rateLimitedMints: [CUBABITCOIN],
      })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(InsufficientBalanceError);
    expect(
      (failure as InsufficientBalanceError).fundingUnavailable,
    ).toBe("rate-limited-mint");
    // It is not the incompatible-mint error, which routes to another provider.
    expect(failure).not.toBeInstanceOf(ProviderMintBalanceError);
  });
});
