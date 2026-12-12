import { TEST_MODEL_PATH_POLICY } from "./modelPathPolicyFixture";
/**
 * A pinned x-routstr-model-path selector is only guaranteed valid on the node
 * that advertised it, so failing a pinned request over to a different
 * provider would send a selector the new node may not accept and get 404
 * invalid_model_path back (observed against a live node:
 * "Model 'deepseek-v4.1-flash' is not routable through provider 5").
 *
 * These tests pin that behavior on RoutstrClient._handleErrorResponse.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoutstrClient } from "../../client/RoutstrClient";
import { isModelPathExhaustedError } from "../../core/errors";
import {
  clearModelPathsCache,
  DEEPSEEK_AUTO_NODE_URLS,
  modelPathCandidateKey,
} from "../../utils/modelPaths";
import type { DiscoveryAdapter } from "../../discovery/interfaces";
import type { StorageAdapter, WalletAdapter } from "../../wallet/interfaces";
import type { Model } from "../../core/types";

const BASE_URL = "https://ai.redsh1ft.com/";
const MINT_URL = "https://mint.example.com";
const TOKEN = "cashu_token_123";
const SELECTOR =
  "url=https%3A%2F%2Fapi.deepseek.com&model-id=deepseek-v4.1-flash";
const INVALID_MODEL_PATH_BODY = JSON.stringify({
  error: {
    message: "Model 'deepseek-v4.1-flash' is not routable through provider 5",
    type: "invalid_model_path",
    code: 404,
  },
  request_id: "req-1",
});

// Whitelisted upstream routes, as advertised on GET /v1/models/paths.
const DEEPSEEK_SEL =
  "url=https%3A%2F%2Fopenrouter.ai%2Fapi%2Fv1&model-id=deepseek-v4.1-flash&endpoint=deepseek";
const FIREWORKS_SEL =
  "url=https%3A%2F%2Fopenrouter.ai%2Fapi%2Fv1&model-id=deepseek-v4.1-flash&endpoint=fireworks";

const pathsPayload = (selectors: string[]) => ({
  data: [
    {
      id: "deepseek-v4.1-flash",
      paths: selectors.map((path) => ({
        path,
        provider: { slug: "openrouter", type: "openrouter" },
        endpoint: null,
        model: {
          sats_pricing: { prompt: 0.001, completion: 0.001, max_cost: 700 },
        },
      })),
    },
  ],
  updated_at: null,
});

const createWallet = (): WalletAdapter => ({
  getBalances: async () => ({}),
  getMintUnits: () => ({}),
  getActiveMintUrl: () => null,
  sendToken: async () => "token",
  receiveToken: async () => ({ success: true, amount: 100, unit: "sat" }),
});

const createStorage = (): StorageAdapter =>
  ({
    getXcashuTokens: () => ({}),
    getXcashuTokensForBaseUrl: () => [],
    addXcashuToken: () => {},
    removeXcashuToken: () => {},
    clearXcashuTokensForBaseUrl: () => {},
    updateXcashuTokenTryCount: () => {},
    getApiKeyDistribution: () => [],
    removeApiKey: () => {},
    saveProviderInfo: () => {},
    getProviderInfo: () => null,
    getApiKey: () => null,
    setApiKey: () => {},
    updateApiKeyBalance: () => {},
    touchApiKeyLastUsed: () => {},
    getAllApiKeys: () => [],
    getChildKey: () => null,
    setChildKey: () => {},
    updateChildKeyBalance: () => {},
    removeChildKey: () => {},
    getAllChildKeys: () => [],
    getCachedReceiveTokens: () => [],
    setCachedReceiveTokens: () => {},
  }) as StorageAdapter;

const createDiscovery = (
  overrides?: Partial<DiscoveryAdapter>
): DiscoveryAdapter =>
  ({
    getModelIdMappings: () => null,
    setModelIdMappings: () => {},
    getModelIdMappingsEvent: () => null,
    setModelIdMappingsEvent: () => {},
    getModelPathWhitelist: () => TEST_MODEL_PATH_POLICY,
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
  }) as DiscoveryAdapter;

const makeModel = (): Model =>
  ({
    id: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    sats_pricing: { prompt: 1, completion: 1, max_cost: 100 },
  }) as Model;

const errorParams = (baseHeaders: Record<string, string>) => ({
  path: "/v1/chat/completions",
  method: "POST",
  body: { messages: [] },
  selectedModel: makeModel(),
  baseUrl: BASE_URL,
  mintUrl: MINT_URL,
  token: TOKEN,
  requiredSats: 100,
  headers: {},
  baseHeaders,
  tinfoilEnabled: false,
});

function makeClient(discovery?: DiscoveryAdapter) {
  return new RoutstrClient(
    createWallet(),
    createStorage(),
    discovery ?? createDiscovery(),
    "ERROR",
    "apikeys"
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  // Unit tests must never reach the network. `_handleErrorResponse` resolves
  // the failover model through ProviderManager.getModelForProvider, which
  // fetches `<provider>/v1/info` unless the test stubs it. A real fetch has no
  // egress in CI and hangs until vitest kills the test (5000 ms timeout),
  // which is how this suite failed there while the assertions themselves were
  // fine. Tests that need transport stub it themselves with vi.stubGlobal.
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      throw new Error(
        `unexpected network request in unit test: ${String(input)}`
      );
    })
  );
});

describe("RoutstrClient pinned model-path failover", () => {
  it("never fails a pinned request over to another provider", async () => {
    const client = makeClient();
    const findNext = vi.spyOn(
      (client as any).providerManager,
      "findNextBestProvider"
    );

    await expect(
      (client as any)._handleErrorResponse(
        errorParams({ "x-routstr-model-path": SELECTOR }),
        TOKEN,
        404,
        "req-1",
        INVALID_MODEL_PATH_BODY
      )
    ).rejects.toThrow();

    expect(findNext).not.toHaveBeenCalled();
  });

  it("cools down the pinned path on the provider, not the model or provider", async () => {
    const client = makeClient();
    const markFailed = vi.spyOn(
      (client as any).providerManager,
      "markFailed"
    );

    await expect(
      (client as any)._handleErrorResponse(
        errorParams({ "x-routstr-model-path": SELECTOR }),
        TOKEN,
        404,
        "req-1",
        INVALID_MODEL_PATH_BODY
      )
    ).rejects.toThrow();

    expect(markFailed).toHaveBeenCalledWith(
      BASE_URL,
      expect.stringContaining("type=invalid_model_path"),
      "deepseek-v4.1-flash",
      // canonical path identity of SELECTOR
      "url=https%3A%2F%2Fapi.deepseek.com&model-id=deepseek-v4.1-flash"
    );
  });

  it("fails an auto-pinned request over to the next model-path node with a swapped selector", async () => {
    const NEXT_SELECTOR =
      "url=https%3A%2F%2Fopenrouter.ai%2Fapi%2Fv1&model-id=deepseek-v4.1-flash&endpoint=deepseek";
    const client = makeClient();
    const ranking = vi
      .spyOn((client as any).providerManager, "getModelPathProviderRanking")
      .mockResolvedValue([
        {
          baseUrl: "https://routstr.otrta.me/",
          selector: NEXT_SELECTOR,
          satsPricing: null,
          model: makeModel(),
        },
      ]);
    vi.spyOn(client as any, "_spendToken").mockResolvedValue({
      token: "fresh_token",
      selectedMintUrl: MINT_URL,
      tokenBalance: 100,
      tokenBalanceUnit: "sat",
      tokenBalanceUnknown: false,
    });
    const makeRequest = vi
      .spyOn(client as any, "_makeRequest")
      .mockResolvedValue(new Response("ok"));

    const params = {
      ...errorParams({ "x-routstr-model-path": SELECTOR }),
      autoModelPath: { selector: SELECTOR },
    };
    const response = await (client as any)._handleErrorResponse(
      params,
      TOKEN,
      404,
      "req-1",
      INVALID_MODEL_PATH_BODY
    );

    expect(response.status).toBe(200);
    // A route-scoped failure keeps the node's other routes in play: only
    // the failed candidate is excluded from the chain, never the whole
    // node.
    const [, rankingOptions] = ranking.mock.calls[0];
    expect([...(rankingOptions.excludeModelPaths ?? [])]).toEqual([
      modelPathCandidateKey(BASE_URL, SELECTOR),
    ]);
    expect(rankingOptions.excludeBaseUrl).toBeUndefined();
    const retry = makeRequest.mock.calls[0][0];
    expect(retry.triedModelPaths).toEqual([
      modelPathCandidateKey(BASE_URL, SELECTOR),
    ]);
    expect(retry.baseUrl).toBe("https://routstr.otrta.me/");
    // The retry pins the NEW node's selector; the failed node's selector is
    // never forwarded.
    expect(retry.baseHeaders["x-routstr-model-path"]).toBe(NEXT_SELECTOR);
    expect(retry.autoModelPath).toEqual({
      selector: NEXT_SELECTOR,
      satsPricing: undefined,
    });
    expect(
      new Headers(retry.headers).get("x-routstr-model-path")
    ).toBe(NEXT_SELECTOR);
  });

  it("fails on exhaustion instead of hopping unpinned when the policy forbids it", async () => {
    // Fourth-and-final consistency point for `fallback: "none"`: initial
    // selection, preflight funding, this upstream-error path and the
    // mint-balance path must all refuse the unpinned hop. This one used to
    // degrade to the generic price ranking.
    const client = makeClient();
    vi.spyOn(
      (client as any).providerManager,
      "getModelPathProviderRanking"
    ).mockResolvedValue([]);
    const findNext = vi.spyOn(
      (client as any).providerManager,
      "findNextBestProvider"
    );

    const outcome = await (client as any)
      ._handleErrorResponse(
        {
          ...errorParams({ "x-routstr-model-path": SELECTOR }),
          autoModelPath: { selector: SELECTOR, fallback: "none" },
        },
        TOKEN,
        404,
        "req-1",
        INVALID_MODEL_PATH_BODY
      )
      .catch((error: unknown) => error);

    expect(isModelPathExhaustedError(outcome)).toBe(true);
    expect(outcome).toMatchObject({
      modelId: "deepseek-v4.1-flash",
      phase: "upstream_failure",
    });
    // No unpinned candidate may even be computed.
    expect(findNext).not.toHaveBeenCalled();
  });

  it("keeps the exhaustion policy across a model-path hop", async () => {
    // The flag must travel with the pin. Dropping it on the first failover
    // would re-open the unpinned fallback exactly when a strict policy is
    // most likely to be exercised.
    const NEXT_SELECTOR =
      "url=https%3A%2F%2Fopenrouter.ai%2Fapi%2Fv1&model-id=deepseek-v4.1-flash&endpoint=deepseek";
    const client = makeClient();
    vi.spyOn(
      (client as any).providerManager,
      "getModelPathProviderRanking"
    ).mockResolvedValue([
      {
        baseUrl: "https://routstr.otrta.me/",
        selector: NEXT_SELECTOR,
        satsPricing: null,
        model: makeModel(),
      },
    ]);
    vi.spyOn(client as any, "_spendToken").mockResolvedValue({
      token: "fresh_token",
      selectedMintUrl: MINT_URL,
      tokenBalance: 100,
      tokenBalanceUnit: "sat",
      tokenBalanceUnknown: false,
    });
    const makeRequest = vi
      .spyOn(client as any, "_makeRequest")
      .mockResolvedValue(new Response("ok"));

    await (client as any)._handleErrorResponse(
      {
        ...errorParams({ "x-routstr-model-path": SELECTOR }),
        autoModelPath: { selector: SELECTOR, fallback: "none" },
      },
      TOKEN,
      404,
      "req-1",
      INVALID_MODEL_PATH_BODY
    );

    expect(makeRequest.mock.calls[0][0].autoModelPath).toMatchObject({
      selector: NEXT_SELECTOR,
      fallback: "none",
    });
  });

  it("does not revisit a node whose transport failed earlier in the same request", async () => {
    // A socket reset is a single strike now, so no cooldown holds the node out
    // of this request's failover chain: the request-local provider-wide
    // exclusion is what keeps a later hop off its remaining routes.
    const OTRTA = "https://routstr.otrta.me/";
    const THIRD = "https://c.example/";
    const OTRTA_SELECTOR =
      "url=https%3A%2F%2Fopenrouter.ai%2Fapi%2Fv1&model-id=deepseek-v4.1-flash&endpoint=deepseek";
    const THIRD_SELECTOR =
      "url=https%3A%2F%2Fopenrouter.ai%2Fapi%2Fv1&model-id=deepseek-v4.1-flash&endpoint=fireworks";
    const client = makeClient();
    const candidates = [
      // BASE_URL's second route is the cheapest, so any re-rank that forgets
      // BASE_URL already failed comes back to it.
      { baseUrl: BASE_URL, selector: SELECTOR, satsPricing: null, model: makeModel() },
      { baseUrl: OTRTA, selector: OTRTA_SELECTOR, satsPricing: null, model: makeModel() },
      { baseUrl: THIRD, selector: THIRD_SELECTOR, satsPricing: null, model: makeModel() },
    ];
    const ranking = vi
      .spyOn((client as any).providerManager, "getModelPathProviderRanking")
      .mockImplementation(async (_modelId: string, options: any) => {
        const excluded = new Set<string>(options?.excludeBaseUrls ?? []);
        if (options?.excludeBaseUrl) excluded.add(options.excludeBaseUrl);
        return candidates
          .filter(({ baseUrl }) => !excluded.has(baseUrl))
          .slice(0, 1);
      });
    vi.spyOn(client as any, "_spendToken").mockResolvedValue({
      token: "fresh_token",
      selectedMintUrl: MINT_URL,
      tokenBalance: 100,
      tokenBalanceUnit: "sat",
      tokenBalanceUnknown: false,
    });
    const makeRequest = vi
      .spyOn(client as any, "_makeRequest")
      .mockResolvedValue(new Response("ok"));

    // Hop 1: a socket reset on BASE_URL, so no HTTP status was produced.
    await (client as any)._handleErrorResponse(
      {
        ...errorParams({ "x-routstr-model-path": SELECTOR }),
        autoModelPath: { selector: SELECTOR },
      },
      TOKEN,
      -1,
      undefined,
      "ECONNRESET: socket hang up"
    );
    const hop2 = makeRequest.mock.calls[0][0];
    expect(hop2.baseUrl).toBe(OTRTA);
    expect([...hop2.failures.providerWideExclusions]).toEqual([BASE_URL]);

    // Hop 2: OTRTA resets too. Its re-rank must skip BASE_URL, not pin it.
    await (client as any)._handleErrorResponse(
      hop2,
      hop2.token,
      -1,
      undefined,
      "ECONNRESET: socket hang up"
    );
    const hop3 = makeRequest.mock.calls[1][0];
    expect(ranking.mock.calls[1][1].excludeBaseUrls).toContain(BASE_URL);
    expect(hop3.baseUrl).toBe(THIRD);
  });

  it("rewrites the retry body's model to the next node's selector spelling", async () => {
    // A node may advertise a route only under a variant spelling: the direct
    // Venice route exists solely as model-id=deepseek-v4-1-flash on
    // ai.redsh1ft.com while its catalog lists deepseek-v4.1-flash. The node
    // validates the pair byte for byte (400 invalid_request: "x-routstr-model-path
    // selects model 'deepseek-v4-1-flash' but the request asks for
    // 'deepseek-v4.1-flash'"), so the failover retry must carry the selector's
    // spelling in its body, not the failed hop's.
    const NEXT_SELECTOR =
      "url=https%3A%2F%2Fapi.venice.ai%2Fapi%2Fv1&model-id=deepseek-v4-1-flash";
    const client = makeClient();
    vi.spyOn(
      (client as any).providerManager,
      "getModelPathProviderRanking"
    ).mockResolvedValue([
      {
        baseUrl: "https://ai.redsh1ft.com/",
        selector: NEXT_SELECTOR,
        satsPricing: null,
        model: makeModel(),
      },
    ]);
    vi.spyOn(client as any, "_spendToken").mockResolvedValue({
      token: "fresh_token",
      selectedMintUrl: MINT_URL,
      tokenBalance: 100,
      tokenBalanceUnit: "sat",
      tokenBalanceUnknown: false,
    });
    const makeRequest = vi
      .spyOn(client as any, "_makeRequest")
      .mockResolvedValue(new Response("ok"));

    await (client as any)._handleErrorResponse(
      {
        ...errorParams({ "x-routstr-model-path": SELECTOR }),
        body: { messages: [], model: "deepseek-v4.1-flash" },
        autoModelPath: { selector: SELECTOR },
      },
      TOKEN,
      404,
      "req-1",
      INVALID_MODEL_PATH_BODY
    );

    const retry = makeRequest.mock.calls[0][0];
    expect(retry.body.model).toBe("deepseek-v4-1-flash");
    expect(retry.baseHeaders["x-routstr-model-path"]).toBe(NEXT_SELECTOR);
  });

  it("surfaces the error when an auto-pinned request has no model-path node left", async () => {
    const client = makeClient();
    vi.spyOn(
      (client as any).providerManager,
      "getModelPathProviderRanking"
    ).mockResolvedValue([]);

    await expect(
      (client as any)._handleErrorResponse(
        {
          ...errorParams({ "x-routstr-model-path": SELECTOR }),
          autoModelPath: { selector: SELECTOR },
        },
        TOKEN,
        404,
        "req-1",
        INVALID_MODEL_PATH_BODY
      )
    ).rejects.toThrow();
  });

  it("fails an auto-pinned request over UNPINNED when no model-path route is left (2026-10-12 incident)", async () => {
    // Incident: routstr.otrta.me advertised a single whitelisted route
    // (api.ppq.ai), whose upstream account ran dry (402 "Insufficient credit
    // on credit id …"); the other auto nodes were unreachable, the
    // model-path re-rank came back empty, and the request failed with
    // "All providers failed" while five ordinary providers served the model.
    const OTRTA = "https://routstr.otrta.me/";
    const PPQ_SELECTOR =
      "url=https%3A%2F%2Fapi.ppq.ai&model-id=deepseek-v4.1-flash";
    const HEALTHY = "https://llm.satsandsports.cash/";
    const client = makeClient();
    vi.spyOn(
      (client as any).providerManager,
      "getModelPathProviderRanking"
    ).mockResolvedValue([]);
    const findNext = vi
      .spyOn((client as any).providerManager, "findNextBestProvider")
      .mockReturnValue(HEALTHY);
    vi.spyOn(client as any, "_spendToken").mockResolvedValue({
      token: "fresh_token",
      selectedMintUrl: MINT_URL,
      tokenBalance: 100,
      tokenBalanceUnit: "sat",
      tokenBalanceUnknown: false,
    });
    const makeRequest = vi
      .spyOn(client as any, "_makeRequest")
      .mockResolvedValue(new Response("ok"));

    const response = await (client as any)._handleErrorResponse(
      {
        ...errorParams({ "X-Routstr-Model-Path": PPQ_SELECTOR }),
        baseUrl: OTRTA,
        body: { messages: [], model: "deepseek-v4.1-flash" },
        autoModelPath: { selector: PPQ_SELECTOR },
      },
      TOKEN,
      402,
      "req-1",
      JSON.stringify({
        error:
          "Insufficient credit on credit id 38b602db: this request requires a minimum balance of $0.0104 and your current balance is -$0.0004",
      })
    );

    expect(response.status).toBe(200);
    expect(findNext).toHaveBeenCalled();
    const retry = makeRequest.mock.calls[0][0] as any;
    expect(retry.baseUrl).toBe(HEALTHY);
    // A non-path node must never receive the failed node's selector.
    expect(retry.autoModelPath).toBeUndefined();
    for (const headers of [retry.baseHeaders, retry.headers]) {
      expect(
        Object.keys(headers ?? {}).map((h) => h.toLowerCase())
      ).not.toContain("x-routstr-model-path");
    }
  });

  it("surfaces the error when an auto-pinned request has no model-path node and no ordinary provider left", async () => {
    const client = makeClient();
    vi.spyOn(
      (client as any).providerManager,
      "getModelPathProviderRanking"
    ).mockResolvedValue([]);
    vi.spyOn(
      (client as any).providerManager,
      "findNextBestProvider"
    ).mockReturnValue(null);

    await expect(
      (client as any)._handleErrorResponse(
        {
          ...errorParams({ "x-routstr-model-path": SELECTOR }),
          autoModelPath: { selector: SELECTOR },
        },
        TOKEN,
        404,
        "req-1",
        INVALID_MODEL_PATH_BODY
      )
    ).rejects.toThrow();
  });

  it("keeps the auto-pin marker through routeRequest so failover is reachable", async () => {
    // Regression: routeRequest() used to drop autoModelPath before the initial
    // _makeRequest, so _handleErrorResponse mistook every SDK auto-pin for a
    // caller pin and never failed over. Drive the real
    // routeRequest -> _makeRequest -> _handleErrorResponse seam; only the
    // payment/accounting boundaries and transport are stubbed.
    const NEXT_SELECTOR =
      "url=https%3A%2F%2Fopenrouter.ai%2Fapi%2Fv1&model-id=deepseek-v4.1-flash&endpoint=deepseek";
    const NEXT_BASE_URL = "https://routstr.otrta.me/";
    const client = makeClient();
    // _checkBalance needs a funded wallet to get past the request preamble.
    (client as any).walletAdapter.getBalances = async () => ({
      [MINT_URL]: 500,
    });
    // The bootstrap-token recovery preamble only reclaims credentials with a
    // `cashu` prefix (RoutstrClient._handleErrorResponse), so the mocked spend
    // must return one — like a fresh API-key deposit does.
    vi.spyOn(client as any, "_spendToken").mockImplementation(async (params) => ({
      token: params.baseUrl === BASE_URL ? "cashu_first_token" : "cashu_fresh_token",
      selectedMintUrl: MINT_URL,
      tokenBalance: 500,
      tokenBalanceUnit: "sat",
      tokenBalanceUnknown: false,
    }));
    vi.spyOn(client as any, "_handlePostResponseBalanceUpdate").mockResolvedValue(
      0
    );
    vi.spyOn(
      (client as any).providerManager,
      "getModelForProvider"
    ).mockResolvedValue(makeModel());
    const ranking = vi
      .spyOn((client as any).providerManager, "getModelPathProviderRanking")
      .mockResolvedValue([
        {
          baseUrl: NEXT_BASE_URL,
          selector: NEXT_SELECTOR,
          satsPricing: null,
          model: makeModel(),
        },
      ]);
    const findNext = vi.spyOn(
      (client as any).providerManager,
      "findNextBestProvider"
    );

    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(BASE_URL)) {
        return new Response(INVALID_MODEL_PATH_BODY, {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("ok");
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await client.routeRequest({
      path: "/v1/chat/completions",
      method: "POST",
      body: { messages: [] },
      headers: {
        "x-routstr-model-path": SELECTOR,
        "X-Session-Id": "stable-session",
        "X-Client-Request-Id": "caller-request-id",
        Authorization: "Bearer caller-key",
        "X-Cashu": "caller-token",
      },
      baseUrl: BASE_URL,
      mintUrl: MINT_URL,
      modelId: "deepseek-v4.1-flash",
      autoModelPath: { selector: SELECTOR },
    });

    expect(response.status).toBe(200);
    // The auto-pin marker survived into _handleErrorResponse: the model-path
    // failover branch ran (a caller-pinned request would never get here).
    const [, rankingOptions] = ranking.mock.calls[0];
    expect([...(rankingOptions.excludeModelPaths ?? [])]).toEqual([
      modelPathCandidateKey(BASE_URL, SELECTOR),
    ]);
    expect(findNext).not.toHaveBeenCalled();
    // First attempt failed on BASE_URL; the retry went to the next node.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toContain(NEXT_BASE_URL);
    const [firstHeaders, secondHeaders] = fetchMock.mock.calls.map(
      ([, init]) => new Headers(init?.headers)
    );
    for (const headers of [firstHeaders, secondHeaders]) {
      expect(headers.get("x-session-id")).toBe("stable-session");
      expect(headers.get("x-client-request-id")).toBe("caller-request-id");
      // The caller's Authorization never replaces the SDK payment credential.
      expect(headers.get("authorization")).not.toContain("caller-key");
    }
    expect(firstHeaders.get("authorization")).toBe("Bearer cashu_first_token");
    expect(secondHeaders.get("authorization")).toBe("Bearer cashu_fresh_token");
    expect(firstHeaders.has("x-cashu")).toBe(false);
    expect(secondHeaders.has("x-cashu")).toBe(false);
    // The failed node's selector is never forwarded; the retry pins the new
    // node's own selector.
    expect(secondHeaders.get("x-routstr-model-path")).toBe(NEXT_SELECTOR);
  });

  it("aligns the outbound body's model with the pinned selector's spelling", async () => {
    // Regression: a pinned route may be advertised under a different spelling
    // than the catalog entry selection found (the direct Venice route exists
    // only as deepseek-v4-1-flash while the catalog lists deepseek-v4.1-flash).
    // The node rejects a disagreeing pair with 400 invalid_request, so the
    // outbound body must carry the selector's model-id, not selectedModel.id.
    const client = makeClient();
    (client as any).walletAdapter.getBalances = async () => ({
      [MINT_URL]: 500,
    });
    vi.spyOn(client as any, "_spendToken").mockResolvedValue({
      token: "cashu_fresh_token",
      selectedMintUrl: MINT_URL,
      tokenBalance: 500,
      tokenBalanceUnit: "sat",
      tokenBalanceUnknown: false,
    });
    vi.spyOn(
      client as any,
      "_handlePostResponseBalanceUpdate"
    ).mockResolvedValue(0);
    vi.spyOn(
      (client as any).providerManager,
      "getModelForProvider"
    ).mockResolvedValue(makeModel());

    const bodies: Array<{ model: unknown; selector: string | null }> = [];
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/v1/chat/completions")) {
        bodies.push({
          model: (init?.body ? JSON.parse(String(init.body)) : {}).model,
          selector:
            new Headers(init?.headers).get("x-routstr-model-path") ?? null,
        });
      }
      return new Response("ok");
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await client.routeRequest({
      path: "/v1/chat/completions",
      method: "POST",
      body: { messages: [], model: "deepseek-v4.1-flash" },
      headers: {
        "x-routstr-model-path":
          "url=https%3A%2F%2Fapi.venice.ai%2Fapi%2Fv1&model-id=deepseek-v4-1-flash",
      },
      baseUrl: BASE_URL,
      mintUrl: MINT_URL,
      modelId: "deepseek-v4.1-flash",
    });

    expect(response.status).toBe(200);
    expect(bodies.length).toBe(1);
    // The body names the model exactly as the pinned selector does; the
    // canonical catalog spelling never reaches the upstream.
    expect(bodies[0]).toEqual({
      model: "deepseek-v4-1-flash",
      selector:
        "url=https%3A%2F%2Fapi.venice.ai%2Fapi%2Fv1&model-id=deepseek-v4-1-flash",
    });
  });

  it("walks the node-major chain and never retries a candidate that failed", async () => {
    // Regression: failover used to exclude the whole failed node (skipping
    // node1:fireworks) and, since one strike does not cool a route down,
    // later hops could revisit candidates that already failed within the
    // request. Drive the real routeRequest -> _makeRequest ->
    // _handleErrorResponse seam with the REAL model-path ranking; only the
    // payment/accounting boundaries, discovery cache and transport are
    // stubbed.
    const [NODE_A, NODE_B] = DEEPSEEK_AUTO_NODE_URLS;
    clearModelPathsCache();
    const client = makeClient(
      createDiscovery({
        getCachedModels: () => ({
          [`${NODE_A}/`]: [makeModel()],
          [`${NODE_B}/`]: [makeModel()],
        }),
      })
    );
    (client as any).walletAdapter.getBalances = async () => ({
      [MINT_URL]: 500,
    });
    vi.spyOn(client as any, "_spendToken").mockResolvedValue({
      token: "cashu_fresh_token",
      selectedMintUrl: MINT_URL,
      tokenBalance: 500,
      tokenBalanceUnit: "sat",
      tokenBalanceUnknown: false,
    });
    vi.spyOn(client as any, "_handlePostResponseBalanceUpdate").mockResolvedValue(
      0
    );
    vi.spyOn(
      (client as any).providerManager,
      "getModelForProvider"
    ).mockResolvedValue(makeModel());

    const attempts: Array<{ url: string; selector: string | null }> = [];
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/v1/models/paths")) {
        return new Response(
          JSON.stringify(pathsPayload([DEEPSEEK_SEL, FIREWORKS_SEL])),
          { headers: { "content-type": "application/json" } }
        );
      }
      attempts.push({
        url,
        selector: new Headers(init?.headers).get("x-routstr-model-path"),
      });
      if (attempts.length < 3) {
        return new Response(INVALID_MODEL_PATH_BODY, {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("ok");
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await client.routeRequest({
      path: "/v1/chat/completions",
      method: "POST",
      body: { messages: [] },
      headers: { "x-routstr-model-path": DEEPSEEK_SEL },
      baseUrl: `${NODE_A}/`,
      mintUrl: MINT_URL,
      modelId: "deepseek-v4.1-flash",
      autoModelPath: { selector: DEEPSEEK_SEL },
    });

    expect(response.status).toBe(200);
    // Node-major chain: every route of the cheaper node before the next
    // node, and no candidate is ever attempted twice.
    expect(attempts).toEqual([
      { url: `${NODE_A}/v1/chat/completions`, selector: DEEPSEEK_SEL },
      { url: `${NODE_A}/v1/chat/completions`, selector: FIREWORKS_SEL },
      { url: `${NODE_B}/v1/chat/completions`, selector: DEEPSEEK_SEL },
    ]);
  });

  it("interleaves nodes when route prices cross, following route cost", async () => {
    // Route-major: every (node, route) pair is ranked on its own price, so the
    // chain interleaves the nodes — A:deepseek, B:deepseek, A:fireworks,
    // B:fireworks — whenever B's first route undercuts A's second. (The old
    // node-major shape kept every route of the cheaper node first, sending the
    // request to a route it had already priced as worse.) Only the
    // payment/accounting boundaries, discovery cache and transport are stubbed.
    const [NODE_A, NODE_B] = DEEPSEEK_AUTO_NODE_URLS;
    clearModelPathsCache();
    const client = makeClient(
      createDiscovery({
        getCachedModels: () => ({
          [`${NODE_A}/`]: [makeModel()],
          [`${NODE_B}/`]: [makeModel()],
        }),
      })
    );
    (client as any).walletAdapter.getBalances = async () => ({
      [MINT_URL]: 500,
    });
    vi.spyOn(client as any, "_spendToken").mockResolvedValue({
      token: "cashu_fresh_token",
      selectedMintUrl: MINT_URL,
      tokenBalance: 500,
      tokenBalanceUnit: "sat",
      tokenBalanceUnknown: false,
    });
    vi.spyOn(client as any, "_handlePostResponseBalanceUpdate").mockResolvedValue(
      0
    );
    vi.spyOn(
      (client as any).providerManager,
      "getModelForProvider"
    ).mockResolvedValue(makeModel());

    // Live-shape prices: A is cheapest overall, but A's second route is
    // MORE expensive than B's first route (otrta/redsh1ft ordering).
    const pricedPayload = (prices: Record<string, number>) => ({
      data: [
        {
          id: "deepseek-v4.1-flash",
          paths: Object.entries(prices).map(([path, completion]) => ({
            path,
            model: {
              sats_pricing: { prompt: 0.0002, completion, max_cost: 700 },
            },
          })),
        },
      ],
      updated_at: null,
    });
    const nodePrices: Record<string, Record<string, number>> = {
      [NODE_A]: { [DEEPSEEK_SEL]: 0.000718, [FIREWORKS_SEL]: 0.000790 },
      [NODE_B]: { [DEEPSEEK_SEL]: 0.000747, [FIREWORKS_SEL]: 0.000822 },
    };

    const attempts: Array<{ url: string; selector: string | null }> = [];
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/v1/models/paths")) {
        const node = url.startsWith(NODE_A) ? NODE_A : NODE_B;
        return new Response(JSON.stringify(pricedPayload(nodePrices[node])), {
          headers: { "content-type": "application/json" },
        });
      }
      attempts.push({
        url,
        selector: new Headers(init?.headers).get("x-routstr-model-path"),
      });
      if (attempts.length < 4) {
        return new Response(INVALID_MODEL_PATH_BODY, {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("ok");
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await client.routeRequest({
      path: "/v1/chat/completions",
      method: "POST",
      body: { messages: [] },
      headers: { "x-routstr-model-path": DEEPSEEK_SEL },
      baseUrl: `${NODE_A}/`,
      mintUrl: MINT_URL,
      modelId: "deepseek-v4.1-flash",
      autoModelPath: { selector: DEEPSEEK_SEL },
    });

    expect(response.status).toBe(200);
    // Route cost order: A:deepseek 0.000718 < B:deepseek 0.000747 <
    // A:fireworks 0.000790 < B:fireworks 0.000822.
    expect(attempts).toEqual([
      { url: `${NODE_A}/v1/chat/completions`, selector: DEEPSEEK_SEL },
      { url: `${NODE_B}/v1/chat/completions`, selector: DEEPSEEK_SEL },
      { url: `${NODE_A}/v1/chat/completions`, selector: FIREWORKS_SEL },
      { url: `${NODE_B}/v1/chat/completions`, selector: FIREWORKS_SEL },
    ]);
  });

  it("jumps straight to the next node after a provider-wide failure", async () => {
    // A network failure is provider-wide (the host is down), matching the
    // cooldown scope rules: the node's other routes share the host, so the
    // chain must not burn a paid retry on them.
    const [NODE_A, NODE_B] = DEEPSEEK_AUTO_NODE_URLS;
    clearModelPathsCache();
    const client = makeClient(
      createDiscovery({
        getCachedModels: () => ({
          [`${NODE_A}/`]: [makeModel()],
          [`${NODE_B}/`]: [makeModel()],
        }),
      })
    );
    (client as any).walletAdapter.getBalances = async () => ({
      [MINT_URL]: 500,
    });
    vi.spyOn(client as any, "_spendToken").mockResolvedValue({
      token: "cashu_fresh_token",
      selectedMintUrl: MINT_URL,
      tokenBalance: 500,
      tokenBalanceUnit: "sat",
      tokenBalanceUnknown: false,
    });
    vi.spyOn(client as any, "_handlePostResponseBalanceUpdate").mockResolvedValue(
      0
    );
    vi.spyOn(
      (client as any).providerManager,
      "getModelForProvider"
    ).mockResolvedValue(makeModel());

    const attempts: Array<{ url: string; selector: string | null }> = [];
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/v1/models/paths")) {
        return new Response(
          JSON.stringify(pathsPayload([DEEPSEEK_SEL, FIREWORKS_SEL])),
          { headers: { "content-type": "application/json" } }
        );
      }
      attempts.push({
        url,
        selector: new Headers(init?.headers).get("x-routstr-model-path"),
      });
      if (attempts.length === 1) {
        throw new Error("Failed to fetch");
      }
      return new Response("ok");
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await client.routeRequest({
      path: "/v1/chat/completions",
      method: "POST",
      body: { messages: [] },
      headers: { "x-routstr-model-path": DEEPSEEK_SEL },
      baseUrl: `${NODE_A}/`,
      mintUrl: MINT_URL,
      modelId: "deepseek-v4.1-flash",
      autoModelPath: { selector: DEEPSEEK_SEL },
    });

    expect(response.status).toBe(200);
    expect(attempts).toEqual([
      { url: `${NODE_A}/v1/chat/completions`, selector: DEEPSEEK_SEL },
      { url: `${NODE_B}/v1/chat/completions`, selector: DEEPSEEK_SEL },
    ]);
  });

  it("adapts DeepSeek replay for OpenCode without leaking the rewrite into a Cloudflare retry", async () => {
    const opencode = "url=https%3A%2F%2Fopencode.ai%2Finference%2Fopenai%2Fv1&model-id=deepseek-v4.1-flash-1017";
    const cloudflare = "url=https%3A%2F%2Fopenrouter.ai%2Fapi%2Fv1&model-id=deepseek-v4.1-flash-1017&endpoint=cloudflare";
    const modelId = "deepseek-v4.1-flash-1017";
    const model = { ...makeModel(), id: modelId };
    const nextUrl = "https://retry.example/";
    const client = makeClient();
    (client as any).walletAdapter.getBalances = async () => ({ [MINT_URL]: 500 });
    vi.spyOn((client as any).providerManager, "getModelPathProviderRanking").mockResolvedValue([
      { baseUrl: nextUrl, selector: cloudflare, satsPricing: null, model },
    ]);
    vi.spyOn((client as any).providerManager, "getModelForProvider").mockResolvedValue(model);
    vi.spyOn(client as any, "_spendToken").mockResolvedValue({
      token: TOKEN, selectedMintUrl: MINT_URL, tokenBalance: 500, tokenBalanceUnit: "sat",
      tokenBalanceUnknown: false,
    });
    vi.spyOn(client as any, "_handlePostResponseBalanceUpdate").mockResolvedValue(0);
    const original = {
      model: modelId,
      stream: false,
      messages: [{ role: "assistant", content: "answer", reasoning_details: [{
        type: "reasoning.text", text: "previous reasoning", format: "unknown", index: 0,
      }] }],
    };
    const attempts: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      attempts.push({ url, selector: new Headers(init.headers).get("x-routstr-model-path"),
        body: JSON.parse(init.body as string) });
      if (attempts.length === 1) {
        return new Response(INVALID_MODEL_PATH_BODY, { status: 404, headers: { "content-type": "application/json" } });
      }
      return new Response("ok");
    }));
    const response = await client.routeRequest({
      ...errorParams({}), body: structuredClone(original), modelId,
      headers: { "x-routstr-model-path": opencode }, autoModelPath: { selector: opencode },
    });
    expect(response.status).toBe(200);
    expect(attempts).toEqual([
      { url: `${BASE_URL}v1/chat/completions`, selector: opencode, body: {
        ...original, messages: [{ role: "assistant", content: "answer", reasoning_content: "previous reasoning" }],
      } },
      { url: `${nextUrl}v1/chat/completions`, selector: cloudflare, body: original },
    ]);
  });

  it("adapts native DeepSeek replay without leaking the rewrite into an OpenRouter failover", async () => {
    // The node URL (ai.redsh1ft.com) is not the upstream: only the selector
    // says the first hop is DeepSeek's native API, which requires
    // reasoning_content. The retry targets OpenRouter, whose schema is
    // reasoning_details, so its wire body must be derived from the original
    // history rather than the adapted first attempt.
    const deepseek =
      "url=https%3A%2F%2Fapi.deepseek.com&model-id=deepseek-v4.1-flash";
    const openrouter =
      "url=https%3A%2F%2Fopenrouter.ai%2Fapi%2Fv1&model-id=deepseek-v4.1-flash&endpoint=deepseek";
    const modelId = "deepseek-v4.1-flash";
    const model = { ...makeModel(), id: modelId };
    const nextUrl = "https://retry.example/";
    const client = makeClient();
    (client as any).walletAdapter.getBalances = async () => ({ [MINT_URL]: 500 });
    vi.spyOn((client as any).providerManager, "getModelPathProviderRanking").mockResolvedValue([
      { baseUrl: nextUrl, selector: openrouter, satsPricing: null, model },
    ]);
    vi.spyOn((client as any).providerManager, "getModelForProvider").mockResolvedValue(model);
    vi.spyOn(client as any, "_spendToken").mockResolvedValue({
      token: TOKEN, selectedMintUrl: MINT_URL, tokenBalance: 500, tokenBalanceUnit: "sat",
      tokenBalanceUnknown: false,
    });
    vi.spyOn(client as any, "_handlePostResponseBalanceUpdate").mockResolvedValue(0);
    const original = {
      model: modelId,
      stream: false,
      tools: [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {} } } }],
      messages: [
        { role: "user", content: "Ping" },
        { role: "assistant", content: null, tool_calls: [{ id: "call", type: "function",
          function: { name: "ping", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call", content: "ok" },
        { role: "assistant", content: "Done" },
        { role: "user", content: "What happened?" },
        { role: "assistant", content: "answer", reasoning_details: [{
          type: "reasoning.text", text: "previous reasoning", format: "unknown", index: 0,
        }] },
        { role: "user", content: "Next?" },
      ],
    };
    const attempts: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      attempts.push({ url, selector: new Headers(init.headers).get("x-routstr-model-path"),
        body: JSON.parse(init.body as string) });
      if (attempts.length === 1) {
        return new Response(INVALID_MODEL_PATH_BODY, { status: 404, headers: { "content-type": "application/json" } });
      }
      return new Response("ok");
    }));
    const response = await client.routeRequest({
      ...errorParams({}), body: structuredClone(original), modelId,
      headers: { "x-routstr-model-path": deepseek }, autoModelPath: { selector: deepseek },
    });
    expect(response.status).toBe(200);
    expect(attempts).toEqual([
      { url: `${BASE_URL}v1/chat/completions`, selector: deepseek, body: {
        ...original,
        messages: [
          original.messages[0],
          { ...original.messages[1], reasoning_content: "" },
          original.messages[2],
          { role: "assistant", content: "Done", reasoning_content: "" },
          original.messages[4],
          { role: "assistant", content: "answer", reasoning_content: "previous reasoning" },
          original.messages[6],
        ],
      } },
      { url: `${nextUrl}v1/chat/completions`, selector: openrouter, body: original },
    ]);
  });

  it("never fails a caller-pinned request over through the real request seam", async () => {
    const client = makeClient();
    (client as any).walletAdapter.getBalances = async () => ({
      [MINT_URL]: 500,
    });
    vi.spyOn(client as any, "_spendToken").mockResolvedValue({
      token: "cashu_fresh_token",
      selectedMintUrl: MINT_URL,
      tokenBalance: 500,
      tokenBalanceUnit: "sat",
      tokenBalanceUnknown: false,
    });
    vi.spyOn(
      (client as any).providerManager,
      "getModelForProvider"
    ).mockResolvedValue(makeModel());
    const ranking = vi.spyOn(
      (client as any).providerManager,
      "getModelPathProviderRanking"
    );
    const fetchMock = vi.fn(
      async (_input: unknown, _init?: RequestInit) =>
        new Response(INVALID_MODEL_PATH_BODY, {
          status: 404,
          headers: { "content-type": "application/json" },
        })
    );
    vi.stubGlobal("fetch", fetchMock);

    // Caller pins its own selector and does NOT set autoModelPath.
    await expect(
      client.routeRequest({
        path: "/v1/chat/completions",
        method: "POST",
        body: { messages: [] },
        headers: { "x-routstr-model-path": SELECTOR },
        baseUrl: BASE_URL,
        mintUrl: MINT_URL,
        modelId: "deepseek-v4.1-flash",
      })
    ).rejects.toThrow();

    expect(ranking).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("still fails over when no path is pinned", async () => {
    const client = makeClient();
    const findNext = vi.spyOn(
      (client as any).providerManager,
      "findNextBestProvider"
    );

    await expect(
      (client as any)._handleErrorResponse(
        errorParams({}),
        TOKEN,
        404,
        "req-1",
        INVALID_MODEL_PATH_BODY
      )
    ).rejects.toThrow();

    expect(findNext).toHaveBeenCalledOnce();
  });
});
