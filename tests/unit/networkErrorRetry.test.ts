/**
 * Safe-method socket retries must not introduce automatic inference replays.
 * GET/HEAD/OPTIONS get one same-provider retry; POST and other unsafe methods
 * go directly to existing error handling. A reset before headers does not
 * establish that the provider has not already processed and charged a POST.
 */

import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RoutstrClient } from "../../client/RoutstrClient";
import type { DiscoveryAdapter } from "../../discovery/interfaces";
import type { StorageAdapter, WalletAdapter } from "../../wallet/interfaces";
import type { Model } from "../../core/types";

const BASE_URL = "https://provider-a.test/";
const NEXT_URL = "https://provider-b.test/";
const MINT_URL = "https://mint.example.com";
const TOKEN = "cashu_token_123";

const isProviderPrewriteErrorForTest = (error: unknown): boolean =>
  (error as { name?: string })?.name === "ProviderPrewriteError";


const BUN_SOCKET_RESET =
  "ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";
const BUN_UNREACHABLE =
  "Unable to connect. Is the computer able to access the url?";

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

const createDiscovery = (): DiscoveryAdapter =>
  ({
    getModelIdMappings: () => null,
    setModelIdMappings: () => {},
    getModelIdMappingsEvent: () => null,
    setModelIdMappingsEvent: () => {},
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
    setBaseUrlsList: () => [],
    setBaseUrlsLastUpdate: () => {},
    getRoutstr21Models: () => [],
    setRoutstr21Models: () => {},
    getRoutstr21ModelsLastUpdate: () => null,
    setRoutstr21ModelsLastUpdate: () => {},
  }) as DiscoveryAdapter;

const makeModel = (): Model =>
  ({
    id: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    sats_pricing: { prompt: 1, completion: 1, max_cost: 100 },
  }) as Model;

const requestParams = (overrides?: Record<string, unknown>) => ({
  path: "/v1/chat/completions",
  method: "GET",
  body: undefined,
  selectedModel: makeModel(),
  baseUrl: BASE_URL,
  mintUrl: MINT_URL,
  token: TOKEN,
  requiredSats: 100,
  headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
  baseHeaders: { Authorization: `Bearer ${TOKEN}` },
  tinfoilEnabled: false,
  ...overrides,
});

function makeClient() {
  return new RoutstrClient(
    createWallet(),
    createStorage(),
    createDiscovery(),
    "ERROR",
    "apikeys"
  );
}

