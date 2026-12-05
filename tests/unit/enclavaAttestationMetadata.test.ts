import { afterEach, describe, expect, it, vi } from "vitest";
import {
  copyAttestationMetadata,
  getAttestationMetadata,
  setAttestationMetadata,
  usageAttestationMetadata,
} from "../../client/attestationMetadata";
import { RoutstrClient } from "../../client/RoutstrClient";
import { createMemoryRequestLifecycleDriver } from "../../storage/requestLifecycle";
import { createMemoryUsageTrackingDriver } from "../../storage/usageTracking/memory";

const attestation = {
  bundle_sha256: "a".repeat(64),
  policy_sha256: "b".repeat(64),
  channel_spki_sha256: "c".repeat(64),
};
const releaseId = "d".repeat(64);
const fakeAttestation = {
  bundle_sha256: "1".repeat(64),
  policy_sha256: "2".repeat(64),
  channel_spki_sha256: "3".repeat(64),
};
const fakeHeaders = Object.fromEntries(Object.entries(fakeAttestation).map(
  ([digest, value]) => [`x-routstr-${digest.replaceAll("_", "-")}`, value]
));
const baseUrl = "https://attestation-usage.test/";
const mintUrl = "https://mint.test/";
const key = "sk-funded";
const path = "/v1/chat/completions";
const payload = {
  id: "generation",
  attestation: fakeAttestation,
  usage: { prompt_tokens: 7, completion_tokens: 8, total_tokens: 15, cost_sats: 0.25 },
};

function setup(response: Response, requestPath = path) {
  const logger: any = { log() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
  const storage: any = {
    getApiKey: () => ({ baseUrl, key, balance: 100, reserved: 0, lastUsed: null }),
    getApiKeyDistribution: () => [{ baseUrl, amount: 100, reserved: 0 }],
    updateApiKeyBalance: vi.fn(),
    touchApiKeyLastUsed: vi.fn(),
  };
  const usage = createMemoryUsageTrackingDriver();
  const client = new RoutstrClient({} as any, storage, {} as any, "ERROR", "apikeys", {
    providerManager: { getModelForProvider: async () => null } as any,
    requestLifecycleDriver: createMemoryRequestLifecycleDriver(),
    usageTrackingDriver: usage,
    sdkStore: { getState: () => ({ clientIds: [] }) } as any,
    logger,
  });
  // Model the local transport response marking separately from provider data, and
  // make the later balance read return different metadata to catch cross-talk.
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.endsWith("v1/wallet/info")) {
      const balance = new Response(JSON.stringify({ balance: 99_750, reserved: 0, api_key: key }));
      setAttestationMetadata(balance, fakeAttestation);
      return balance;
    }
    expect(url).toBe(`${baseUrl.replace(/\/$/, "")}${requestPath}`);
    return response;
  }));
  return { client, usage };
}

afterEach(() => vi.unstubAllGlobals());

describe("trusted attestation response and usage metadata", () => {
  it("does not derive provenance from headers or arbitrary response properties", () => {
    const response = Object.assign(new Response(null, { headers: fakeHeaders }), { attestation: fakeAttestation });
    const wrapper = new Response(null);
    copyAttestationMetadata(response, wrapper);
    expect(getAttestationMetadata(response)).toBeUndefined();
    expect(wrapper).not.toHaveProperty("attestation");
    expect(usageAttestationMetadata(response)).toEqual({});
  });

  it("copies only immutable digests and keeps accounting provenance per response", () => {
    const response = new Response(null);
    const original = { ...attestation, extra: "not audit data" };
    setAttestationMetadata(response, original);
    original.bundle_sha256 = fakeAttestation.bundle_sha256;
    const wrapper = new Response(null);
    copyAttestationMetadata(response, wrapper);
    expect(wrapper).toHaveProperty("attestation", attestation);
    expect(usageAttestationMetadata(wrapper)).toEqual({ attestation });
    expect(Object.isFrozen(getAttestationMetadata(wrapper))).toBe(true);
    expect(Reflect.set(wrapper, "attestation", fakeAttestation)).toBe(false);
    expect(usageAttestationMetadata(new Response(null))).toEqual({});
  });

  it.each([false, true])("keeps the appraisal in the public response and the actual usage row (SSE: %s)", async stream => {
    const body = stream ? `data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n` : JSON.stringify(payload);
    const wire = new Response(body, { headers: {
      ...fakeHeaders,
      "content-type": stream ? "text/event-stream" : "application/json",
    } });
    setAttestationMetadata(wire, attestation);
    const { client, usage } = setup(wire);
    const response = await client.routeRequest({
      baseUrl, mintUrl, path, method: "POST", modelId: "test-model",
      body: { model: "test-model", stream },
    });

    expect(response).not.toBe(wire); // lifecycle wraps it; the SSE path also tees it.
    expect(response).toHaveProperty("attestation", attestation);
    expect(getAttestationMetadata(response)).toEqual(attestation);
    expect(await response.text()).toBe(body);
    expect(await response.finalize?.()).toBe(0.25);
    expect(await usage.list()).toMatchObject([{ attestation, promptTokens: 7 }]);
  });

  it("keeps provenance on a verbatim upstream error without inventing usage", async () => {
    const requestPath = "/v1/custom";
    const body = { error: { type: "not_found", message: `Path ${requestPath} not found` } };
    const wire = Response.json(body, { status: 404, headers: fakeHeaders });
    setAttestationMetadata(wire, attestation);
    const { client, usage } = setup(wire, requestPath);
    const response = await client.routeRequest({
      baseUrl, mintUrl, path: requestPath, method: "POST", body: {},
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual(body);
    expect(getAttestationMetadata(response)).toEqual(attestation);
    expect(await usage.list()).toEqual([]);
  });

  it("does not persist provider-supplied digest headers or payload fields", async () => {
    const wire = new Response(JSON.stringify(payload), {
      headers: { ...fakeHeaders, "content-type": "application/json" },
    });
    const { client, usage } = setup(wire);
    const response = await client.routeRequest({
      baseUrl, mintUrl, path, method: "POST", modelId: "test-model",
      body: { model: "test-model" },
    });
    expect(await response.finalize?.()).toBe(0.25);
    expect(response).not.toHaveProperty("attestation");
    const [row] = await usage.list();
    expect(row).toMatchObject({ promptTokens: 7 });
    expect(row).not.toHaveProperty("attestation");
  });
});

describe("authorizing release id", () => {
  it("travels with the appraisal metadata and its usage row", async () => {
    const response = new Response("{}");
    setAttestationMetadata(response, { ...attestation, release_id: releaseId });
    expect(getAttestationMetadata(response)).toEqual({ ...attestation, release_id: releaseId });
    expect(usageAttestationMetadata(response)).toEqual({ attestation: { ...attestation, release_id: releaseId } });
  });

  it("omits the field when the transport did not record one", () => {
    const response = new Response("{}");
    setAttestationMetadata(response, attestation);
    expect(getAttestationMetadata(response)).toEqual(attestation);
    expect(usageAttestationMetadata(response).attestation).not.toHaveProperty("release_id");
  });
});
