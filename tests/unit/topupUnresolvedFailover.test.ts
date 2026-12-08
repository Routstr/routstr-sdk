/**
 * An unresolved top-up blocks *deposits to that provider*, not the request.
 *
 * The money in doubt belongs to one ledger row on one baseUrl, so another
 * provider can still serve the caller. The client used to abort the request
 * instead: the provider was never marked failed either, so routing picked it
 * again on the retry, and the caller saw the same error forever while healthy
 * providers served the same model.
 *
 * Pinned requests keep the abort: the caller asked for that node, and only that
 * node. Everything else fails over and lets recovery clear the row out of band.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { RoutstrClient } from "../../client/RoutstrClient";
import { ProviderTopUpUnresolvedError } from "../../wallet/BalanceManager";
import { ProviderPrewriteError } from "../../client/ProviderFetch";
import { createMemoryRequestLifecycleDriver } from "../../storage/requestLifecycle";
import type { DiscoveryAdapter } from "../../discovery/interfaces";
import type { Model } from "../../core/types";
import type { StorageAdapter, WalletAdapter } from "../../wallet/interfaces";

const BASE_URL = "https://blocked.example.com/";
const NEXT_URL = "https://healthy.example.com/";
const MINT_A = "https://mint-a.example.com";
const MINT_B = "https://mint-b.example.com";

const model = {
  id: "gpt-test",
  name: "GPT Test",
  sats_pricing: { prompt: 1, completion: 1, max_cost: 100 },
} as Model;

const createWallet = (): WalletAdapter => ({
  getBalances: async () => ({ [MINT_B]: 500 }),
  getMintUnits: () => ({ [MINT_B]: "sat" }),
  getActiveMintUrl: () => MINT_B,
  sendToken: async () => "cashu-token",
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
    getApiKey: () => null,
    setApiKey: () => {},
    updateApiKeyBalance: () => {},
    touchApiKeyLastUsed: () => {},
    removeApiKey: () => {},
    getAllApiKeys: () => [],
    getChildKey: () => null,
    setChildKey: () => {},
    updateChildKeyBalance: () => {},
    removeChildKey: () => {},
    getAllChildKeys: () => [],
    getCachedReceiveTokens: () => [],
    setCachedReceiveTokens: () => {},
    flush: async () => {},
  }) as unknown as StorageAdapter;

const createDiscovery = (): DiscoveryAdapter =>
  ({
    getCachedModels: () => ({ [BASE_URL]: [model], [NEXT_URL]: [model] }),
    setCachedModels: () => {},
    getCachedMints: () => ({ [BASE_URL]: [MINT_A], [NEXT_URL]: [MINT_B] }),
    setCachedMints: () => {},
    getCachedProviderInfo: () => ({}),
    setCachedProviderInfo: () => {},
    getProviderLastUpdate: () => null,
    setProviderLastUpdate: () => {},
    getLastUsedModel: () => null,
    setLastUsedModel: () => {},
    getDisabledProviders: () => [],
    setDisabledProviders: () => {},
    getManuallyDisabledProviders: () => [],
    getManuallyEnabledProviders: () => [],
    getBaseUrlsList: () => [],
    getBaseUrlsLastUpdate: () => null,
    setBaseUrlsList: () => {},
    setBaseUrlsLastUpdate: () => {},
    getRoutstr21Models: () => [],
    setRoutstr21Models: () => {},
    getRoutstr21ModelsLastUpdate: () => null,
    setRoutstr21ModelsLastUpdate: () => {},
  }) as unknown as DiscoveryAdapter;

function createClient(findNext: (current: string) => string | null) {
  const providerManager = {
    markFailed: vi.fn(),
    getFailedProviders: () => new Set([BASE_URL]),
    findNextBestProvider: vi.fn(
      (_modelId: string, current: string, attempted: ReadonlySet<string>) => {
        const next = findNext(current);
        return next && attempted.has(next) ? null : next;
      }
    ),
    getModelForProvider: vi.fn(async () => model),
    getRequiredSatsForModel: vi.fn(() => 100),
    isOnCooldown: () => false,
    recordSuccess: vi.fn(),
  } as any;
  const client = new RoutstrClient(
    createWallet(),
    createStorage(),
    createDiscovery(),
    "ERROR",
    "apikeys",
    { providerManager }
  );
  return { client, providerManager };
}

const spendResultFor = (mintUrl: string) => ({
  token: "sk-live-key",
  tokenBalance: 1000,
  tokenReserved: 0,
  tokenBalanceUnit: "sat" as const,
  tokenBalanceUnknown: false,
  selectedMintUrl: mintUrl,
});

const routeParams = {
  path: "/v1/chat/completions",
  method: "POST",
  body: { model: model.id, messages: [] },
  baseUrl: BASE_URL,
  mintUrl: MINT_A,
  modelId: model.id,
};

const okResponse = () => Response.json({ ok: true });

const insufficient402 = () =>
  new Response(insufficientBody, {
    status: 402,
    headers: { "content-type": "application/json" },
  });

/** Let the real transport run against a scripted provider. */
const installFetch = (respond: (url: string) => Response) => {
  const mock = vi.fn(async (input: unknown) => {
    const url =
      typeof input === "string"
        ? input
        : String((input as { url?: string })?.url ?? "");
    return respond(url);
  });
  vi.stubGlobal("fetch", mock);
  return mock;
};
const fetchedUrls = (mock: ReturnType<typeof installFetch>) =>
  mock.mock.calls.map(([input]) =>
    typeof input === "string" ? input : String((input as { url?: string })?.url ?? "")
  );