const okResponse = () =>
  new Response(null, {
    status: 200,
    headers: { "content-type": "application/json" },
  });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("RoutstrClient transient socket retry", () => {
  it.each(["GET", "HEAD", "OPTIONS", "get"])("retries a safe %s request once", async (method) => {
    const client = makeClient();
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError(BUN_SOCKET_RESET))
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal("fetch", fetchMock);
    const handleError = vi.spyOn(client as any, "_handleErrorResponse");
    const findNext = vi.spyOn(
      (client as any).providerManager,
      "findNextBestProvider"
    );

    const request = requestParams({ method });
    const response = await (client as any)._makeRequest({
      ...request,
      headers: { ...request.headers, "x-session-id": "stable-session" },
    });

    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(200);
    // Two attempts, both against the same provider URL.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [firstUrl, firstInit] = fetchMock.mock.calls[0];
    const [secondUrl, secondInit] = fetchMock.mock.calls[1];
    expect(firstUrl).toBe(`${BASE_URL}v1/chat/completions`);
    expect(secondUrl).toBe(firstUrl);
    // Same credentials and body: the retry is a byte-identical re-send.
    expect(new Headers(firstInit.headers).get("x-session-id")).toBe("stable-session");
    expect(secondInit.headers).toEqual(firstInit.headers);
    expect(secondInit.body).toBe(firstInit.body);
    // No failover, no cooldown walk.
    expect(handleError).not.toHaveBeenCalled();
    expect(findNext).not.toHaveBeenCalled();
  });

  it("fails over only after the same-provider retry is also reset", async () => {
    const client = makeClient();
    const fetchMock = vi
      .fn()
      .mockRejectedValue(new TypeError(BUN_SOCKET_RESET));
    vi.stubGlobal("fetch", fetchMock);
    const handled = new Response("handled", { status: 200 });
    const handleError = vi
      .spyOn(client as any, "_handleErrorResponse")
      .mockResolvedValue(handled);

    const response = await (client as any)._makeRequest(requestParams());

    expect(response).toBe(handled);
    // Exactly one retry (MAX_NETWORK_RETRIES_PER_PROVIDER = 1), then failover.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(handleError).toHaveBeenCalledTimes(1);
    const [params, , status, , body] = handleError.mock.calls[0];
    expect(params.baseUrl).toBe(BASE_URL);
    expect(status).toBe(-1);
    expect(body).toBe(BUN_SOCKET_RESET);
  });

  it.each(["POST", "PATCH", "PUT", "DELETE"])(
    "routes %s socket failures directly to existing error handling",
    async (method) => {
      const client = makeClient();
      const fetchMock = vi.fn().mockRejectedValue(new TypeError(BUN_SOCKET_RESET));
      vi.stubGlobal("fetch", fetchMock);
      const handled = okResponse();
      const handleError = vi.spyOn(client as any, "_handleErrorResponse")
        .mockResolvedValue(handled);

      const response = await (client as any)._makeRequest(requestParams({
        method,
        body: { model: "deepseek-v4.1-flash", messages: [] },
      }));

      expect(response).toBe(handled);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(handleError).toHaveBeenCalledTimes(1);
      expect(handleError.mock.calls[0][2]).toBe(-1);
    }
  );

  it("does not retry a provider that could not be connected to at all", async () => {
    const client = makeClient();
    const fetchMock = vi.fn().mockRejectedValue(new TypeError(BUN_UNREACHABLE));
    vi.stubGlobal("fetch", fetchMock);
    const handled = new Response("handled", { status: 200 });
    const handleError = vi
      .spyOn(client as any, "_handleErrorResponse")
      .mockResolvedValue(handled);

    const response = await (client as any)._makeRequest(requestParams());

    expect(response).toBe(handled);
    // DNS/refused/TLS failures are not self-healing: straight to failover.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(handleError).toHaveBeenCalledTimes(1);
  });

  it("still retries a caller-pinned provider without failing over", async () => {
    const client = makeClient();
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError(BUN_SOCKET_RESET))
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal("fetch", fetchMock);
    const findNext = vi.spyOn(
      (client as any).providerManager,
      "findNextBestProvider"
    );

    const response = await (client as any)._makeRequest(
      requestParams({ pinnedProvider: true })
    );

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe(fetchMock.mock.calls[0][0]);
    expect(findNext).not.toHaveBeenCalled();
  });

  it("classifies by error code when the runtime reworded its message", async () => {
    const client = makeClient();
    // Same failure, unfamiliar text: only the structured code identifies it.
    const resetWithUnknownText = Object.assign(new TypeError("network boom"), {
      code: "ECONNRESET",
    });
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(resetWithUnknownText)
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal("fetch", fetchMock);
    const handleError = vi.spyOn(client as any, "_handleErrorResponse");

    const response = await (client as any)._makeRequest(requestParams());

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(handleError).not.toHaveBeenCalled();
  });

  it("gives the failover target its own retry budget", async () => {
    const client = makeClient();
    // provider A: reset twice (retry + failover trigger)
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError(BUN_SOCKET_RESET))
      .mockRejectedValueOnce(new TypeError(BUN_SOCKET_RESET))
      // provider B: reset once, then succeed on its own retry
      .mockRejectedValueOnce(new TypeError(BUN_SOCKET_RESET))
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal("fetch", fetchMock);

    // Re-enter _makeRequest for provider B the way _handleErrorResponse does:
    // fresh token/baseUrl and networkRetryCount reset to 0.
    vi.spyOn(client as any, "_handleErrorResponse").mockImplementation(
      async (params: any) =>
        await (client as any)._makeRequest({
          ...params,
          baseUrl: NEXT_URL,
          networkRetryCount: 0,
        })
    );

    const response = await (client as any)._makeRequest(requestParams());

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[2][0]).toBe(`${NEXT_URL}v1/chat/completions`);
    expect(fetchMock.mock.calls[3][0]).toBe(`${NEXT_URL}v1/chat/completions`);
  });
});

