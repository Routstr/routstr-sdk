import { createMemoryRequestLifecycleDriver } from "../../storage/requestLifecycle";
import { safeEventData, sanitizeFields } from "../../storage/requestLifecycle/privacy";
import { createMemoryUsageTrackingDriver } from "../../storage/usageTracking/memory";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RoutstrClient, type EnclavaOperation, type RoutstrClientConfig, type RouteRequestParams } from "../../client/RoutstrClient";
import { ambientProviderFetch, ProviderDeadlineError, ProviderPrewriteError, type ProviderFetch } from "../../client/ProviderFetch";
import { EnclavaProviderPrewriteError, isEnclavaNotEligibleError } from "../../client/EnclavaErrors";
import type { EnclavaTransport } from "../../client/EnclavaTrust";
import { setAttestationMetadata } from "../../client/attestationMetadata";
import { ProviderTopUpUnresolvedError } from "../../wallet/BalanceManager";
import { ModelManager } from "../../discovery/ModelManager";
import { fetchAIResponse } from "../../client/fetchAIResponse";
import { routeRequests } from "../../routeRequests";
import type { Model, SdkLogger } from "../../core/types";
import type { WalletAdapter, StorageAdapter } from "../../wallet/interfaces";
import type { DiscoveryAdapter } from "../../discovery/interfaces";
import type { SdkStore } from "../../storage/store";

const A = "https://attested-a.example/";
const B = "https://attested-b.example/";
const OPEN = "https://open.example/";
const MINT = "https://mint.example/";
const MODEL = "test-model";
const KEY = "sk-existing";
const PROOF = { bundle_sha256: "a".repeat(64), policy_sha256: "b".repeat(64), channel_spki_sha256: "c".repeat(64) };
const PASS = { id: "reply", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } };
const logger: SdkLogger = { log() {}, error() {}, warn() {}, debug() {}, child() { return this; } };
const model = (price: number) => ({ id: MODEL, sats_pricing: { prompt: price, completion: price, max_cost: 100, max_completion_cost: 50 } }) as Model;

