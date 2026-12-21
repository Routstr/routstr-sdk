/**
 * No-headers timeout + triage:
 * - `route`: node's control endpoint answers -> model-scoped stall class
 *   (`markStalled`), failover proceeds;
 * - `node`: node control endpoint unreachable while the internet works ->
 *   provider-wide transport hold (`markFailed(..., true)`), failover proceeds;
 * - `local`: nothing reachable -> no cooldown and no failover through the
 *   remaining providers; the timeout surfaces to the caller.
 */

import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RoutstrClient } from "../../client/RoutstrClient";
import type { Model } from "../../core/types";
import type { SdkLogger } from "../../core/types";
import type { DiscoveryAdapter } from "../../discovery/interfaces";
import type { StorageAdapter, WalletAdapter } from "../../wallet/interfaces";

const baseUrl = "https://first.example/";
const mintUrl = "https://mint.example/";
const credential = "sk-test-key";

const model = {
  id: "test-model",
  name: "Test Model",
  sats_pricing: { prompt: 1, completion: 1, max_cost: 100 },
} as Model;

const logger: SdkLogger = {
  log: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  child() {
    return this;
  },
};

function makeClient() {
  const wallet = {
    getBalances: async () => ({}),
    getMintUnits: () => ({}),
    getActiveMintUrl: () => mintUrl,
    sendToken: async () => credential,
    receiveToken: async () => ({ success: false, message: "no refund" }),
  } as unknown as WalletAdapter;
  const storage = {
    getApiKey: () => ({ key: credential, baseUrl, balance: 399, lastUsed: null }),
    removeApiKey: vi.fn(),
    getApiKeyDistribution: () => [],
  } as unknown as StorageAdapter;
  const providerManager = {
    markFailed: vi.fn(),
    markStalled: vi.fn(),
    recordSuccess: vi.fn(),
    getFailedProviders: () => new Set<string>(),
    findNextBestProvider: vi.fn(() => null),
    getModelForProvider: vi.fn(async () => model),
    getRequiredSatsForModel: vi.fn(() => 100),
  };
  const discovery = { getCachedModels: () => ({}) } as unknown as DiscoveryAdapter;
  const client = new RoutstrClient(wallet, storage, discovery, "max", "apikeys", {
    providerManager: providerManager as any,
    logger,
  });
  vi.spyOn(client as any, "_checkBalance").mockResolvedValue(undefined);
  vi.spyOn(client as any, "_topUpIfNeeded").mockResolvedValue(undefined);
  vi.spyOn(client as any, "_spendToken").mockResolvedValue({
    token: credential,
    tokenBalance: 200,
    tokenBalanceUnit: "sat",
    tokenBalanceUnknown: false,
  });
  vi.spyOn(client as any, "_handlePostResponseBalanceUpdate").mockResolvedValue(0);
  return { client, providerManager };
}

