/**
 * Behavior tests for the `mint_error` (HTTP 422) handling across the SDK.
 *
 * The parser (`parseCoreError`) and `shouldFailoverToAnotherMint` have their own
 * unit tests — these cover the *actual* behavior changes from the
 * handle-core-error-codes task:
 *
 * - `RoutstrClient._handleErrorResponse` detects `mint_error`, does NOT treat
 *   the credential as spent (it was never consumed — the mint rejected the
 *   melt), lets the bootstrap-token recovery path restore the sats, skips the
 *   pointless refund against the same failing mint, fails over to the next
 *   provider, and throws `MintError` (not a generic
 *   `ProviderError`/`FailoverError`) when every provider is exhausted.
 * - `MintError` class carries the base URL, 422 status, mint URL, stable
 *   code, parsed error, and request ID.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { RoutstrClient } from "../../client/RoutstrClient";
import { MintError } from "../../core/errors";
import type { DiscoveryAdapter } from "../../discovery/interfaces";
import type { StorageAdapter, WalletAdapter } from "../../wallet/interfaces";
import type { Model } from "../../core/types";

const BASE_URL = "https://provider.example.com/";
const SECOND_BASE_URL = "https://provider2.example.com/";
const MINT_URL = "https://mint.example.com";
const SECOND_MINT_URL = "https://mint2.example.com";
const FALLBACK_MINT_URL = "https://mint3.example.com";
const API_KEY = "stored-api-key";
const MINT_ERROR_BODY = JSON.stringify({
  error: {
    type: "mint_error",
    code: "cashu_foreign_mint_swap_failed",
    message: "Foreign mint swap failed",
  },
  request_id: "req-422",
});
const UNTRUSTED_MINT_BODY = JSON.stringify({
  error: {
    type: "untrusted_mint",
    code: "cashu_untrusted_source_mint",
    message: "Source mint is not trusted",
  },
  request_id: "req-untrusted",
});
const FEES_EXCEED_BODY = JSON.stringify({
  error: {
    type: "mint_error",
    code: "cashu_token_swap_fees_exceed_amount",
    message: "Swap fees exceed token amount",
  },
  request_id: "req-422b",
});

const createWallet = (overrides?: Partial<WalletAdapter>): WalletAdapter => ({
  getBalances: async () => ({}),
  getMintUnits: () => ({}),
  getActiveMintUrl: () => null,
  sendToken: async () => "token",
  receiveToken: async () => ({ success: true, amount: 100, unit: "sat" }),
  ...overrides,
});

const createStorage = (overrides?: Partial<StorageAdapter>) => {
  const removedXcashu: Array<[string, string]> = [];
  let cached: ReturnType<StorageAdapter["getCachedReceiveTokens"]> = [];
  const removedApiKeys: string[] = [];
  return {
    storage: {
      getXcashuTokens: () => ({}),
      getXcashuTokensForBaseUrl: () => [],
      addXcashuToken: () => {},
      removeXcashuToken: (baseUrl: string, token: string) => {
        removedXcashu.push([baseUrl, token]);
      },
      clearXcashuTokensForBaseUrl: () => {},
      updateXcashuTokenTryCount: () => {},
      getApiKeyDistribution: () => [],
      removeApiKey: (baseUrl: string) => {
        removedApiKeys.push(baseUrl);
      },
      saveProviderInfo: () => {},
      getProviderInfo: () => null,
      getApiKey: (baseUrl: string) =>
        baseUrl === BASE_URL
          ? { key: API_KEY, baseUrl: BASE_URL, balance: 42, lastUsed: null }
          : null,
      setApiKey: () => {},
      updateApiKeyBalance: () => {},
      touchApiKeyLastUsed: () => {},
      getAllApiKeys: () => [],
      getChildKey: () => null,
      setChildKey: () => {},
      updateChildKeyBalance: () => {},
      removeChildKey: () => {},
      getAllChildKeys: () => [],
      getCachedReceiveTokens: () => cached,
      setCachedReceiveTokens: (entries: Parameters<StorageAdapter["setCachedReceiveTokens"]>[0]) => {
        cached = entries.map(entry => ({ ...entry, createdAt: entry.createdAt ?? Date.now() }));
      },
      ...overrides,
    },
    removedXcashu,
    removedApiKeys,
  };
};

const createDiscovery = (
  overrides?: Partial<DiscoveryAdapter>
): DiscoveryAdapter => ({
  getCachedModels: () => ({}),
  setCachedModels: () => {},
  getCachedMints: () => ({}),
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
  ...overrides,
});

const makeModel = (): Model =>
  ({
    id: "gpt-4o-mini",
    name: "GPT-4o Mini",
    sats_pricing: { prompt: 1, completion: 1, max_cost: 100 },
  }) as Model;

const errorParams = (token: string) => ({
  path: "/v1/chat/completions",
  method: "POST",
  body: { messages: [] },
  selectedModel: makeModel(),
  baseUrl: BASE_URL,
  mintUrl: MINT_URL,
  token,
  requiredSats: 100,
  headers: {},
  baseHeaders: {},
  tinfoilEnabled: false,
});

describe("RoutstrClient._handleErrorResponse — mint_error (422)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("apikeys mode: does not remove the key and skips the refund against the failing mint", async () => {
    const { storage, removedApiKeys } = createStorage();
    const client = new RoutstrClient(
      createWallet(),
      storage,
      createDiscovery(),
      "ERROR",
      "apikeys"
    );
    const balanceManager = (client as any).balanceManager;
    const getTokenBalanceSpy = vi
      .spyOn(balanceManager, "getTokenBalance")
      .mockResolvedValue({
        balanceUnknown: true,
        isInvalidApiKey: false,
        amount: 0,
        unit: "sat",
      });
    const refundSpy = vi
      .spyOn(balanceManager, "refundApiKey")
      .mockResolvedValue({ success: true });

    const promise = (client as any)._handleErrorResponse(
      errorParams(API_KEY),
      API_KEY,
      422,
      "req-422",
      MINT_ERROR_BODY,
      0
    );

    await expect(promise).rejects.toBeInstanceOf(MintError);
    // The key's balance is intact (mint rejected the melt) — keep it.
    expect(removedApiKeys).toEqual([]);
    // A refund would melt at the same failing mint → skip it entirely.
    expect(getTokenBalanceSpy).not.toHaveBeenCalled();
    expect(refundSpy).not.toHaveBeenCalled();
  });

  it("apikeys mode: does not remove the key for fee-exceeds-amount either (sats are intact)", async () => {
    const { storage, removedApiKeys } = createStorage();
    const client = new RoutstrClient(
      createWallet(),
      storage,
      createDiscovery(),
      "ERROR",
      "apikeys"
    );

    const promise = (client as any)._handleErrorResponse(
      errorParams(API_KEY),
      API_KEY,
      422,
      "req-422b",
      FEES_EXCEED_BODY,
      0
    );

    await expect(promise).rejects.toBeInstanceOf(MintError);
    expect(removedApiKeys).toEqual([]);
  });

});

describe("untrusted source mint failover", () => {
  afterEach(() => vi.restoreAllMocks());

  it("does not spend from another mint when recovery fails", async () => {
    const { storage, removedXcashu } = createStorage();
    const client = new RoutstrClient(
      createWallet({
        receiveToken: async () => ({ success: false, error: "not recovered" }),
      }),
      storage,
      createDiscovery(),
      "ERROR",
      "apikeys"
    );
    const spendSpy = vi.spyOn(client as any, "_spendToken");
    vi.spyOn(client.getBalanceManager(), "getTokenBalance").mockResolvedValue({
      amount: 0, reserved: 0, unit: "sat", balanceUnknown: false,
    } as any);
    vi.spyOn(client.getBalanceManager(), "refundApiKey").mockResolvedValue({
      success: false, message: "refund failed",
    } as any);

    await expect(
      (client as any)._handleErrorResponse(
        errorParams("cashu_unrecovered"),
        "cashu_unrecovered",
        400,
        "req-untrusted",
        UNTRUSTED_MINT_BODY,
        0
      )
    ).rejects.toThrow();

    expect(spendSpy).not.toHaveBeenCalled();
    expect(removedXcashu).toEqual([]);
    // The failed bootstrap token never matched the stored canonical key, so
    // that key must survive for the next request.
    expect(storage.getApiKey(BASE_URL)?.key).toBe(API_KEY);
  });
});

describe("bootstrap mint retry", () => {
  it.each([
    ["cashu_foreign_mint_swap_failed", MINT_ERROR_BODY, 422],
    ["cashu_untrusted_source_mint", UNTRUSTED_MINT_BODY, 400],
  ])(
    "recovers the bootstrap token and retries the selected mint's exclusion (%s)",
    async (_code, errorBody, status) => {
      const bootstrap = "cashu_bootstrap_token";
      const { storage, removedApiKeys } = createStorage({
        getApiKey: (baseUrl: string) =>
          baseUrl === BASE_URL
            ? { key: bootstrap, baseUrl: BASE_URL, balance: 100, lastUsed: null }
            : null,
      });
      const client = new RoutstrClient(
        createWallet(),
        storage,
        createDiscovery(),
        "ERROR",
        "apikeys"
      );
      vi.spyOn(client.getBalanceManager(), "getTokenBalance").mockResolvedValue({
        amount: 100, reserved: 0, unit: "sat", balanceUnknown: false,
      } as any);
      vi.spyOn(client.getBalanceManager(), "refundApiKey").mockResolvedValue({
        success: false, message: "refund failed",
      } as any);
      const spendSpy = vi.spyOn(client as any, "_spendToken").mockResolvedValue({
        token: "cashu_fresh",
        tokenBalance: 100,
        tokenBalanceUnit: "sat",
        tokenBalanceUnknown: false,
        selectedMintUrl: FALLBACK_MINT_URL,
      });
      const requestSpy = vi
        .spyOn(client as any, "_makeRequest")
        .mockResolvedValue(new Response("ok", { status: 200 }));

      const response = await (client as any)._handleErrorResponse(
        { ...errorParams(bootstrap), selectedMintUrl: SECOND_MINT_URL },
        bootstrap,
        status,
        "req-mint-retry",
        errorBody,
        0
      );

      expect(response.status).toBe(200);
      // The selected mint is what failed; the default mint must not be
      // excluded in its place.
      expect(spendSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          baseUrl: BASE_URL,
          excludeMints: [SECOND_MINT_URL],
        })
      );
      expect(requestSpy).toHaveBeenCalledOnce();
      expect(requestSpy.mock.calls[0][0]).toMatchObject({
        baseUrl: BASE_URL,
        token: "cashu_fresh",
        excludeMints: [SECOND_MINT_URL],
      });
      // Successful recovery of the bootstrap credential removes that key.
      expect(removedApiKeys).toEqual([BASE_URL]);
    }
  );
});

describe("MintError class", () => {
  it("defaults statusCode to 422 and carries code/parsed error/request ID", () => {
    const parsedError = {
      type: "mint_error",
      code: "cashu_foreign_mint_swap_failed",
      message: "Foreign mint swap failed",
      raw: false,
    };
    const err = new MintError({
      baseUrl: BASE_URL,
      mintUrl: MINT_URL,
      code: parsedError.code,
      parsedError,
      requestId: "req-422",
    });

    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("MintError");
    expect(err.statusCode).toBe(422);
    expect(err.baseUrl).toBe(BASE_URL);
    expect(err.mintUrl).toBe(MINT_URL);
    expect(err.code).toBe("cashu_foreign_mint_swap_failed");
    expect(err.requestId).toBe("req-422");
    expect(err.message).toContain("Foreign mint swap failed");
  });

  it("falls back to a stable default message when no message is provided", () => {
    const err = new MintError({ baseUrl: BASE_URL });
    expect(err.message).toContain("Cashu mint rejected the token");
    expect(err.statusCode).toBe(422);
  });
});
