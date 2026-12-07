/**
 * Accounting for a paid reply runs behind the response, not in front of it.
 *
 * A `/v1/wallet/info` read used to sit between the provider's answer and the
 * 200 the caller paid for: a node that answered the request and then stalled on
 * the balance read held (or, on abort, discarded) a completed answer. These
 * tests pin the new contract: `routeRequest` hands the answer over at once, the
 * body is intact for the caller, and `finalize()` settles the accounting.
 */

import { describe, expect, it, vi } from "vitest";
import { RoutstrClient } from "../../client/RoutstrClient";
import { createMemoryUsageTrackingDriver } from "../../storage/usageTracking/memory";
import { createMemoryRequestLifecycleDriver } from "../../storage/requestLifecycle";
import type { StorageAdapter } from "../../wallet/interfaces";

const baseUrl = "https://provider.example.com/";
const mintUrl = "https://mint.example.com/";
const KEY = "sk-key-123";

const JSON_HEADERS = { "content-type": "application/json" };

/** Cost belongs to this reply; wallet balance is only reconciliation. */
const answerBody = JSON.stringify({
  id: "gen-1",
  usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30, cost_sats: 0.125 },
});

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeClient(options: { balanceRead?: Deferred<any> } = {}) {
  const c: any = Object.create(RoutstrClient.prototype);
  c.logger = { log() {}, warn() {}, error() {}, child() { return this; } };

  const rows: any[] = [];
  c.usageTrackingDriver = { append: async (entry: any) => { rows.push(entry); } };
  c.sdkStore = { getState: () => ({ clientIds: [] }) };

  const storage = {
    getApiKey: () => ({ baseUrl, key: KEY, balance: 0, reserved: 0, lastUsed: null }),
    updateApiKeyBalance: vi.fn(),
    touchApiKeyLastUsed: vi.fn(),
    removeApiKey: vi.fn(),
  } as unknown as StorageAdapter;
  c.storageAdapter = storage;

  // The provider's post-reply balance read. Left pending until the test
  // releases it, so "did the response wait for it?" is answerable.
  const read = options.balanceRead ?? deferred<any>();
  c.balanceManager = {
    getTokenBalance: vi.fn(() => read.promise),
  };

  c._prepareRoutedRequestWithMintFailover = vi.fn(async () => ({
    response: new Response(answerBody, { headers: JSON_HEADERS }),
    tokenUsed: KEY,
    baseUrlUsed: baseUrl,
    modelId: "some-model",
    clientApiKey: undefined,
    usagePromise: Promise.resolve({}),
  }));

  return { client: c, rows, storage, read };
}

const params = {
  path: "/v1/chat/completions",
  method: "POST",
  baseUrl,
  mintUrl,
  modelId: "some-model",
  body: { model: "some-model" },
  trackLifecycle: false,
};

