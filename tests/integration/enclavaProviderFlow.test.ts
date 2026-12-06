import { createHash, X509Certificate } from "node:crypto";
import { createServer } from "node:https";
import type { ServerResponse } from "node:http";
import type { TLSSocket } from "node:tls";
import { EventStore } from "applesauce-core";
import { finalizeEvent, getPublicKey, type Filter, type NostrEvent } from "applesauce-core/helpers";
import { of } from "rxjs";
import { afterEach, expect, it, vi } from "vitest";
import { ENCLAVA_PROOF_BUNDLE_MEDIA_TYPE, ENCLAVA_PROOF_BUNDLE_PATH, type EnclavaAppraiseInput } from "../../client/EnclavaAttest";
import { noopLogger } from "../../core/types";
import { createEnclavaTransport, ModelManager, RoutstrClient } from "../../node";
import { createDiscoveryAdapterFromStore, createMemoryDriver, createSdkStore, createStorageAdapterFromStore } from "../../storage";
import { createMemoryUsageTrackingDriver } from "../../storage/usageTracking/memory";
import type { WalletAdapter } from "../../wallet/interfaces";
import { nodeTag, enclavaProofBundle, enclavaReleaseContent, enclavaTestPolicy, listingTag, passEnclavaTestAppraisal } from "../fixtures/enclavaAppraisal";
import { ENCLAVA_TEST_TLS_CERT as cert, ENCLAVA_TEST_TLS_KEY as key } from "../fixtures/enclavaTls";

const relay = vi.hoisted(() => ({ events: [] as NostrEvent[], filters: [] as Filter[] }));
vi.mock("applesauce-relay", () => ({
  RelayPool: class {
    request(_urls: string[], filter: Filter) {
      relay.filters.push(filter);
      return of(...relay.events.filter(event => filter.kinds?.includes(event.kind) &&
        (!filter.authors || filter.authors.includes(event.pubkey))));
    }
  },
}));