describe("RoutstrClient transient socket retry over real networking", () => {
  it("recovers when a real server resets the first connection", async () => {
    // No fetch stub: the server accepts the connection and destroys the socket
    // before writing a response, which is what the incident's provider did.
    let connections = 0;
    const server = createServer((req, res) => {
      connections++;
      if (connections === 1) {
        req.socket.destroy();
        return;
      }
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const client = makeClient();
      const response = await (client as any)._makeRequest(
        requestParams({ baseUrl: `http://127.0.0.1:${port}/` })
      );

      expect(response.status).toBe(200);
      expect(connections).toBe(2);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("does not replay a pinned POST consumed before the socket reset", async () => {
    let invocations = 0;
    const receivedBodies: string[] = [];
    const server = createServer((req, res) => {
      invocations++;
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        receivedBodies.push(body);
        if (invocations === 1) {
          // Simulate processing/charging before losing the response.
          req.socket.destroy();
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [] }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const body = { model: "deepseek-v4.1-flash", messages: [] };
    const token = "sk-existing-api-key";

    try {
      const client = makeClient();
      const findNext = vi.spyOn((client as any).providerManager, "findNextBestProvider");
      const response = await (client as any)._makeRequest(requestParams({
        baseUrl: `http://127.0.0.1:${port}/`,
        method: "POST",
        body,
        token,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        baseHeaders: {},
        pinnedProvider: true,
      }));

      expect(response.status).toBe(502);
      expect((await response.json()).error.type).toBe("all_providers_failed");

      expect(invocations).toBe(1);
      expect(receivedBodies).toEqual([JSON.stringify(body)]);
      expect(findNext).not.toHaveBeenCalled();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("dispatch is chosen synchronously, from one decision, after the last await", () => {
  /**
   * A transport whose coverage can be withdrawn at any point, and which records
   * how each dispatch was classified. `requiresAttestation` is asked before each
   * dispatch, so the test sees exactly one decision per attempt.
   */
  function withdrawableTransport(state: { covered: boolean; queryCount: number }) {
    const attestedWrites: string[] = [];
    const attestedFetch = vi.fn(async () => {
      attestedWrites.push("attested");
      throw new TypeError(BUN_SOCKET_RESET);
    });
    return {
      attestedFetch, attestedWrites,
      transport: {
        pinnedOrigins: () => (state.covered ? [BASE_URL.replace(/\/$/, "")] : []),
        isPinned: () => state.covered,
        requiresAttestation: () => { state.queryCount++; return state.covered; },
        fetch: () => attestedFetch,
        assertReady: async () => { if (!state.covered) throw new Error("withdrawn"); },
        prime: async () => new Map(),
      },
    };
  }

  it("does not fall back to a paid ambient write when the claim is withdrawn in the awaited log hook", async () => {
    // The listing is withdrawn after readiness and after the attempt began, in
    // the last awaited hook before dispatch. Re-deciding coverage there answers
    // "not an enclave", and dispatching ambiently would send a paid inference
    // request over plain HTTPS to a node `required` had selected as attested.
    const state = { covered: true, queryCount: 0 };
    const { transport, attestedFetch, attestedWrites } = withdrawableTransport(state);
    const ambient = vi.fn(async () => okResponse());
    vi.stubGlobal("fetch", ambient);
    const client = new RoutstrClient(
      createWallet(), createStorage(), createDiscovery(), "ERROR", "apikeys",
      { enclava: { mode: "required", transport } },
    );
    const handleError = vi.spyOn(client as any, "_handleErrorResponse");
    (client as any).requestResponseLogSink = {
      async logRequest() { state.covered = false; return "req-1"; },
    };

    const refusal = await (client as any)._makeRequest(
      requestParams({ method: "POST", body: { model: "m" }, mode: "required" }),
    ).catch((cause: unknown) => cause);

    // Refused before writing: a typed pre-write error, never an ambient write.
    expect(isProviderPrewriteErrorForTest(refusal)).toBe(true);
    expect(String((refusal as Error).message)).toContain("No attested transport covers");
    expect(ambient).not.toHaveBeenCalled();
    expect(attestedFetch).not.toHaveBeenCalled();
    expect(attestedWrites).toEqual([]);
    // Still exactly one coverage decision for the attempt.
    expect(state.queryCount).toBe(1);
    void handleError;
  });

  it("classifies the dispatch it actually used, so the same decision grades the failure", async () => {
    // Coverage disappears during the attempt. The failure is ambiguous (the
    // socket was written to), so it must not be re-graded as "nothing sent":
    // another provider must not receive inference this one may have already run.
    const state = { covered: true, queryCount: 0 };
    const { transport, attestedFetch } = withdrawableTransport(state);
    attestedFetch.mockImplementationOnce(async () => { state.covered = false; throw new TypeError(BUN_SOCKET_RESET); });
    const ambient = vi.fn(async () => okResponse());
    vi.stubGlobal("fetch", ambient);
    const client = new RoutstrClient(
      createWallet(), createStorage(), createDiscovery(), "ERROR", "apikeys",
      { enclava: { mode: "auto", transport } },
    );
    const handleError = vi.spyOn(client as any, "_handleErrorResponse");
    const findNext = vi.spyOn((client as any).providerManager, "findNextBestProvider");

    await expect((client as any)._makeRequest(
      requestParams({ method: "POST", body: { model: "m" }, mode: "auto" }),
    )).rejects.toBeInstanceOf(TypeError);

    expect(attestedFetch).toHaveBeenCalledTimes(1);
    expect(ambient).not.toHaveBeenCalled();
    expect(findNext).not.toHaveBeenCalled();
    expect(handleError).not.toHaveBeenCalled();
    // One decision per attempt, taken before the dispatch it describes.
    expect(state.queryCount).toBe(1);
  });

  it("still routes wallet traffic ambiently under required, deliberately", async () => {
    // Recovering an existing balance does not require the node to attest. This
    // is the one documented non-inference path, and it must stay separate from
    // the inference refusal above.
    const state = { covered: false, queryCount: 0 };
    const { transport } = withdrawableTransport(state);
    const ambient = vi.fn(async () => okResponse());
    vi.stubGlobal("fetch", ambient);
    const client = new RoutstrClient(
      createWallet(), createStorage(), createDiscovery(), "ERROR", "apikeys",
      { enclava: { mode: "required", transport } },
    );
    const decision = (client as any).selectProviderDispatch(BASE_URL, "required", { inference: false });
    expect(decision.attested).toBe(false);
    await decision.fetch(`${BASE_URL}v1/wallet/info`, {});
    expect(ambient).toHaveBeenCalledTimes(1);
  });
});

describe("dispatch class is fixed before the attempt, not re-derived after it", () => {
  /** A transport whose attestation coverage can be withdrawn mid-request. */
  function attestTransport(state: { covered: boolean }) {
    const dispatch = vi.fn(async () => { throw new TypeError(BUN_SOCKET_RESET); });
    return {
      dispatch,
      transport: {
        pinnedOrigins: () => (state.covered ? [BASE_URL.replace(/\/$/, "")] : []),
        isPinned: () => state.covered,
        requiresAttestation: () => state.covered,
        fetch: () => dispatch,
        assertReady: async () => { if (!state.covered) throw new Error("withdrawn"); },
        prime: async () => new Map(),
      },
    };
  }

  it("treats a submitted failure as ambiguous even if the claim is withdrawn meanwhile", async () => {
    // The request went out attested. A withdrawal that lands while the socket
    // is open must not reclassify the failure as pre-write: another provider
    // would then receive an inference the first node may already have run.
    const state = { covered: true };
    const { transport, dispatch } = attestTransport(state);
    const client = new RoutstrClient(
      createWallet(), createStorage(), createDiscovery(), "ERROR", "apikeys",
      { enclava: { mode: "auto", transport } },
    );
    const handleError = vi.spyOn(client as any, "_handleErrorResponse");
    const findNext = vi.spyOn((client as any).providerManager, "findNextBestProvider");
    // Withdraw the claim the moment the request is in flight.
    dispatch.mockImplementationOnce(async () => { state.covered = false; throw new TypeError(BUN_SOCKET_RESET); });

    const params = requestParams({ method: "POST", body: { model: "m" } });
    await expect((client as any)._makeRequest(params)).rejects.toBeInstanceOf(TypeError);

    expect(findNext).not.toHaveBeenCalled();
    expect(handleError).not.toHaveBeenCalled();
  });
});
