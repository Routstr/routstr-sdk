import { afterEach, describe, expect, it, vi } from "vitest";
import { RoutstrClient } from "../../client/RoutstrClient";
import { noopLogger } from "../../core/types";
import type { DiscoveryAdapter } from "../../discovery/interfaces";
import type { StorageAdapter, WalletAdapter } from "../../wallet/interfaces";

const STALE = "https://stale.example/proxy/";
const FRESH = "https://fresh.example/";
const TOKEN = "private-payment-token";
const QUERY = "private-query-token";

const request = {
  path: `/v1/chat/completions?access_token=${QUERY}`,
  method: "POST",
  baseUrl: STALE,
  body: { model: "test-model", messages: [{ role: "user", content: "private-prompt" }] },
  mintUrl: "https://mint.example/",
  requiredSats: 1,
  token: TOKEN,
  headers: { Authorization: `Bearer ${TOKEN}` },
  baseHeaders: {},
  requestedModelId: "test-model",
};

function clientWithLog(entries: string[], getProviderLastUpdate: DiscoveryAdapter["getProviderLastUpdate"]) {
  const client = new RoutstrClient(
    {} as WalletAdapter,
    {} as StorageAdapter,
    { getProviderLastUpdate } as DiscoveryAdapter,
    "min",
    "apikeys",
    {
      logger: {
        ...noopLogger,
        log(message) {
          if (typeof message === "string" && message.startsWith("Attempting provider")) {
            entries.push(message);
          }
        },
        child() { return this; },
      },
    },
  );
  client.setDebugLevel("DEBUG");
  return client;
}

afterEach(() => vi.unstubAllGlobals());

describe("provider attempt reachability log", () => {
  it("logs each attempted endpoint before transport, including the failed first provider", async () => {
    const entries: string[] = [];
    const now = Date.now();
    const lookup = vi.fn((baseUrl) => baseUrl === STALE ? now - (4 * 60 + 43) * 60_000 : now);
    const client = clientWithLog(entries, lookup);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const target = new URL(url);
      entries.push(`fetch ${target.origin}${target.pathname}`);
      if (target.hostname === "stale.example") {
        throw Object.assign(new TypeError("provider connection refused"), { code: "ECONNREFUSED" });
      }
      return new Response(null, { status: 204 });
    }));
    vi.spyOn(client as any, "_handleErrorResponse").mockImplementation(
      async (params: any) => (client as any)._makeRequest({ ...params, baseUrl: FRESH }),
    );

    const response = await (client as any)._makeRequest(request);

    expect(response.status).toBe(204);
    expect(lookup.mock.calls).toEqual([[STALE], [FRESH]]);
    expect(entries).toEqual([
      "Attempting provider for test-model: https://stale.example/proxy/v1/chat/completions (reachable=false, stale 4h 43m)",
      "fetch https://stale.example/proxy/v1/chat/completions",
      "Attempting provider for test-model: https://fresh.example/v1/chat/completions (reachable=true)",
      "fetch https://fresh.example/v1/chat/completions",
    ]);
    expect(entries.join("\n")).not.toMatch(/private-payment-token|private-query-token|private-prompt/);
  });

  it("logs a never-fetched provider without exposing URL userinfo when transport rejects it", async () => {
    const entries: string[] = [];
    const client = clientWithLog(entries, () => null);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);

    await expect((client as any)._makeRequest({
      ...request,
      baseUrl: "https://private-name:private-password@unknown.example/",
    })).rejects.toThrow("without userinfo");

    expect(fetch).not.toHaveBeenCalled();
    expect(entries).toEqual([
      "Attempting provider for test-model: https://unknown.example/v1/chat/completions (reachable=false, never fetched)",
    ]);
  });
});