const mintUrl = "https://mint.invalid";
const modelId = "loopback-model";
const inferencePath = "/v1/chat/completions";
const canonicalKey = "sk-loopback-only";
const bootstrapToken = "cashu-local-fixture-1";
const prompt = "secret loopback prompt";
const fakeDigest = "f".repeat(64);
const digest = `sha256:${"a".repeat(64)}`;
const imageRepository = "ghcr.io/routstr/core";
const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const keyFor = (n: number) => new Uint8Array(32).fill(n);
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  relay.events.length = 0;
  relay.filters.length = 0;
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function setup(failProof?: number, refreshOnProof?: number, ttlMs = 30_000) {
  const connections: TLSSocket[] = [];
  const httpBytes = new Map<TLSSocket, number>();
  const certBySocket = new Map<TLSSocket, Buffer>();
  const proofs: { bundle: Uint8Array; nonce: string | null; authorization?: string; socket: TLSSocket }[] = [];
  const paid: { path: string; auth?: string; body: string; socket: TLSSocket }[] = [];
  const appraised: { socket: TLSSocket; observedSpki: string | undefined }[] = [];
  let origin: string;
  let inferenceReply: ((res: ServerResponse) => void) | undefined;
  const server = createServer({ key, cert }, (req, res) => {
    const url = new URL(req.url!, origin);
    const socket = req.socket as TLSSocket;
    if (url.pathname === ENCLAVA_PROOF_BUNDLE_PATH) {
      const nonce = url.searchParams.get("nonce")!;
      const bundle = enclavaProofBundle(digest, origin, Uint8Array.from(Buffer.from(nonce, "base64url")));
      proofs.push({ bundle, nonce, authorization: req.headers.authorization, socket });
      res.writeHead(200, { "content-type": ENCLAVA_PROOF_BUNDLE_MEDIA_TYPE });
      res.end(bundle);
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      paid.push({ path: url.pathname, auth: req.headers.authorization, body: Buffer.concat(chunks).toString(), socket });
      if (url.pathname === inferencePath && inferenceReply) return inferenceReply(res);
      const payload = url.pathname === "/v1/wallet/info" ? { balance: 100_000, api_key: canonicalKey }
        : url.pathname === "/v1/wallet/topup" ? {}
        : url.pathname === "/v1/wallet/refund" ? { token: "cashu-local-refund" }
        : { id: "loopback-completion", usage: { prompt_tokens: 7, completion_tokens: 8, cost_sats: 0.25 } };
      res.writeHead(200, { "content-type": "application/json", "x-routstr-request-id": "loopback-id",
        "x-routstr-bundle-sha256": fakeDigest, "x-routstr-policy-sha256": fakeDigest, "x-routstr-channel-spki-sha256": fakeDigest });
      res.end(JSON.stringify(payload));
    });
  });
  server.on("secureConnection", socket => {
    connections.push(socket);
    const localCert = socket.getCertificate();
    if (localCert?.raw) certBySocket.set(socket, localCert.raw);
    socket.on("data", data => httpBytes.set(socket, (httpBytes.get(socket) ?? 0) + data.length));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  cleanups.push(async () => {
    for (const socket of connections) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No loopback address");
  origin = `https://127.0.0.1:${address.port}`;
  const baseUrl = `${origin}/`;

  const { store, hydrate } = createSdkStore({ driver: createMemoryDriver() });
  await hydrate;
  const storage = createStorageAdapterFromStore(store);
  const discovery = createDiscoveryAdapterFromStore(store);
  discovery.setBaseUrlsList([baseUrl]);
  discovery.setCachedModels({ [baseUrl]: [{ id: modelId, name: modelId,
    sats_pricing: { prompt: 0, completion: 0, request: 1, image: 0, web_search: 0,
      internal_reasoning: 0, max_cost: 1, max_prompt_cost: 0, max_completion_cost: 0 } }] });
  const eventStore = new EventStore();
  const providerKey = keyFor(1), releaseKey = keyFor(2), reviewer = keyFor(3);
  const pubkey = getPublicKey(providerKey);
  const coordinate = `38421:${pubkey}:loopback`;
  const created_at = Math.floor(Date.now() / 1000);
  const release = finalizeEvent({ kind: 8428, created_at, tags: [],
    content: enclavaReleaseContent(`${imageRepository}@${digest}`, digest),
  }, releaseKey);
  eventStore.add(release);
  const announcement = finalizeEvent({ kind: 38421, created_at, content: "", tags: [
    ["d", "loopback"], ["u", origin], nodeTag(origin), listingTag(origin),
  ] }, providerKey);
  eventStore.add(announcement);
  eventStore.add(finalizeEvent({ kind: 38425, created_at, content: "", tags: [
    ["d", pubkey], ["node", pubkey], ["t", "lgtm"],
  ] }, reviewer));
  const withdrawal = finalizeEvent({ kind: 38421, created_at: created_at + 1,
    tags: [["d", "loopback"]], content: "" }, providerKey);
  const modelManager = new ModelManager(discovery, { eventStore, routstrPubkey: getPublicKey(reviewer), logger: noopLogger });

  let tokenCount = 0;
  const sendToken = vi.fn<WalletAdapter["sendToken"]>(async (_mint, _amount, _key, persist) => {
    const token = `cashu-local-fixture-${++tokenCount}`;
    await persist?.(token);
    return token;
  });
  const receiveToken = vi.fn<WalletAdapter["receiveToken"]>(async () => ({ success: true, amount: 7, unit: "sat" }));
  const wallet: WalletAdapter = { sendToken, receiveToken, getBalances: async () => ({ [mintUrl]: 100 }),
    getMintUnits: () => ({ [mintUrl]: "sat" }), getActiveMintUrl: () => mintUrl };
  const appraiser = async (input: EnclavaAppraiseInput) => {
    const proof = proofs.at(-1)!;
    // The transport reads the proof first (to learn the digest), then opens the
    // paid socket; the paid socket is the newest connection at appraisal time.
    const paidSocket = connections.at(-1)!;
    const observedSpki = input.context.observed_channel_spki_sha256;
    expect(proof.socket).toBe(connections.at(-2));
    expect(httpBytes.get(paidSocket)).toBeUndefined();
    expect(input.bundle).toEqual(proof.bundle);
    expect(Buffer.from(proof.nonce!, "base64url").toString("hex")).toBe(input.context.challenge_nonce);
    expect(input.context.expected_target_origin).toBe(origin);
    expect(proof.authorization).toBeUndefined();
    appraised.push({ socket: paidSocket, observedSpki });
    if (proofs.length === refreshOnProof) {
      relay.events.push(withdrawal);
      await modelManager.refreshNostrEvents();
    }
    const outcome = await passEnclavaTestAppraisal(input);
    return proofs.length === failProof ? { ...outcome, verdict: "FAIL" as const } : outcome;
  };
  const usage = createMemoryUsageTrackingDriver();
  const transport = createEnclavaTransport({
    pins: [{ coordinate, origin, releasePubkey: getPublicKey(releaseKey), imageRepository, appraiser, ca: cert, ttlMs }],
    modelManager, discoveryAdapter: discovery,
  });
  const client = new RoutstrClient(wallet, storage, discovery, "min", "apikeys", {
    logger: noopLogger, sdkStore: store, usageTrackingDriver: usage,
    enclava: { mode: "required", transport },
  });
  const ambient = vi.fn(async () => { throw new Error("Unexpected ambient HTTP in loopback flow"); });
  vi.stubGlobal("fetch", ambient);
  const route = () => client.routeRequest({ baseUrl, mintUrl, path: inferencePath, method: "POST", modelId,
    pinnedProvider: true, body: { model: modelId, messages: [{ role: "user", content: prompt }] } });
  return { setInferenceReply: (reply: (res: ServerResponse) => void) => { inferenceReply = reply; },
    client, storage, baseUrl, usage, paid, proofs, appraised, httpBytes, certBySocket, ambient, route, sendToken, receiveToken, eventStore, modelManager, withdrawal, coordinate, origin, releaseId: release.id, listingId: announcement.id };
}

it("exchanges a bootstrap token, routes inference, and tops up on appraised HTTPS sockets", async () => {
  const t = await setup();
  const response = await t.route();
  expect(await response.json()).toMatchObject({ id: "loopback-completion" });
  expect(await response.finalize?.()).toBe(0.25);
  expect(t.paid[0]).toMatchObject({ path: "/v1/wallet/info", auth: `Bearer ${bootstrapToken}` });
  const inference = t.paid.find(request => request.path === inferencePath)!;
  // Every paid socket gets a distinct challenge and locally recorded evidence.
  const inferenceIndex = t.appraised.findIndex(entry => entry.socket === inference.socket);
  expect(inferenceIndex).toBeGreaterThan(0);
  expect(new Set(t.proofs.map(p => sha256(p.bundle))).size).toBe(3);
  expect(t.proofs).toHaveLength(3);
  expect(JSON.parse(inference.body)).toMatchObject({ messages: [{ content: prompt }] });
  const spki = new X509Certificate(t.certBySocket.get(inference.socket)!).publicKey.export({ type: "spki", format: "der" });
  const expectedAudit = { bundle_sha256: sha256(t.proofs[inferenceIndex].bundle), policy_sha256: sha256(enclavaTestPolicy(digest, t.origin)),
    channel_spki_sha256: sha256(spki), release_id: t.releaseId, listing_id: t.listingId };
  expect(t.appraised[0].observedSpki).toBe(expectedAudit.channel_spki_sha256);
  expect(response.headers.get("x-routstr-bundle-sha256")).toBe(fakeDigest);
  expect(response.attestation).toEqual(expectedAudit);
  expect(await t.usage.list()).toMatchObject([{ attestation: expectedAudit, promptTokens: 7 }]);
  expect(t.storage.getApiKey(t.baseUrl)?.key).toBe(canonicalKey);

  const balance = t.client.getBalanceManager();
  await expect(balance.topUp({ baseUrl: t.baseUrl, mintUrl, token: canonicalKey, amount: 7 }))
    .resolves.toMatchObject({ success: true });
  expect(t.paid.find(request => request.path === "/v1/wallet/topup")).toMatchObject({
    auth: `Bearer ${canonicalKey}`, body: JSON.stringify({ cashu_token: "cashu-local-fixture-2" }),
  });
  // wallet/info, inference and top-up each read a proof for digest selection.
  expect(t.proofs).toHaveLength(4);
  expect(t.ambient).not.toHaveBeenCalled();
});

it("receives a refund through the appraised wallet transport and removes the refunded key", async () => {
  const t = await setup(undefined, undefined, 0);
  const response = await t.route();
  await response.json();
  await response.finalize?.();
  await expect(t.client.getBalanceManager().refundApiKey({
    baseUrl: t.baseUrl, mintUrl, apiKey: canonicalKey, forceRefund: true,
  })).resolves.toMatchObject({ success: true, refundedAmount: 7000, requestId: "loopback-id" });
  expect(t.paid.at(-1)).toMatchObject({ path: "/v1/wallet/refund", auth: `Bearer ${canonicalKey}` });
  expect(t.paid.at(-1)?.socket).toBe(t.appraised.at(-1)?.socket);
  expect(t.receiveToken).toHaveBeenCalledExactlyOnceWith("cashu-local-refund");
  expect(t.storage.getApiKey(t.baseUrl)).toBeFalsy();
  expect(t.ambient).not.toHaveBeenCalled();
});

it.each([
  { stage: "wallet/info", failProof: 1, paidPaths: [] },
  { stage: "inference", failProof: 2, paidPaths: ["/v1/wallet/info"] },
])("writes no HTTP bytes on the paid socket when $stage appraisal fails", async ({ failProof, paidPaths }) => {
  const t = await setup(failProof, undefined, 0);
  await expect(t.route()).rejects.toMatchObject({ code: "ENCLAVA_CHANNEL_UNVERIFIED" });
  expect(t.paid.map(({ path }) => path)).toEqual(paidPaths);
  if (paidPaths.length) expect(t.paid[0].auth).toBe(`Bearer ${bootstrapToken}`);
  expect(t.proofs).toHaveLength(failProof);
  expect(t.httpBytes.get(t.appraised.at(-1)!.socket)).toBeUndefined();
  expect(t.storage.getApiKey(t.baseUrl)?.key).toBe(bootstrapToken);
  expect(t.sendToken).toHaveBeenCalledOnce();
  expect(t.receiveToken).not.toHaveBeenCalled();
  expect(await t.usage.list()).toEqual([]);
  expect(t.ambient).not.toHaveBeenCalled();
});


it("stores a tracked URL-less withdrawal through ordinary refresh without advertising it", async () => {
  const t = await setup();
  const unrelated = finalizeEvent({ kind: 38421, created_at: t.withdrawal.created_at,
    tags: [["d", "untracked"]], content: "" }, keyFor(1));
  relay.events.push(t.withdrawal, unrelated);
  await t.modelManager.refreshNostrEvents();
  expect(t.eventStore.getTimeline({ ids: [t.withdrawal.id, unrelated.id] }).map(event => event.id))
    .toEqual([t.withdrawal.id]);
  expect((await t.modelManager.getProviderReviewIndex()).providerNodes.has(t.baseUrl)).toBe(false);
  expect(() => t.modelManager.readEnclavaIdentity(t.coordinate, t.origin)).toThrow();
});

it("vetoes the paid write when discovery receives a signed withdrawal during an otherwise passing appraisal", async () => {
  const t = await setup(undefined, 2, 0);
  await expect(t.route()).rejects.toMatchObject({ code: expect.stringMatching(/^ENCLAVA_IDENTITY_/) });
  expect(t.eventStore.getTimeline({ ids: [t.withdrawal.id] })).toHaveLength(1);
  expect(relay.filters.some(filter => filter.kinds?.includes(38421))).toBe(true);
  expect(t.paid.map(entry => entry.path)).toEqual(["/v1/wallet/info"]);
  expect(t.proofs).toHaveLength(2);
  expect(t.httpBytes.get(t.appraised[1].socket)).toBeUndefined();
  expect(await t.usage.list()).toEqual([]);
  expect(t.ambient).not.toHaveBeenCalled();
});

it.each(["idle", "caller"] as const)("preserves a pinned SSE %s abort and only records provider stalls", async kind => {
  const t = await setup();
  t.setInferenceReply(res => {
    res.writeHead(200, { "content-type": "Text/Event-Stream ; charset=utf-8" });
    res.write("data: {}\n\n");
  });
  const markFailed = vi.spyOn(t.client.getProviderManager(), "markFailed");
  const controller = new AbortController();
  const response = await t.client.routeRequest({ baseUrl: t.baseUrl, mintUrl, modelId, path: inferencePath, method: "POST",
    body: { model: modelId, stream: true }, pinnedProvider: true,
    signal: controller.signal, deadlines: { idleMs: 150 } });
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: {}\n\n");
  const pending = reader.read();
  if (kind === "caller") {
    const reason = new DOMException("caller timeout", "TimeoutError");
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(markFailed).not.toHaveBeenCalled();
  } else {
    await expect(pending).rejects.toMatchObject({ name: "TimeoutError", phase: "idle" });
    expect(markFailed).toHaveBeenCalledWith(t.baseUrl, "Inference stream stalled", modelId, undefined);
  }
  await response.finalize?.();
});

it("rejects stalled pinned JSON instead of returning a 200 with a dead body", async () => {
  const t = await setup();
  let sent!: () => void;
  const headers = new Promise<void>(resolve => { sent = resolve; });
  t.setInferenceReply(res => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    res.writeHead(200, { "content-type": "application/json" }).write("{");
    sent();
  });
  try {
    const route = expect(t.route()).rejects.toMatchObject({ name: "TimeoutError" });
    await headers;
    // Let HTTP deliver headers and reach its body read. The SDK did not
    // configure bodyMs; only the fallback read-inactivity timer is running.
    await vi.waitUntil(() => vi.getTimerCount() > 0);
    await vi.advanceTimersByTimeAsync(300_001);
    await route;
  } finally { vi.useRealTimers(); }
});