describe("non-streaming accounting is not on the response path", () => {
  it.each([false, true])("keeps both sessions when upstream reuses an ID (lifecycle: %s)", async trackLifecycle => {
    const { client, read } = makeClient();
    const usage = createMemoryUsageTrackingDriver();
    client.usageTrackingDriver = usage;
    client.requestLifecycleDriver = createMemoryRequestLifecycleDriver();
    read.resolve({ amount: 150_000, reserved: 0, unit: "msat", apiKey: KEY, readSeq: 1 });

    for (const sessionId of ["one", "two"]) {
      const response = await client.routeRequest({ ...params, sessionId, trackLifecycle });
      await response.finalize();
      const [row] = await usage.list({ sessionId });
      expect(row).toMatchObject({ upstreamResponseId: "gen-1", requestId: response.requestId });
      if (trackLifecycle) expect(row.id).toBe(response.requestId);
    }
    const rows = await usage.list();
    expect(rows.map(row => row.sessionId).sort()).toEqual(["one", "two"]);
    expect(new Set(rows.map(row => row.id)).size).toBe(2);
  });

  it("returns the answer while the provider balance read is still pending", async () => {
    const { client, read } = makeClient();

    // Would hang forever if the balance read were awaited inline.
    const response = await client.routeRequest(params);

    expect(response.status).toBe(200);
    expect(read.promise).toBeDefined();

    read.resolve({ amount: 150_000, reserved: 0, unit: "msat", apiKey: KEY, readSeq: 1 });
    expect(await response.finalize?.()).toBe(0.125);
    expect(response.satsSpent).toBe(0.125);
  });

  it("records image usage from headers without cloning or consuming the image", async () => {
    const { client, read, rows } = makeClient();
    const bytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47);
    const image = new Response(bytes, { headers: {
      "content-type": "Image/PNG",
      "x-routstr-cost-msats": "125",
      "x-routstr-image-count": "1",
    } });
    const clone = vi.spyOn(image, "clone");
    const prepare = client._prepareRoutedRequestWithMintFailover.getMockImplementation()!;
    client._prepareRoutedRequestWithMintFailover.mockImplementation(async () => ({
      ...(await prepare()), response: image,
    }));

    const response = await client.routeRequest(params);
    read.resolve({ amount: 150_000, reserved: 0, unit: "msat", apiKey: KEY, readSeq: 1 });
    expect(await response.finalize()).toBe(0.125);
    expect(rows).toMatchObject([{ outputImages: 1, totalMsats: 125 }]);
    expect(clone).not.toHaveBeenCalled();
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it("returns 0, not a shared-wallet delta, when a JSON reply omits cost", async () => {
    const { client, read, rows } = makeClient();
    const prepare = client._prepareRoutedRequestWithMintFailover.getMockImplementation()!;
    client._prepareRoutedRequestWithMintFailover.mockImplementation(async () => {
      const result = await prepare();
      result.response = new Response(JSON.stringify({ id: "gen-missing", usage: { total_tokens: 2 } }), {
        headers: JSON_HEADERS,
      });
      return result;
    });
    const response = await client.routeRequest(params);
    read.resolve({ amount: 150_000, reserved: 0, unit: "msat", apiKey: KEY, readSeq: 1 });
    expect(await response.finalize()).toBe(0);
    expect(rows[0].satsCost).toBe(0);
    expect(rows[0]).not.toHaveProperty("reportedSatsCost");
  });

  it("leaves the body untouched for the caller, and still accounts from it", async () => {
    const { client, rows, storage, read } = makeClient();

    const response = await client.routeRequest(params);
    // The caller reads the answer immediately, before accounting settles.
    expect(await response.json()).toMatchObject({ id: "gen-1" });

    read.resolve({ amount: 150_000, reserved: 0, unit: "msat", apiKey: KEY, readSeq: 1 });
    await response.finalize?.();

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      upstreamResponseId: "gen-1",
      requestId: "gen-1",
      modelId: "some-model",
      baseUrl,
    });
    expect(storage.updateApiKeyBalance).toHaveBeenCalledWith(baseUrl, 150, 0);
  });

  it("accounts even when the caller never awaits finalize", async () => {
    const { client, rows, read } = makeClient();

    await client.routeRequest(params);
    read.resolve({ amount: 150_000, reserved: 0, unit: "msat", apiKey: KEY, readSeq: 1 });
    await vi.waitFor(() => expect(rows).toHaveLength(1));
  });

  it("still returns the answer when the balance read fails", async () => {
    const { client, rows } = makeClient({
      balanceRead: { promise: Promise.reject(new Error("read timed out")), resolve: () => {} },
    });

    const response = await client.routeRequest(params);
    expect(await response.text()).toBe(answerBody);
    // Unknown balance: cost falls back to the reply's own usage, answer intact.
    await expect(response.finalize?.()).resolves.toBeTypeOf("number");
    expect(rows).toHaveLength(1);
  });

  it("publishes the provider ID before the response leaves", async () => {
    const { client, read } = makeClient();

    const response = await client.routeRequest(params);
    expect((response as any).upstreamResponseId).toBe("gen-1");
    expect((response as any).requestId).toBe("gen-1");

    read.resolve({ amount: 200_000, reserved: 0, unit: "msat", apiKey: KEY, readSeq: 1 });
    await response.finalize?.();
  });
});

describe("out-of-order accounting", () => {
  it("keeps each reply's cost without overwriting the newer snapshot", async () => {
    const { client, rows, storage } = makeClient();
    const olderRead = deferred<any>();
    const newerRead = deferred<any>();
    client.balanceManager.getTokenBalance
      .mockImplementationOnce(() => olderRead.promise)
      .mockImplementationOnce(() => newerRead.promise);
    // Use distinct provider IDs so both usage entries can be checked.
    const prepare = client._prepareRoutedRequestWithMintFailover;
    const makePrepared = prepare.getMockImplementation()!;
    prepare.mockImplementationOnce(async () => {
      const prepared = await makePrepared();
      prepared.response = new Response(answerBody.replace("gen-1", "gen-older").replace("0.125", "0.25"), {
        headers: JSON_HEADERS,
      });
      return prepared;
    });

    const older = await client.routeRequest(params);
    const newer = await client.routeRequest(params);
    newerRead.resolve({ amount: 150_000, reserved: 0, unit: "msat", apiKey: KEY, readSeq: 2 });
    expect(await newer.finalize()).toBe(0.125);
    olderRead.resolve({ amount: 170_000, reserved: 0, unit: "msat", apiKey: KEY, readSeq: 1 });
    expect(await older.finalize()).toBe(0.25);
    expect(older.satsSpent).toBe(0.25);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.upstreamResponseId === "gen-older")).toMatchObject({ satsCost: 0.25 });
    expect(storage.updateApiKeyBalance).toHaveBeenCalledTimes(1);
    expect(storage.updateApiKeyBalance).toHaveBeenCalledWith(baseUrl, 150, 0);
  });

  it.each([
    { amount: 170_000, reserved: 0, balanceUnknown: true },
    { amount: -1, reserved: 0 },
    { amount: 170_000, reserved: -1 },
  ])("preserves reported cost despite an unusable balance read: %j", async (readResult) => {
    const { client, storage, read } = makeClient();
    const response = await client.routeRequest(params);
    read.resolve({ ...readResult, unit: "msat", apiKey: KEY, readSeq: 1 });
    expect(await response.finalize()).toBe(0.125);
    expect(storage.updateApiKeyBalance).not.toHaveBeenCalled();
  });
});
