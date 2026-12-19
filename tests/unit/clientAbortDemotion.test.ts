/**
 * A caller that gives up before the first byte has measured the provider for
 * us. Today that information is thrown away: the abort is excluded from every
 * demotion path, so the retry that follows picks the same silent node and waits
 * again — the retry loop that makes one slow provider look like a broken node.
 *
 * These tests use a real socket that completes the handshake and never writes,
 * so the abort has to travel through the actual fetch implementation rather
 * than a mocked one that can be resolved on demand.
 */

import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RoutstrClient } from "../../client/RoutstrClient";
import type { DiscoveryAdapter } from "../../discovery/interfaces";
import type { Model, SdkLogger } from "../../core/types";
import type { StorageAdapter, WalletAdapter } from "../../wallet/interfaces";
import { MODEL_PATH_HEADER, canonicalModelPath, deepSeekModelPath } from "../../utils/modelPaths";

const baseUrl = "https://silent.example/";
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

/** Completes the TCP handshake, reads the request, and never answers. */
async function startSilentServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.on("data", () => {
      // Deliberately no write: the caller must give up on its own.
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as net.AddressInfo;
  return {
    port,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Completes the handshake, sends response headers and one SSE chunk, then stalls. */
async function startStallingAfterHeadersServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.on("data", () => {
      socket.write(
        "HTTP/1.1 200 OK\r\n" +
          "Content-Type: text/event-stream\r\n" +
          "transfer-encoding: chunked\r\n\r\n"
      );
      const payload = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n';
      socket.write(payload.length.toString(16) + "\r\n" + payload + "\r\n");
      // Then silence — the caller will abort mid-stream.
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as net.AddressInfo;
  return {
    port,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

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
    recordSuccess: vi.fn(),
    getFailedProviders: () => new Set<string>(),
    findNextBestProvider: vi.fn(() => null),
    getModelForProvider: vi.fn(async () => model),
    getRequiredSatsForModel: vi.fn(() => 100),
    getCooldowns: () => new Map(),
  };
  const client = new RoutstrClient(wallet, storage, {} as DiscoveryAdapter, "max", "apikeys", {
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
  return client;
}

function makeRequestParams(serverPort: number, signal: AbortSignal, stallMs: number) {
  return {
    path: "/v1/chat/completions",
    method: "POST",
    body: { model: model.id, stream: true },
    baseUrl: `http://127.0.0.1:${serverPort}/`,
    mintUrl,
    token: credential,
    requiredSats: 100,
    headers: { "content-type": "application/json" },
    baseHeaders: { "content-type": "application/json" },
    selectedModel: model,
    requestedModelId: model.id,
    signal,
    clientAbortStallMs: stallMs,
    deadlines: { ttfbMs: 30_000, idleMs: 30_000 },
  };
}

describe("client abort before the first token", () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanup?.();
    cleanup = undefined;
  });

  it("cools that model on the provider when the caller waited past the stall threshold", async () => {
    const silent = await startSilentServer();
    cleanup = silent.close;
    const client = makeClient();
    const markFailed = (client as any).providerManager.markFailed as ReturnType<typeof vi.fn>;

    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 120);

    await expect(
      (client as any)._makeRequest(makeRequestParams(silent.port, controller.signal, 40))
    ).rejects.toMatchObject({ name: "AbortError" });
    clearTimeout(abortTimer);

    expect(markFailed).toHaveBeenCalledTimes(1);
    const [failedBaseUrl, reason, modelId, modelPath, transportFailure] = markFailed.mock.calls[0]!;
    expect(failedBaseUrl).toBe(`http://127.0.0.1:${silent.port}/`);
    expect(reason).toBe("Client aborted before first token");
    // Scoped to the model: one slow model must not demote the provider, and an
    // abort must not be counted as a provider-wide transport failure.
    expect(modelId).toBe(model.id);
    expect(modelPath).toBeUndefined();
    expect(transportFailure).toBeUndefined();
  }, 20_000);

  it("does not cool the provider when the caller aborts before the threshold", async () => {
    const silent = await startSilentServer();
    cleanup = silent.close;
    const client = makeClient();
    const markFailed = (client as any).providerManager.markFailed as ReturnType<typeof vi.fn>;

    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 40);

    await expect(
      (client as any)._makeRequest(makeRequestParams(silent.port, controller.signal, 10_000))
    ).rejects.toMatchObject({ name: "AbortError" });
    clearTimeout(abortTimer);

    // Cancellation is not evidence: a user stopping a request, or a client
    // switching sessions, arrives through the same abort signal.
    expect(markFailed).not.toHaveBeenCalled();
  }, 20_000);

  it("records nothing when the caller's signal was already aborted", async () => {
    const client = makeClient();
    const markFailed = (client as any).providerManager.markFailed as ReturnType<typeof vi.fn>;

    const controller = new AbortController();
    controller.abort();

    await expect(
      (client as any)._makeRequest(makeRequestParams(1, controller.signal, 0))
    ).rejects.toMatchObject({ name: "AbortError" });

    expect(markFailed).not.toHaveBeenCalled();
  }, 20_000);

  it("does not cool the provider when the caller aborts after headers, even past the threshold", async () => {
    const stalled = await startStallingAfterHeadersServer();
    cleanup = stalled.close;
    const client = makeClient();
    const markFailed = (client as any).providerManager.markFailed as ReturnType<typeof vi.fn>;

    // The abort lands well past the threshold, but headers already arrived, so
    // this is a stream, not a first-token stall.
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 120);

    const response = await (client as any)._makeRequest(
      makeRequestParams(stalled.port, controller.signal, 10)
    );
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toBeTruthy();
    clearTimeout(abortTimer);

    expect(markFailed).not.toHaveBeenCalled();
  }, 20_000);

  it("cools only the pinned model path the request actually used", async () => {
    const silent = await startSilentServer();
    cleanup = silent.close;
    const client = makeClient();
    const markFailed = (client as any).providerManager.markFailed as ReturnType<typeof vi.fn>;
    const selector = deepSeekModelPath(model.id);
    const expectedPath = canonicalModelPath(selector);

    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 120);
    const params = makeRequestParams(silent.port, controller.signal, 40);
    params.baseHeaders = {
      "content-type": "application/json",
      [MODEL_PATH_HEADER]: selector,
    } as typeof params.baseHeaders;

    await expect((client as any)._makeRequest(params)).rejects.toMatchObject({ name: "AbortError" });
    clearTimeout(abortTimer);

    expect(markFailed).toHaveBeenCalledTimes(1);
    const [, , modelId, modelPath] = markFailed.mock.calls[0]!;
    expect(modelId).toBe(model.id);
    // Same canonical path identity the stream-stall path and recordSuccess use,
    // so a sibling route staying healthy is not collateral.
    expect(modelPath).toBe(expectedPath);
  }, 20_000);

  it("does not cool a provider when the abort happened before any request was submitted", async () => {
    // An attested transport spends time appraising a channel before it writes
    // anything, yet returns the caller's abort reason even then. Submission is
    // unknown here (the transport never reported it), so no demotion.
    const client = makeClient();
    const markFailed = (client as any).providerManager.markFailed as ReturnType<typeof vi.fn>;
    (client as any).selectProviderDispatch = () => ({
      attested: true,
      fetch: (_input: unknown, init?: RequestInit) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
        }),
    });

    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 80);

    await expect(
      (client as any)._makeRequest(makeRequestParams(1, controller.signal, 10))
    ).rejects.toBeTruthy();
    clearTimeout(abortTimer);

    expect(markFailed).not.toHaveBeenCalled();
  }, 20_000);

  it("does not turn a transport failure into a cooldown when the caller aborts during a slow lifecycle write", async () => {
    const client = makeClient();
    const markFailed = (client as any).providerManager.markFailed as ReturnType<typeof vi.fn>;
    const controller = new AbortController();
    // The fetch fails while the caller has not aborted. Only afterwards, during
    // the awaited lifecycle update, does the signal flip. Reading the signal or
    // the clock at catch time (after the await) would misattribute the failure.
    (client as any).selectProviderDispatch = () => ({
      attested: false,
      fetch: async () => {
        throw new Error("boom");
      },
    });
    const lifecycle = {
      event: async () => {},
      beginAttempt: async () => ({ attemptId: "a1", ordinal: 1 }),
      updateAttempt: async () => {
        controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 5));
      },
    };

    const params = { ...makeRequestParams(1, controller.signal, 1), lifecycle };
    await expect((client as any)._makeRequest(params)).rejects.toThrow("boom");

    expect(markFailed).not.toHaveBeenCalled();
  }, 20_000);
});
