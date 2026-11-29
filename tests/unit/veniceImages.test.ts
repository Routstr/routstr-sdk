import { afterEach, describe, expect, it, vi } from "vitest";
import { RoutstrClient } from "../../client/RoutstrClient";
import type { DiscoveryAdapter } from "../../discovery/interfaces";
import type { StorageAdapter, WalletAdapter } from "../../wallet/interfaces";
import { MODEL_PATH_HEADER } from "../../utils/modelPaths";

const id = "kling-v4-text-to-image";
const venice = `url=https%3A%2F%2Fapi.venice.ai%2Fapi%2Fv1&model-id=${id}`;
const other = `url=https%3A%2F%2Fother.example%2Fv1&model-id=${id}`;
const body = { model: id, prompt: "A pear", n: 2, resolution: "4K" };
const path = "/v1/images/generations";

function makeClient() {
  const client = new RoutstrClient({} as WalletAdapter, {} as StorageAdapter, {} as DiscoveryAdapter, "min", "apikeys", {
    providerManager: {
      getModelForProvider: vi.fn(async () => ({ id })),
      getRequiredSatsForModel: vi.fn(() => 100),
      recordSuccess: vi.fn(),
    } as any,
  });
  vi.spyOn(client as any, "_checkBalance").mockResolvedValue(undefined);
  vi.spyOn(client as any, "_topUpIfNeeded").mockResolvedValue(undefined);
  vi.spyOn(client as any, "_spendToken").mockResolvedValue({
    token: "sk-test", tokenBalance: 200, tokenBalanceUnit: "sat", tokenBalanceUnknown: false,
  });
  vi.spyOn(client as any, "_handlePostResponseBalanceUpdate").mockResolvedValue(123);
  return client;
}

function run(client: RoutstrClient, host: string, input: Parameters<RoutstrClient["routeRequest"]>[0]["body"] = body, headers = {}) {
  return client.routeRequest({
    path, method: "POST", baseUrl: `https://${host}.example/`, mintUrl: "https://mint.example/",
    body: input, headers, modelId: id, trackLifecycle: false,
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("Venice image routing", () => {
  it("discovers an exclusively Venice route and returns the compat shape and accounting", async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/v1/models/paths/model")) return Response.json({ data: [{ path: venice }] });
      expect(url).toBe("https://native-only.example/v1/image/generate");
      expect(new Headers(init?.headers).get(MODEL_PATH_HEADER)).toBe(venice);
      expect(JSON.parse(String(init?.body))).toEqual({ model: id, prompt: "A pear", variants: 2, resolution: "4K" });
      return Response.json({ id: "native-id", images: ["one", "two"], request: { prompt: "A pear" } }, {
        headers: { "X-Routstr-Cost-Msats": "123000", "Content-Length": "234" },
      });
    });
    vi.stubGlobal("fetch", fetch);
    const response = await run(makeClient(), "native-only");
    expect(await response.json()).toMatchObject({ id: "native-id", data: [{ b64_json: "one" }, { b64_json: "two" }] });
    expect(response.headers.get("x-routstr-cost-msats")).toBe("123000");
    expect(response.headers.get("content-length")).toBeNull();
    expect(await response.finalize?.()).toBe(123);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(body).toEqual({ model: id, prompt: "A pear", n: 2, resolution: "4K" });
  });

  it("honors an explicit Venice selector without discovering paths", async () => {
    const fetch = vi.fn(async (url: string) => {
      expect(url).toBe("https://pinned.example/v1/image/generate");
      return Response.json({ images: ["one"] });
    });
    vi.stubGlobal("fetch", fetch);
    const response = await run(makeClient(), "pinned", body, { [MODEL_PATH_HEADER]: venice });
    expect(await response.json()).toMatchObject({ data: [{ b64_json: "one" }] });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not replay a paid generation if the successful response body fails", async () => {
    const fetch = vi.fn(async () => new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError("image body disconnected")); },
    }), { headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetch);
    const client = makeClient();
    const handleError = vi.spyOn(client as any, "_handleErrorResponse");
    await expect(run(client, "broken", body, { [MODEL_PATH_HEADER]: venice })).rejects.toThrow("image body disconnected");
    expect(handleError).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["mixed", [venice, other], body],
    ["unverified", [], body],
    ["plain", [venice], { model: id, prompt: "A pear", n: 1 }],
    ["unsupported", [venice], { ...body, response_format: "url" }],
  ] as const)("does not rewrite %s requests", async (host, paths, input) => {
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/v1/models/paths/model")) return Response.json({ data: paths.map(path => ({ path })) });
      expect(url).toBe(`https://${host}.example${path}`);
      expect(new Headers(init?.headers).has(MODEL_PATH_HEADER)).toBe(false);
      expect(JSON.parse(String(init?.body))).toEqual(input);
      return Response.json({ data: [{ url: "https://example.org/image" }] });
    }));
    const response = await run(makeClient(), host, input);
    expect(await response.json()).toEqual({ data: [{ url: "https://example.org/image" }] });
  });
});