function harness(options: { pins?: string[]; balance?: number; noKeys?: boolean; noModels?: boolean; emptyWallet?: boolean } = {}) {
  const pins = new Set((options.pins ?? [A, B]).map(base => new URL(base).origin));
  const choices = options.noModels ? {} : { [OPEN]: [model(1)], [A]: [model(2)], [B]: [model(3)] };
  const getCachedModels = vi.fn(() => choices);
  const discovery = {
    getCachedModels, getCachedMints: () => ({}), getCachedProviderInfo: () => ({ [A]: {}, [B]: {}, [OPEN]: {} }),
    getBaseUrlsList: () => Object.keys(choices), getDisabledProviders: () => [],
    getModelIdMappings: () => null, getModelIdMappingsEvent: () => null, setModelIdMappings() {}, setModelIdMappingsEvent() {},
    getModelPathWhitelist: () => ({}), getModelPathWhitelistEvent: () => null, setModelPathWhitelist() {}, setModelPathWhitelistEvent() {},
  } as unknown as DiscoveryAdapter;
  const keys = new Map<string, { key: string; baseUrl: string; balance: number; lastUsed: number | null }>();
  const balance = options.balance ?? 500;
  if (!options.noKeys) [A, B, OPEN].forEach(baseUrl => keys.set(baseUrl, { key: KEY, baseUrl, balance, lastUsed: null }));
  const storage = {
    getApiKey: (baseUrl: string) => keys.get(baseUrl) ?? null,
    getApiKeyDistribution: () => [...keys.values()].map(entry => ({ baseUrl: entry.baseUrl, amount: entry.balance })),
    getAllApiKeys: () => [...keys.values()],
    setApiKey: (baseUrl: string, key: string) => keys.set(baseUrl, { baseUrl, key, balance: 0, lastUsed: null }),
    updateApiKeyBalance(baseUrl: string, balance: number) { const key = keys.get(baseUrl); if (key) key.balance = balance; },
    removeApiKey: (baseUrl: string) => keys.delete(baseUrl),
    touchApiKeyLastUsed() {}, addXcashuToken() {}, removeXcashuToken() {},
    getXcashuTokens: () => ({}), flush: async () => {},
  } as unknown as StorageAdapter;
  const sendToken = vi.fn(async (_mint: string, _amount: number) => "cashuA-local-bootstrap");
  const receiveToken = vi.fn();
  const wallet = { getActiveMintUrl: () => MINT, getBalances: async () => options.emptyWallet ? {} : ({ [MINT]: 1000 }), getMintUnits: () => ({ [MINT]: "sat" }), sendToken, receiveToken } as unknown as WalletAdapter;
  const onReady = vi.fn(async (_baseUrl: string) => {});
  const wire = vi.fn<ProviderFetch>(async input => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/v1/wallet/info") return Response.json({ balance: balance * 1000, api_key: KEY });
    const response = Response.json(PASS);
    setAttestationMetadata(response, PROOF);
    return response;
  });
  const usage = createMemoryUsageTrackingDriver();
  const writeUsage = vi.spyOn(usage, "append");
  // Implement the public interface literally: keys are origins, not base URLs.
  const pinned = (origin: string) => pins.has(origin);
  const transport: EnclavaTransport = {
    pinnedOrigins: () => [...pins],
    isPinned: pinned,
    fetch: (baseUrl, mode) => (mode === "auto" || mode === "required") && pinned(baseUrl)
      ? wire
      : ambientProviderFetch(baseUrl),
    async assertReady(baseUrl, mode) {
      expect(pins.has(baseUrl)).toBe(true);
      if (mode === "auto" || mode === "required") await onReady(baseUrl);
    },
    async prime() { return new Map(); },
  };
  const config = { logger, enclava: { mode: "required" as const, transport },
    sdkStore: { getState: () => ({ clientIds: [], failedProviders: [], lastFailed: {}, providersOnCooldown: [], setLastFailedTimestamp() {}, addFailedProvider() {}, addProviderOnCooldown() {} }) } as unknown as SdkStore,
    usageTrackingDriver: usage,
  };
  const client = new RoutstrClient(wallet, storage, discovery, "min", "apikeys", config);
  const modelManager = new ModelManager(discovery, { logger });
  const params = { modelId: MODEL, path: "/v1/responses", method: "POST", baseUrl: A, mintUrl: MINT, body: { model: MODEL, input: "secret" }, trackLifecycle: false };
  const request = (overrides: Partial<RouteRequestParams> = {}) => client.routeRequest({ ...params, ...overrides });
  const routedRequest = () => routeRequests({ client, modelManager, modelId: MODEL,
    path: params.path, requestBody: params.body, walletAdapter: wallet, storageAdapter: storage, discoveryAdapter: discovery, logger, trackLifecycle: false });
  const names = () => wire.mock.calls.map(([input]) => String(input));
  const readyOrigins = () => onReady.mock.calls.map(baseUrl => new URL(baseUrl).origin);
  return { client, usage, params, config, discovery, keys, modelManager, names, onReady, readyOrigins, receiveToken, request, routedRequest, sendToken, storage, transport, wallet, wire, writeUsage };
}

afterEach(() => vi.unstubAllGlobals());