const insufficientBody = JSON.stringify({
  detail: {
    error: {
      type: "insufficient_quota",
      code: "insufficient_balance",
      message: "Insufficient balance: 100 sats required; 1 sat available.",
      details: { required_msats: 100_000, available_msats: 1_000 },
    },
  },
});

describe("unresolved top-up failover", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("fails over when a guard hit blocks the selected provider's funding", async () => {
    const { client, providerManager } = createClient((current) =>
      current === BASE_URL ? NEXT_URL : null
    );
    const blocked = new ProviderTopUpUnresolvedError(
      BASE_URL,
      undefined,
      undefined,
      "guard"
    );
    vi.spyOn(client as any, "_topUpIfNeeded").mockImplementation(
      async ({ baseUrl }: { baseUrl: string }) => {
        if (baseUrl === BASE_URL) throw blocked;
        return undefined;
      }
    );
    const spend = vi
      .spyOn(client as any, "_spendToken")
      .mockImplementation(async ({ baseUrl }: { baseUrl: string }) =>
        spendResultFor(baseUrl === BASE_URL ? MINT_A : MINT_B)
      );
    const request = vi
      .spyOn(client as any, "_makeRequest")
      .mockResolvedValue(okResponse());
    vi.spyOn(client as any, "_handlePostResponseBalanceUpdate").mockResolvedValue(0);

    const response = await client.routeRequest(routeParams as any);

    expect(response.status).toBe(200);
    // Deposits moved to the fundable node; the blocked one was struck once.
    expect(spend.mock.calls.map(([options]: any[]) => options.baseUrl)).toEqual([
      BASE_URL,
      NEXT_URL,
    ]);
    expect(providerManager.markFailed).toHaveBeenCalledWith(BASE_URL, blocked.name);
    expect(request.mock.calls.at(-1)![0].baseUrl).toBe(NEXT_URL);
    expect(providerManager.findNextBestProvider).toHaveBeenCalled();
  });

  it("fails over after a post-dispatch ambiguity and records why", async () => {
    const { client, providerManager } = createClient(() => NEXT_URL);
    const driver = createMemoryRequestLifecycleDriver();
    (client as any).requestLifecycleDriver = driver;
    const blocked = new ProviderTopUpUnresolvedError(
      BASE_URL,
      "req-1",
      undefined,
      "dispatched"
    );
    vi.spyOn(client as any, "_topUpIfNeeded").mockImplementation(
      async ({ baseUrl }: { baseUrl: string }) => {
        if (baseUrl === BASE_URL) throw blocked;
        return undefined;
      }
    );
    vi.spyOn(client as any, "_spendToken").mockResolvedValue(spendResultFor(MINT_B));
    vi.spyOn(client as any, "_makeRequest").mockResolvedValue(okResponse());
    vi.spyOn(client as any, "_handlePostResponseBalanceUpdate").mockResolvedValue(0);

    const response = await client.routeRequest(routeParams as any);

    expect(response.status).toBe(200);
    expect(providerManager.markFailed).toHaveBeenCalledWith(BASE_URL, blocked.name);
    const [row] = await driver.list();
    const trace = await driver.getTrace(row.requestId);
    const failed = trace?.events.find(
      (event) => event.type === "preflight_funding_failed"
    );
    expect(failed?.data).toMatchObject({ reason: "provider_topup_unresolved" });
  });

  it("keeps a caller pin on its node instead of leaking the request elsewhere", async () => {
    const { client, providerManager } = createClient(() => NEXT_URL);
    vi.spyOn(client as any, "_topUpIfNeeded").mockRejectedValue(
      new ProviderTopUpUnresolvedError(BASE_URL, undefined, undefined, "guard")
    );
    vi.spyOn(client as any, "_spendToken").mockResolvedValue(spendResultFor(MINT_B));
    const request = vi.spyOn(client as any, "_makeRequest");

    await expect(
      client.routeRequest({ ...routeParams, pinnedProvider: true } as any)
    ).rejects.toBeInstanceOf(ProviderTopUpUnresolvedError);

    expect(request).not.toHaveBeenCalled();
    expect(providerManager.findNextBestProvider).not.toHaveBeenCalled();
  });

  it("surfaces the unresolved top-up, not a generic failover error, when nothing is left", async () => {
    const { client } = createClient(() => null);
    vi.spyOn(client as any, "_topUpIfNeeded").mockRejectedValue(
      new ProviderTopUpUnresolvedError(BASE_URL, "req-1", undefined, "dispatched")
    );
    vi.spyOn(client as any, "_spendToken").mockResolvedValue(spendResultFor(MINT_A));
    vi.spyOn(client as any, "_handlePostResponseBalanceUpdate").mockResolvedValue(0);

    const r2 = await client
      .routeRequest(routeParams as any)
      .then(() => undefined, (e: any) => e);
    expect(r2).toMatchObject({
      name: "ProviderTopUpUnresolvedError",
      baseUrl: BASE_URL,
      stage: "dispatched",
      // `routeRequest` reserves `requestId` for the lifecycle; the provider's
      // own correlation id recovery needs survives beside it.
      nodeRequestId: "req-1",
    });
  });

  it("fails over mid-request when a 402 top-up is blocked by an unresolved row", async () => {
    const { client, providerManager } = createClient((current) =>
      current === BASE_URL ? NEXT_URL : null
    );
    const driver = createMemoryRequestLifecycleDriver();
    (client as any).requestLifecycleDriver = driver;
    vi.spyOn(client.getBalanceManager(), "getTokenBalance").mockResolvedValue({
      amount: 1000,
      reserved: 0,
      unit: "msat",
      apiKey: "",
      isInvalidApiKey: false,
      balanceUnknown: false,
    });
    vi.spyOn(client as any, "_assertFundingReady").mockResolvedValue(undefined);
    const blocked = new ProviderTopUpUnresolvedError(
      BASE_URL,
      undefined,
      undefined,
      "guard"
    );
    const topUp = vi.spyOn(client as any, "_topUpOnce").mockRejectedValue(blocked);
    const spend = vi
      .spyOn(client as any, "_spendToken")
      .mockImplementation(async ({ baseUrl }: { baseUrl: string }) =>
        spendResultFor(baseUrl === BASE_URL ? MINT_A : MINT_B)
      );
    // The real _makeRequest must run: the 402 has to reach _handleErrorResponse.
    installFetch((url) =>
      url.startsWith(BASE_URL) ? insufficient402() : okResponse()
    );
    vi.spyOn(client as any, "_handlePostResponseBalanceUpdate").mockResolvedValue(0);

    const response = await client.routeRequest(routeParams as any);
    expect(response.status).toBe(200);
    expect(topUp).toHaveBeenCalledTimes(1);
    expect(providerManager.markFailed).toHaveBeenCalledWith(BASE_URL, blocked.name);
    expect(spend.mock.calls.map(([options]: any[]) => options.baseUrl)).toEqual([
      BASE_URL,
      NEXT_URL,
    ]);
    const [row] = await driver.list();
    const trace = await driver.getTrace(row.requestId);
    expect(
      trace?.events.some(
        (event) =>
          event.type === "topup_unresolved" &&
          (event.data as { stage?: string })?.stage === "guard"
      )
    ).toBe(true);
  });

  it("keeps a dispatched deposit's pointer when a later candidate only hits the guard", async () => {
    const { client } = createClient((current) =>
      current === BASE_URL ? NEXT_URL : null
    );
    const dispatched = new ProviderTopUpUnresolvedError(
      BASE_URL,
      "req-A",
      undefined,
      "dispatched"
    );
    const guardOnly = new ProviderTopUpUnresolvedError(
      NEXT_URL,
      undefined,
      undefined,
      "guard"
    );
    // A deposited something it cannot account for; B is merely blocked already.
    vi.spyOn(client as any, "_topUpIfNeeded").mockImplementation(
      async ({ baseUrl }: { baseUrl: string }) => {
        throw baseUrl === BASE_URL ? dispatched : guardOnly;
      }
    );
    vi.spyOn(client as any, "_spendToken").mockResolvedValue(spendResultFor(MINT_B));
    vi.spyOn(client as any, "_handlePostResponseBalanceUpdate").mockResolvedValue(0);

    const failure = await client
      .routeRequest(routeParams as any)
      .then(() => undefined, (e: any) => e);

    // B's guard refusal must not overwrite A's deposit: A's id is the only
    // handle an operator can use.
    expect(failure).toMatchObject({
      name: "ProviderTopUpUnresolvedError",
      baseUrl: BASE_URL,
      stage: "dispatched",
      nodeRequestId: "req-A",
    });
  });

  it("keeps a dispatched deposit's pointer when the retry provider returns 503", async () => {
    const { client } = createClient((current) =>
      current === BASE_URL ? NEXT_URL : null
    );
    vi.spyOn(client.getBalanceManager(), "getTokenBalance").mockResolvedValue({
      amount: 1000,
      reserved: 0,
      unit: "msat",
      apiKey: "",
      isInvalidApiKey: false,
      balanceUnknown: false,
    });
    vi.spyOn(client as any, "_assertFundingReady").mockResolvedValue(undefined);
    const dispatched = new ProviderTopUpUnresolvedError(
      BASE_URL,
      "req-A",
      undefined,
      "dispatched"
    );
    vi.spyOn(client as any, "_topUpOnce").mockRejectedValue(dispatched);
    vi.spyOn(client as any, "_spendToken").mockImplementation(
      async ({ baseUrl }: { baseUrl: string }) =>
        spendResultFor(baseUrl === BASE_URL ? MINT_A : MINT_B)
    );
    const fetchMock = installFetch((url) =>
      url.includes("blocked.example.com")
        ? insufficient402()
        : new Response(
            JSON.stringify({ detail: { error: { message: "upstream down", type: "server_error" } } }),
            { status: 503, headers: { "content-type": "application/json" } }
          )
    );
    vi.spyOn(client as any, "_handlePostResponseBalanceUpdate").mockResolvedValue(0);

    const failure = await client
      .routeRequest(routeParams as any)
      .then(() => undefined, (e: any) => e);

    // The retry provider's own failure is transient; the deposit is not. The
    // caller must see the deposit.
    expect(failure).toMatchObject({
      name: "ProviderTopUpUnresolvedError",
      baseUrl: BASE_URL,
      stage: "dispatched",
      nodeRequestId: "req-A",
    });
    // The retry provider really was tried: this is not A failing twice.
    expect(fetchedUrls(fetchMock).some((url) => url.startsWith(NEXT_URL))).toBe(true);
  });

  it("keeps the dispatched pointer when the TEE stop lands on a later candidate", async () => {
    // Reactive TEE exit: A deposits into doubt, B is attested and blocked.
    // Failing closed is right; reporting B's guard instead of A's deposit is not.
    const { client } = createClient((current) =>
      current === BASE_URL ? NEXT_URL : null
    );
    vi.spyOn(client as any, "treatAsTee").mockImplementation(
      (baseUrl: string) => baseUrl === NEXT_URL
    );
    vi.spyOn(client.getBalanceManager(), "getTokenBalance").mockResolvedValue({
      amount: 1000,
      reserved: 0,
      unit: "msat",
      apiKey: "",
      isInvalidApiKey: false,
      balanceUnknown: false,
    });
    vi.spyOn(client as any, "_assertFundingReady").mockResolvedValue(undefined);
    const dispatched = new ProviderTopUpUnresolvedError(
      BASE_URL,
      "req-A",
      undefined,
      "dispatched"
    );
    const guardOnly = new ProviderTopUpUnresolvedError(
      NEXT_URL,
      undefined,
      undefined,
      "guard"
    );
    vi.spyOn(client as any, "_topUpOnce")
      .mockRejectedValueOnce(dispatched)
      .mockRejectedValueOnce(guardOnly);
    vi.spyOn(client as any, "_spendToken").mockImplementation(
      async ({ baseUrl }: { baseUrl: string }) =>
        spendResultFor(baseUrl === BASE_URL ? MINT_A : MINT_B)
    );
    installFetch(() => insufficient402());
    vi.spyOn(client as any, "_handlePostResponseBalanceUpdate").mockResolvedValue(0);

    const failure = await client
      .routeRequest(routeParams as any)
      .then(() => undefined, (e: any) => e);

    expect(failure).toMatchObject({
      name: "ProviderTopUpUnresolvedError",
      baseUrl: BASE_URL,
      stage: "dispatched",
      nodeRequestId: "req-A",
    });
  });

  it("keeps the dispatched pointer when the TEE stop lands in the failover spend", async () => {
    // Same precedence where the failover loop itself refuses to fund the next
    // attested candidate: the loop already recorded A's deposit.
    const { client } = createClient((current) =>
      current === BASE_URL ? NEXT_URL : null
    );
    vi.spyOn(client as any, "treatAsTee").mockImplementation(
      (baseUrl: string) => baseUrl === NEXT_URL
    );
    vi.spyOn(client.getBalanceManager(), "getTokenBalance").mockResolvedValue({
      amount: 1000,
      reserved: 0,
      unit: "msat",
      apiKey: "",
      isInvalidApiKey: false,
      balanceUnknown: false,
    });
    vi.spyOn(client as any, "_assertFundingReady").mockResolvedValue(undefined);
    const dispatched = new ProviderTopUpUnresolvedError(
      BASE_URL,
      "req-A",
      undefined,
      "dispatched"
    );
    const guardOnly = new ProviderTopUpUnresolvedError(
      NEXT_URL,
      undefined,
      undefined,
      "guard"
    );
    vi.spyOn(client as any, "_topUpOnce").mockRejectedValueOnce(dispatched);
    vi.spyOn(client as any, "_spendToken").mockImplementation(
      async ({ baseUrl }: { baseUrl: string }) => {
        if (baseUrl === NEXT_URL) throw guardOnly;
        return spendResultFor(MINT_A);
      }
    );
    installFetch(() => insufficient402());
    vi.spyOn(client as any, "_handlePostResponseBalanceUpdate").mockResolvedValue(0);

    const failure = await client
      .routeRequest(routeParams as any)
      .then(() => undefined, (e: any) => e);

    expect(failure).toMatchObject({
      name: "ProviderTopUpUnresolvedError",
      baseUrl: BASE_URL,
      stage: "dispatched",
      nodeRequestId: "req-A",
    });
  });

  it("keeps the dispatched pointer over a later candidate's pre-write refusal", async () => {
    // A wrote nothing to doubt? No: A's deposit is in doubt. B failed before
    // writing at all. Exhaustion must still report the money, not the refusal.
    const { client } = createClient((current) =>
      current === BASE_URL ? NEXT_URL : null
    );
    vi.spyOn(client.getBalanceManager(), "getTokenBalance").mockResolvedValue({
      amount: 1000,
      reserved: 0,
      unit: "msat",
      apiKey: "",
      isInvalidApiKey: false,
      balanceUnknown: false,
    });
    vi.spyOn(client as any, "_assertFundingReady").mockResolvedValue(undefined);
    const dispatched = new ProviderTopUpUnresolvedError(
      BASE_URL,
      "req-A",
      undefined,
      "dispatched"
    );
    vi.spyOn(client as any, "_topUpOnce").mockRejectedValueOnce(dispatched);
    vi.spyOn(client as any, "_spendToken").mockImplementation(
      async ({ baseUrl }: { baseUrl: string }) => {
        if (baseUrl === NEXT_URL) throw new ProviderPrewriteError("attestation failed before write");
        return spendResultFor(MINT_A);
      }
    );
    installFetch(() => insufficient402());
    vi.spyOn(client as any, "_handlePostResponseBalanceUpdate").mockResolvedValue(0);

    const failure = await client
      .routeRequest(routeParams as any)
      .then(() => undefined, (e: any) => e);

    expect(failure).toMatchObject({
      name: "ProviderTopUpUnresolvedError",
      baseUrl: BASE_URL,
      stage: "dispatched",
      nodeRequestId: "req-A",
    });
  });

  it("throws the unresolved error mid-request only when no provider is left", async () => {
    const { client } = createClient(() => null);
    vi.spyOn(client.getBalanceManager(), "getTokenBalance").mockResolvedValue({
      amount: 1000,
      reserved: 0,
      unit: "msat",
      apiKey: "",
      isInvalidApiKey: false,
      balanceUnknown: false,
    });
    vi.spyOn(client as any, "_assertFundingReady").mockResolvedValue(undefined);
    const blocked = new ProviderTopUpUnresolvedError(
      BASE_URL,
      "req-9",
      undefined,
      "dispatched"
    );
    vi.spyOn(client as any, "_topUpOnce").mockRejectedValue(blocked);
    vi.spyOn(client as any, "_spendToken").mockResolvedValue(spendResultFor(MINT_A));
    installFetch(() => insufficient402());
    vi.spyOn(client as any, "_handlePostResponseBalanceUpdate").mockResolvedValue(0);

    const rejection = await client
      .routeRequest(routeParams as any)
      .then(
        () => undefined,
        (error: unknown) => error as Record<string, unknown>
      );

    expect(rejection).toMatchObject({
      name: "ProviderTopUpUnresolvedError",
      stage: "dispatched",
      nodeRequestId: "req-9",
    });
  });
});