/** Accepts the TCP connection and never writes a byte. */
async function startSilentServer(): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.on("data", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as net.AddressInfo;
  return {
    port: address.port,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Answers immediately with a JSON body (enough for a successful attempt). */
async function startHealthyServer(delayMs = 0): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.on("data", () => {
      const body = JSON.stringify({ choices: [{ message: { content: "ok" } }] });
      const reply = () => socket.write(
        "HTTP/1.1 200 OK\r\n" +
          "Content-Type: application/json\r\n" +
          `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n` +
          body
      );
      if (delayMs > 0) setTimeout(reply, delayMs);
      else reply();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as net.AddressInfo;
  return {
    port: address.port,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function makeRequestParams(silentPort: number, overrides: Record<string, unknown> = {}) {
  return {
    path: "/v1/chat/completions",
    method: "POST",
    body: { model: model.id, stream: true },
    baseUrl: `http://127.0.0.1:${silentPort}/`,
    mintUrl,
    token: credential,
    requiredSats: 100,
    headers: { "content-type": "application/json" },
    baseHeaders: { "content-type": "application/json" },
    selectedModel: model,
    deadlines: { ttfbMs: 200, idleMs: 200 },
    ...overrides,
  };
}

describe("no-headers stall triage", () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await cleanup?.();
    cleanup = undefined;
  });

  it("route verdict: cools the model with the stall class and fails over", async () => {
    const silent = await startSilentServer();
    const healthy = await startHealthyServer();
    cleanup = async () => {
      await silent.close();
      await healthy.close();
    };

    const { client, providerManager } = makeClient();
    const nextProvider = `http://127.0.0.1:${healthy.port}/`;
    providerManager.findNextBestProvider = vi.fn(() => nextProvider);
    vi.spyOn(client as any, "_diagnoseNoHeadersStall").mockResolvedValue("route");

    const response = await (client as any)._makeRequest(makeRequestParams(silent.port));

    expect(response.status).toBe(200);
    expect((response as any).baseUrl).toBe(nextProvider);
    expect(providerManager.markStalled).toHaveBeenCalledTimes(1);
    expect(providerManager.markStalled).toHaveBeenCalledWith(
      `http://127.0.0.1:${silent.port}/`,
      expect.any(String),
      "test-model",
      undefined
    );
    expect(providerManager.markFailed).not.toHaveBeenCalled();
  }, 20_000);

  it("node verdict: records a provider-wide transport hold and fails over", async () => {
    const silent = await startSilentServer();
    const healthy = await startHealthyServer();
    cleanup = async () => {
      await silent.close();
      await healthy.close();
    };

    const { client, providerManager } = makeClient();
    const nextProvider = `http://127.0.0.1:${healthy.port}/`;
    providerManager.findNextBestProvider = vi.fn(() => nextProvider);
    vi.spyOn(client as any, "_diagnoseNoHeadersStall").mockResolvedValue("node");

    const response = await (client as any)._makeRequest(makeRequestParams(silent.port));

    expect(response.status).toBe(200);
    expect(providerManager.markFailed).toHaveBeenCalledTimes(1);
    expect(providerManager.markFailed).toHaveBeenCalledWith(
      `http://127.0.0.1:${silent.port}/`,
      expect.any(String),
      undefined,
      undefined,
      true
    );
    expect(providerManager.markStalled).not.toHaveBeenCalled();
  }, 20_000);

  it("local verdict: no cooldown, no failover, recovery still runs", async () => {
    const silent = await startSilentServer();
    cleanup = () => silent.close();

    const { client, providerManager } = makeClient();
    providerManager.findNextBestProvider = vi.fn(() => "http://127.0.0.1:1/");
    vi.spyOn(client as any, "_diagnoseNoHeadersStall").mockResolvedValue("local");
    const recover = vi
      .spyOn((client as any).cashuSpender, "receiveTokenForRecovery")
      .mockResolvedValue({ success: false, message: "offline", pending: false });

    const response = await (client as any)._makeRequest(
      makeRequestParams(silent.port, { token: "cashu-test-bootstrap" })
    );

    // Same status -1 exhaustion result as a network failure, but no cooldown
    // and no attempt to fail over through unreachable nodes.
    const text = await response.text();
    expect(response.status).toBe(502);
    expect(text).toContain("all_providers_failed");
    expect(recover).toHaveBeenCalledTimes(1);
    expect(providerManager.markFailed).not.toHaveBeenCalled();
    expect(providerManager.markStalled).not.toHaveBeenCalled();
    expect(providerManager.findNextBestProvider).not.toHaveBeenCalled();
  }, 20_000);

  it("starts the headers budget at submission, not at attempt start", async () => {
    // The request log sink delays dispatch by 80 ms with a 100 ms headers
    // budget. Without re-arming on submission the timer would have 20 ms left
    // when the node gets the request; the node answers 60 ms later, so the old
    // clock would time out a healthy node.
    const slow = await startHealthyServer(60);
    cleanup = () => slow.close();

    const { client, providerManager } = makeClient();
    (client as any).requestResponseLogSink = {
      logRequest: async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
        return "req-1";
      },
    };
    const triage = vi.spyOn(client as any, "_diagnoseNoHeadersStall");

    const response = await (client as any)._makeRequest(
      makeRequestParams(slow.port, { deadlines: { ttfbMs: 100, idleMs: 100 } })
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("ok");
    expect(triage).not.toHaveBeenCalled();
    expect(providerManager.markFailed).not.toHaveBeenCalled();
    expect(providerManager.markStalled).not.toHaveBeenCalled();
  }, 20_000);
});