describe("Enclava client routing on the API-key flow", () => {
  it("snapshots required at routeRequests entry, before the first await", async () => {
    const h = harness({ pins: [A] });
    const ambient = vi.fn(async () => Response.json(PASS));
    vi.stubGlobal("fetch", ambient);
    const pending = h.routedRequest();
    h.client.setEnclavaMode("off");
    const response = await pending;
    await response.finalize?.();
    expect(h.names()).toContain(`${A}v1/responses`);
    expect(ambient).not.toHaveBeenCalled();
  });

  it("keeps usage rows and logs attributed to concurrent calls on one client", async () => {
    const h = harness();
    h.client.setDebugLevel("DEBUG");
    const wire = h.wire.getMockImplementation()!;
    h.wire.mockImplementation(async (input, init) => String(input).endsWith("v1/responses")
      ? Response.json({ ...PASS, id: `reply-${new URL(String(input)).host}` }) : wire(input, init));
    const run = async (sessionId: string, baseUrl: string) => {
      const lines: string[] = [];
      const log = (...args: unknown[]) => lines.push(`[req:${sessionId}] ${args.join(" ")}`);
      const response = await h.request({ sessionId, baseUrl, logger: { ...logger, log, warn: log, error: log } });
      await response.finalize?.();
      return lines.join("\n");
    };
    const [first, second] = await Promise.all([run("one", A), run("two", B)]);
    expect(first).toContain(`[req:one]`);
    expect(first).toContain(A);
    expect(first).not.toContain(B);
    expect(second).toContain(`[req:two]`);
    expect(second).toContain(B);
    expect(second).not.toContain(A);
    const rows = await h.usage.list();
    expect(rows.map(row => [row.sessionId, row.baseUrl])).toEqual(expect.arrayContaining([["one", A], ["two", B]]));
    expect((await h.usage.aggregate({ groupBy: "sessionId" })).map(row => [row.group, row.requests]).sort()).toEqual([["one", 1], ["two", 1]]);
  });

  it("retains required across selection, dispatch and failover after a flip", async () => {
    const h = harness({ pins: [A] });
    const failure = new ProviderPrewriteError("socket not written");
    h.wire.mockRejectedValue(failure);
    const dispatch = h.client.routeRequest.bind(h.client);
    vi.spyOn(h.client, "routeRequest").mockImplementation(async (params, operation) => {
      await Promise.resolve().then(() => h.client.setEnclavaMode("off"));
      return dispatch(params, operation);
    });
    const ambient = vi.fn();
    vi.stubGlobal("fetch", ambient);
    await expect(h.routedRequest()).rejects.toBe(failure);
    expect(h.names()).toEqual([`${A}v1/responses`]);
    expect(ambient).not.toHaveBeenCalled();
  });

  it("rejects an operation minted by a different client", async () => {
    const h = harness();
    const other = harness().client;
    other.setEnclavaMode("off");
    await expect(h.client.routeRequest(h.params, other.beginEnclavaOperation())).rejects.toBeInstanceOf(TypeError);
    expect(h.wire).not.toHaveBeenCalled();
  });

  it("rejects fabricated operation handles", async () => {
    const h = harness();
    const fake = { ...h.client.beginEnclavaOperation(), mode: "off" } as EnclavaOperation;
    await expect(h.client.routeRequest(h.params, fake)).rejects.toBeInstanceOf(TypeError);
    expect(h.wire).not.toHaveBeenCalled();
  });

  it.each(["off", "auto", "required"] as const)("direct requests use current mode %s", async mode => {
    const h = harness();
    h.client.setEnclavaMode(mode);
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json(PASS)));
    const transportFetch = vi.spyOn(h.transport, "fetch");
    for (const [baseUrl, pinned] of [[A, true], [OPEN, false]] as const) {
      const attempt = h.request({ baseUrl, pinnedProvider: true });
      if (mode === "required" && !pinned) {
        await expect(attempt).rejects.toMatchObject({ mode, reason: "no-enclave-claim" });
      } else {
        const response = await attempt;
        expect(response.status).toBe(200);
        await response.finalize?.();
      }
    }
    if (mode === "off") expect(transportFetch).not.toHaveBeenCalled();
  });

  it("rejects exclude: the mode no longer exists", () => {
    const h = harness();
    expect(() => h.client.setEnclavaMode("exclude" as never)).toThrow(/Invalid Enclava mode/);
  });

  it.each(["ENCLAVA_PROOF_TIMEOUT", "ENCLAVA_PROOF_NETWORK", "ENCLAVA_PROOF_HTTP_TRANSIENT",
    "ENCLAVA_PROOF_HTTP", "ENCLAVA_PROOF_UNAVAILABLE", "ENCLAVA_PROOF_MALFORMED", "ENCLAVA_CHANNEL_UNVERIFIED"] as const)("fails over with appropriate cooldown for %s", async code => {
    const h = harness();
    const strike = vi.spyOn(h.client.getProviderManager(), "markFailed");
    h.wire.mockRejectedValueOnce(new EnclavaProviderPrewriteError(code, "failed before write"));
    const response = await h.routedRequest();
    await response.finalize?.();
    expect(h.names().slice(0, 2)).toEqual([`${A}v1/responses`, `${B}v1/responses`]);
    const transient = ["ENCLAVA_PROOF_TIMEOUT", "ENCLAVA_PROOF_NETWORK", "ENCLAVA_PROOF_HTTP_TRANSIENT"].includes(code);
    expect(strike).toHaveBeenCalledTimes(transient ? 0 : 1);
    if (!transient) expect(strike.mock.calls[0]?.[1]).toContain(`code=${code}`);
  });

  it.each(["ENCLAVA_PROOF_TIMEOUT", "ENCLAVA_PROOF_NETWORK", "ENCLAVA_PROOF_HTTP_TRANSIENT",
    "ENCLAVA_PROOF_HTTP", "ENCLAVA_PROOF_UNAVAILABLE", "ENCLAVA_PROOF_MALFORMED"] as const)("persists %s but not remote text", async code => {
    const h = harness();
    const driver = createMemoryRequestLifecycleDriver();
    const error = new EnclavaProviderPrewriteError(code, "private upstream text");
    h.wire.mockRejectedValueOnce(error);
    await expect(h.request({ trackLifecycle: true, requestLifecycleDriver: driver, pinnedProvider: true })).rejects.toBe(error);
    const [request] = await driver.list();
    const trace = await driver.getTrace(request.requestId);
    const fields = { failurePhase: "attestation", errorType: error.name, errorCode: code };
    expect(trace?.attempts[0]).toMatchObject(fields);
    expect(JSON.stringify(trace)).not.toContain(error.message);
    expect(sanitizeFields(fields)).toEqual(fields);
    expect(safeEventData(fields)).toEqual(fields);
  });

  it("selects a TEE node instead of the cheapest ambient node; fails over prewrite to another pin", async () => {
    const h = harness();
    const ambient = vi.fn();
    vi.stubGlobal("fetch", ambient);
    h.wire.mockImplementationOnce(async () => { throw new ProviderPrewriteError("appraisal failed before write"); });
    const response = await routeRequests({ client: h.client, modelManager: h.modelManager, modelId: MODEL,
      path: "/v1/responses", requestBody: { model: MODEL, input: "secret" },
      walletAdapter: h.wallet, storageAdapter: h.storage, discoveryAdapter: h.discovery, logger, trackLifecycle: false });
    expect(response.status).toBe(200);
    expect(response.attestation).toEqual(PROOF);
    await response.finalize?.();
    expect(h.writeUsage).toHaveBeenCalledWith(expect.objectContaining({ attestation: PROOF }));
    expect(h.names()).toEqual([`${A}v1/responses`, `${B}v1/responses`, `${B}v1/wallet/info`]);
    expect(ambient).not.toHaveBeenCalled();
    expect(h.receiveToken).not.toHaveBeenCalled();
  });

  it("does not downgrade when the only pinned candidate fails during readiness", async () => {
    const h = harness({ pins: [A], noKeys: true, emptyWallet: true });
    const failure = new ProviderPrewriteError("listing unavailable");
    h.onReady.mockRejectedValue(failure);
    await expect(h.request()).rejects.toBe(failure);
    expect(h.sendToken).not.toHaveBeenCalled();
    expect(h.wire).not.toHaveBeenCalled();
  });

  it("fails closed before funding for cold discovery, unpinned origins, and base/browser config", async () => {
    const h = harness({ noModels: true, noKeys: true, emptyWallet: true });
    const noModel = await h.request().catch(error => error);
    expect(isEnclavaNotEligibleError(noModel)).toBe(true);
    expect(noModel).toMatchObject({ mode: "required", reason: "no-eligible-provider" });
    const unpinned = await h.request({ baseUrl: OPEN }).catch(error => error);
    expect(isEnclavaNotEligibleError(unpinned)).toBe(true);
    expect(unpinned).toMatchObject({ mode: "required", reason: "no-enclave-claim", baseUrl: OPEN });
    expect(() => new RoutstrClient(h.wallet, h.storage, h.discovery, "min", "apikeys", { enclava: { mode: "required" }, logger }))
      .toThrow(TypeError);
    expect(h.onReady).not.toHaveBeenCalled();
    expect(h.sendToken).not.toHaveBeenCalled();
  });

  it.each(["SDK", "transport"])("does not replay ambiguous failures, but cools this model after a reset and a %s deadline", async deadlineScope => {
    const h = harness();
    const providers = h.client.getProviderManager();
    const markFailed = vi.spyOn(providers, "markFailed");
    const failure = Object.assign(new Error("socket reset after send"), { code: "ECONNRESET" });
    h.wire.mockRejectedValueOnce(failure);
    await expect(h.routedRequest()).rejects.toBe(failure);
    expect(h.names()).toEqual([`${A}v1/responses`]);
    expect(markFailed).toHaveBeenCalledExactlyOnceWith(A, expect.any(String), undefined, undefined, true);

    if (deadlineScope === "SDK") {
      h.wire.mockImplementationOnce((_input, init) => new Promise((_, reject) => {
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
      }));
    } else {
      h.wire.mockRejectedValueOnce(new ProviderDeadlineError("transport headers deadline"));
    }
    await expect(h.request({ body: { model: MODEL, stream: true }, deadlines: { ttfbMs: 20 } })).rejects.toMatchObject({ name: "TimeoutError" });
    expect(h.names()).toEqual([`${A}v1/responses`, `${A}v1/responses`]);
    expect(markFailed).toHaveBeenCalledTimes(2);
    // The reset is a provider-wide transport hold; a no-headers deadline is
    // scoped to this model, so A's other models stay usable and the model
    // itself is cooled for the next selection.
    expect(markFailed).toHaveBeenNthCalledWith(1, A, expect.any(String), undefined, undefined, true);
    expect(markFailed).toHaveBeenNthCalledWith(2, A, expect.any(String), MODEL, undefined, true);
    expect(providers.isOnCooldown(A, MODEL)).toBe(true);
    expect(providers.isOnCooldown(A, "other-model")).toBe(false);
    expect(h.receiveToken).not.toHaveBeenCalled();

    const response = await h.routedRequest();
    await response.finalize?.();
    expect(h.names()).toEqual([`${A}v1/responses`, `${A}v1/responses`, `${B}v1/responses`, `${B}v1/wallet/info`]);
  });

  it("does not cool down a provider when the caller cancels in flight", async () => {
    const h = harness();
    const markFailed = vi.spyOn(h.client.getProviderManager(), "markFailed");
    const caller = new AbortController();
    h.wire.mockImplementationOnce(async () => {
      const reason = Object.assign(new Error("caller cancelled"), { code: "ECONNRESET" });
      caller.abort(reason);
      throw reason;
    });
    await expect(h.request({ signal: caller.signal })).rejects.toMatchObject({ name: "AbortError" });
    await new Promise(resolve => setImmediate(resolve));
    expect(h.names()).toEqual([`${A}v1/responses`]);
    expect(markFailed).not.toHaveBeenCalled();
    expect(h.receiveToken).not.toHaveBeenCalled();
  });

  it("does not retry the original provider after the TEE pool is exhausted", async () => {
    const h = harness();
    const failure = new ProviderPrewriteError("appraisal failed");
    h.wire.mockRejectedValue(failure);
    await expect(h.request()).rejects.toBe(failure);
    expect(h.names()).toEqual([`${A}v1/responses`, `${B}v1/responses`]);
  });

  it("fails over a stored bootstrap wallet/info appraisal failure without deleting the key", async () => {
    const h = harness({ balance: 500 });
    const entry = h.keys.get(A)!;
    entry.key = "cashuA-local-bootstrap";
    h.wire.mockRejectedValueOnce(new ProviderPrewriteError("wallet socket failed appraisal"));
    const response = await h.request();
    await response.finalize?.();
    expect(h.keys.get(A)?.key).toBe("cashuA-local-bootstrap");
    expect(h.names()).toEqual([`${A}v1/wallet/info`, `${B}v1/responses`, `${B}v1/wallet/info`]);
    expect(h.sendToken).not.toHaveBeenCalled();
  });

  it("bootstraps an unfunded second provider after the first attempt fails prewrite", async () => {
    const h = harness();
    h.keys.delete(B);
    h.wire.mockRejectedValueOnce(new ProviderPrewriteError("before first inference write"));
    const response = await h.routedRequest();
    await response.finalize?.();
    expect(response.status).toBe(200);
    expect(h.names()).toContain(`${A}v1/responses`);
    expect(h.names()).toContain(`${B}v1/responses`);
    expect(h.sendToken).toHaveBeenCalledTimes(1);
    expect(h.sendToken.mock.calls[0][1]).toBeGreaterThan(0);
    expect(h.keys.has(B)).toBe(true);
  });

  it.each(["topUp", "refundApiKey", "createProviderToken"] as const)("wallet %s without an explicit mode keeps required transport", async method => {
    const h = harness({ emptyWallet: method === "createProviderToken" });
    const ambient = vi.fn();
    vi.stubGlobal("fetch", ambient);
    const fetch = vi.spyOn(h.transport, "fetch");
    const manager = h.client.getBalanceManager();
    if (method === "topUp") {
      h.wire.mockResolvedValueOnce(Response.json({}));
      expect((await manager.topUp({ mintUrl: MINT, baseUrl: A, amount: 5, token: KEY })).success).toBe(true);
      expect(h.names()).toEqual([`${A}v1/wallet/topup`]);
    } else {
      // A bootstrap funded from a donor key uses the provider transport only
      // for the donor refund, not for the mint send. Keep only pinned donors.
      h.keys.delete(OPEN);
      const blocked = new ProviderPrewriteError("refund prewrite");
      h.wire.mockRejectedValue(blocked);
      if (method === "refundApiKey") {
        await expect(manager.refundApiKey({ baseUrl: B, apiKey: KEY, mintUrl: MINT, forceRefund: true })).rejects.toBe(blocked);
      } else {
        expect((await manager.createProviderToken({ baseUrl: A, mintUrl: MINT, amount: 5 })).success).toBe(false);
      }
      expect(h.names()).toContain(`${B}v1/wallet/refund`);
    }
    expect(fetch).toHaveBeenCalled();
    expect(fetch.mock.calls.every(([, mode]) => mode === "required")).toBe(true);
    expect(ambient).not.toHaveBeenCalled();
  });

  it("allows auto without a transport, warns only once, and refuses required", async () => {
    const h = harness();
    const warn = vi.fn();
    const client = new RoutstrClient(h.wallet, h.storage, h.discovery, "min", "apikeys", { logger: { ...logger, warn }, enclava: { mode: "auto" } });
    expect(client.getEnclavaMode()).toBe("auto");
    client.setEnclavaMode("auto");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(await client.primeEnclavaProviders()).toEqual(new Map());
    expect(() => client.setEnclavaMode("required")).toThrow(TypeError);
    expect(client.getEnclavaMode()).toBe("auto");
  });

  it("attests and uses B in required mode when A is blocked before inference", async () => {
    const h = harness();
    h.keys.get(A)!.balance = 1;
    vi.spyOn(h.client.getProviderManager(), "getRequiredSatsForModel").mockReturnValue(10);
    const failure = new ProviderTopUpUnresolvedError(A);
    const ensure = vi.spyOn(h.client.getBalanceManager(), "ensureBalance").mockRejectedValue(failure);
    const response = await h.request();
    await response.finalize?.();
    expect(response.status).toBe(200);
    expect(ensure).toHaveBeenCalledOnce();
    expect(h.names()).toEqual([`${B}v1/responses`, `${B}v1/wallet/info`]);
    expect(h.readyOrigins()).toContain(new URL(B).origin);
  });

  it("retries B in required mode after an unresolved reactive top-up on A", async () => {
    const h = harness();
    vi.spyOn(h.client.getProviderManager(), "getRequiredSatsForModel").mockReturnValue(10);
    h.wire.mockResolvedValueOnce(Response.json({ error: {
      type: "insufficient_quota", code: "insufficient_balance", message: "shortfall",
    } }, { status: 402 }));
    h.wire.mockResolvedValueOnce(Response.json({ balance: 0, api_key: KEY }));
    const failure = new ProviderTopUpUnresolvedError(A);
    const ensure = vi.spyOn(h.client.getBalanceManager(), "ensureBalance").mockRejectedValue(failure);
    const response = await h.request();
    await response.finalize?.();
    expect(response.status).toBe(200);
    expect(ensure).toHaveBeenCalledOnce();
    expect(h.names()).toEqual([`${A}v1/responses`, `${A}v1/wallet/info`, `${B}v1/responses`, `${B}v1/wallet/info`]);
    expect(h.readyOrigins()).toContain(new URL(B).origin);
  });

  it("keeps the configured client and the TEE policy in the auto-discovery streaming helper", async () => {
    const h = harness();
    const ambient = vi.fn();
    vi.stubGlobal("fetch", ambient);
    h.wire.mockImplementationOnce(async () => {
      const response = new Response(
        'data: {"choices":[{"delta":{"content":"attested hello"}}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
      setAttestationMetadata(response, PROOF);
      return response;
    });
    const run = vi.spyOn(h.client, "routeRequest");
    const onMessageAppend = vi.fn();
    const pending = fetchAIResponse({ modelId: MODEL, messageHistory: [{ role: "user", content: "secret" }],
      trackLifecycle: false, modelManager: h.modelManager,
      walletAdapter: h.wallet, storageAdapter: h.storage, discoveryAdapter: h.discovery,
    }, {
      onMessageAppend, onStreamingUpdate: vi.fn(), onThinkingUpdate: vi.fn(),
      onBalanceUpdate: vi.fn(), onTransactionUpdate: vi.fn(),
    }, { client: h.client, alertLevel: "min", logger });
    h.client.setEnclavaMode("off");
    await pending;
    expect(run).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: A }), expect.objectContaining({ mode: "required" }));
    expect(run.mock.calls[0][0]).not.toHaveProperty("mode");
    expect(onMessageAppend).toHaveBeenCalledWith(expect.objectContaining({ role: "assistant", content: "attested hello" }));
    expect((await run.mock.results[0].value).attestation).toEqual(PROOF);
    expect(h.names()).toEqual([`${A}v1/chat/completions`, `${A}v1/wallet/info`]);
    expect(ambient).not.toHaveBeenCalled();
  });

  it("cancels the SSE source with lifecycle tracking disabled even while usage is inspecting", async () => {
    const h = harness();
    const cancel = vi.fn();
    h.wire.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('data: {"id":"stream"}\n\n')); },
      cancel,
    }), { headers: { "content-type": "text/event-stream" } }));
    const response = await h.request();
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    await reader.cancel();
    expect(cancel).toHaveBeenCalledOnce();
    await response.finalize?.();
  });

  it("can use an ordinary provider in auto mode after an attested failover candidate is blocked", async () => {
    const ambient = vi.fn(async () => Response.json(PASS));
    vi.stubGlobal("fetch", ambient);
    const h = harness({ noKeys: true });
    h.client.setEnclavaMode("auto");
    const failure = new ProviderTopUpUnresolvedError(B, "req-B", undefined, "dispatched");
    vi.spyOn(h.client.getBalanceManager(), "assertNoUnresolvedTopUp").mockImplementation(
      (baseUrl: string) => {
        if (baseUrl === B) throw failure;
      }
    );
    // A -> B -> OPEN, driven by what was already attempted: the loop asks for
    // the next best candidate, it does not pass in the candidate that failed.
    vi.spyOn(h.client.getProviderManager(), "findNextBestProvider").mockImplementation(
      ((_modelId: string, _current: string, attempted: ReadonlySet<string>) =>
        !attempted.has(B) ? B : !attempted.has(OPEN) ? OPEN : null) as never
    );
    h.wire.mockImplementation(async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/v1/wallet/info") return Response.json({ balance: 0, api_key: KEY });
      // Let A fund itself; only its inference request fails, which is what
      // starts the failover chain.
      if (url.pathname === "/v1/wallet/topup") return Response.json({ ok: true });
      // A's only failure is a spent bootstrap credential: enough to start the
      // failover chain, with no refund/recovery detour of its own.
      if (url.origin === new URL(A).origin && url.pathname === "/v1/responses") {
        return Response.json(
          { detail: { error: { message: "token already spent", type: "token_already_spent" } } },
          { status: 409 }
        );
      }
      const response = Response.json(PASS);
      setAttestationMetadata(response, PROOF);
      return response;
    });

    const response = await h.request();
    await response.finalize?.();
    expect(response.status).toBe(200);
    expect(h.readyOrigins()).toContain(new URL(B).origin);
    expect(h.keys.has(B)).toBe(false);
    expect(h.keys.has(OPEN)).toBe(true);
    expect(ambient).toHaveBeenCalledWith(`${OPEN}v1/responses`, expect.anything());
    expect(h.readyOrigins()).not.toContain(new URL(OPEN).origin);
  });

  it("does not bootstrap an ordinary provider when required has no eligible fallback", async () => {
    const h = harness({ noKeys: true, pins: [A] });
    const failure = new ProviderTopUpUnresolvedError(A);
    const check = vi.spyOn(h.client.getBalanceManager(), "assertNoUnresolvedTopUp").mockImplementation(() => { throw failure; });
    await expect(h.request()).rejects.toBe(failure);
    expect(check).toHaveBeenCalledExactlyOnceWith(A);
    expect(h.sendToken).not.toHaveBeenCalled();
    expect(h.wire).not.toHaveBeenCalled();
  });

  it("preserves typed no-write failover when the outer headers deadline expires", async () => {
    const h = harness();
    h.wire.mockImplementationOnce(async (_input, init) => {
      await new Promise<void>(resolve => init!.signal!.addEventListener("abort", () => resolve(), { once: true }));
      throw new ProviderPrewriteError("readiness exceeded the caller's attempt budget");
    });
    const route = h.client.routeRequest.bind(h.client);
    const response = await route({ trackLifecycle: false, baseUrl: A, mintUrl: MINT,
      modelId: MODEL, method: "POST", path: "/v1/responses", body: { model: MODEL, stream: true }, deadlines: { ttfbMs: 20 } });
    expect(response.status).toBe(200);
    await response.finalize?.();
    expect(h.names()).toEqual([`${A}v1/responses`, `${B}v1/responses`, `${B}v1/wallet/info`]);
  });

  it("does not follow redirects from plain provider calls and rejects cross-origin dispatch", async () => {
    const redirect = vi.fn<typeof fetch>(async () => new Response(null, { status: 307, headers: { location: A } }));
    vi.stubGlobal("fetch", redirect);
    const dispatch = ambientProviderFetch(OPEN);
    expect((await dispatch(`${OPEN}v1/responses`, { method: "POST", body: "secret" })).status).toBe(307);
    expect(redirect).toHaveBeenCalledExactlyOnceWith(`${OPEN}v1/responses`, { method: "POST", body: "secret", redirect: "manual" });
    await expect(dispatch(`${A}v1/responses`, { method: "POST", body: "secret" })).rejects.toBeInstanceOf(ProviderPrewriteError);
    expect(redirect).toHaveBeenCalledTimes(1);
  });
});
