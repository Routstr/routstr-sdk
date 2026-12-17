import { createHash, X509Certificate } from "node:crypto";
import { createServer } from "node:https";
import type { ServerResponse } from "node:http";
import type { TLSSocket } from "node:tls";
import { EventStore } from "applesauce-core";
import { finalizeEvent, getPublicKey, type Filter, type NostrEvent } from "applesauce-core/helpers";
import { of } from "rxjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENCLAVA_PROOF_BUNDLE_MEDIA_TYPE, ENCLAVA_PROOF_BUNDLE_PATH, type EnclavaAppraiseInput } from "../../client/EnclavaAttest";
import { noopLogger } from "../../core/types";
import { createEnclavaTransport, ModelManager, RoutstrClient } from "../../node";
import { routeRequests } from "../../routeRequests";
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

async function setup(failProof?: number, refreshOnProof?: number, ttlMs = 30_000, admission: {
  /** Extra review labels applied to this node, newest last. */
  reviews?: Array<"lgtm" | "avoid">;
  /** Omit the node's review entirely: no operator action, no label. */
  reviewless?: boolean;
  /** Advertise the URL without an enclave claim. */
  plain?: boolean;
  /** The operator disabled this URL by hand. */
  manuallyDisabled?: boolean;
  /** No pins: the transport covers whatever discovery admits. */
  unpinned?: boolean;
} = {}) {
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
  // One Routstr identity signs reviews and image releases alike.
  const providerKey = keyFor(1), reviewer = keyFor(3), releaseKey = reviewer;
  const pubkey = getPublicKey(providerKey);
  const coordinate = `38421:${pubkey}:loopback`;
  const created_at = Math.floor(Date.now() / 1000);
  const release = finalizeEvent({ kind: 8428, created_at, tags: [],
    content: enclavaReleaseContent(`${imageRepository}@${digest}`, digest),
  }, releaseKey);
  eventStore.add(release);
  const announcement = finalizeEvent({ kind: 38421, created_at, content: "", tags: [
    ["d", "loopback"], ["u", origin],
    ...(admission.plain ? [] : [nodeTag(origin), listingTag(origin)]),
  ] }, providerKey);
  eventStore.add(announcement);
  const reviews: NostrEvent[] = [];
  if (!admission.reviewless) {
    reviews.push(finalizeEvent({ kind: 38425, created_at, content: "", tags: [
      ["d", pubkey], ["node", pubkey], ["t", "lgtm"],
    ] }, reviewer));
  }
  (admission.reviews ?? []).forEach((label, index) => {
    reviews.push(finalizeEvent({ kind: 38425, created_at: created_at + index + 1, content: "",
      tags: [["d", pubkey], ["node", pubkey], ["t", label]] }, reviewer));
  });
  for (const event of reviews) eventStore.add(event);
  if (admission.unpinned) {
    // An unpinned transport primes its first request per origin and re-reads
    // each admitted address exactly. This relay is where the listing and the
    // labels come from, so it must answer with them: a mock that returns
    // nothing is indistinguishable from a withdrawal or an unreachable relay.
    relay.events.push(announcement, ...reviews);
  }
  if (admission.manuallyDisabled) discovery.setManuallyDisabledProviders?.([baseUrl]);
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
    // The transport opens the paid socket first (for the reuse lookup), then
    // reads the proof on its own connection.
    const paidSocket = connections.at(-2)!;
    const observedSpki = input.context.observed_channel_spki_sha256;
    expect(proof.socket).toBe(connections.at(-1));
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
    ...(admission.unpinned ? {} : { pins: [{ origin, appraiser, ca: cert, ttlMs }] }),
    ...(admission.unpinned ? { appraiser, ca: cert } : {}),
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
    client, wallet, storage, discovery, baseUrl, usage, paid, proofs, appraised, httpBytes, certBySocket, ambient, route, sendToken, receiveToken, eventStore, modelManager, withdrawal, coordinate, origin, releaseId: release.id, listingId: announcement.id };
}

it("exchanges a bootstrap token, routes inference, and tops up on appraised HTTPS sockets", async () => {
  const t = await setup();
  const response = await t.route();
  expect(await response.json()).toMatchObject({ id: "loopback-completion" });
  expect(await response.finalize?.()).toBe(0.25);
  expect(t.paid[0]).toMatchObject({ path: "/v1/wallet/info", auth: `Bearer ${bootstrapToken}` });
  const inference = t.paid.find(request => request.path === inferencePath)!;
  // Default TTL: one appraisal covers wallet/info, inference and top-up on the
  // same listing and peer key. A fresh proof is not fetched per request.
  expect(t.proofs).toHaveLength(1);
  expect(t.appraised).toHaveLength(1);
  expect(JSON.parse(inference.body)).toMatchObject({ messages: [{ content: prompt }] });
  const spki = new X509Certificate(t.certBySocket.get(inference.socket)!).publicKey.export({ type: "spki", format: "der" });
  const expectedAudit = { bundle_sha256: sha256(t.proofs[0].bundle), policy_sha256: sha256(enclavaTestPolicy(digest, t.origin)),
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
  // One proof selects the release; the remaining wallet calls reuse the PASS.
  expect(t.proofs).toHaveLength(1);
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
  expect(() => t.modelManager.readEnclavaIdentity(t.origin, t.releaseSigner)).toThrow();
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

/**
 * S1 acceptance: `required` means "prove it", not "someone reviewed it".
 *
 * A node that publishes a signed enclave listing is a candidate. The live
 * appraisal decides whether a paid byte may be written, so an unreviewed node
 * that proves itself must route without any operator action — no manual
 * enable, no pin, no review label. Everything that *is* a refusal stays one:
 * a negative review, a manual disable, a failed proof.
 */
describe("required mode admits an attested node with no review", () => {
  it("routes a node that was never reviewed, with no pin and no manual enable", async () => {
    const t = await setup(undefined, undefined, undefined, { reviewless: true, unpinned: true });
    // No review evidence at all: this is the case `required` must handle.
    expect(await t.eventStore.getTimeline({ kinds: [38425] })).toEqual([]);
    expect(t.client.isEnclavaPinned(t.baseUrl)).toBe(true);

    const response = await t.route();
    expect(await response.json()).toMatchObject({ id: "loopback-completion" });
    await response.finalize?.();
    expect(t.proofs).toHaveLength(1);
    expect(t.appraised).toHaveLength(1);
    expect(t.ambient).not.toHaveBeenCalled();
  });

  it("survives the real review sync: an unreviewed node stays routable in required", async () => {
    const t = await setup(undefined, undefined, undefined, { reviewless: true, unpinned: true });
    // The daemon's own bootstrap path. Fail-closed review sync runs for real
    // and marks this node as unreviewed; `required` must still select it.
    await t.modelManager.syncReviewedProvidersFromNostr([t.baseUrl]);
    expect(t.discovery.getDisabledProviders()).toContain(t.baseUrl);
    expect(t.client.isEnclavaPinned(t.baseUrl)).toBe(true);

    const response = await t.route();
    expect(await response.json()).toMatchObject({ id: "loopback-completion" });
    await response.finalize?.();
    expect(t.appraised).toHaveLength(1);
    expect(t.ambient).not.toHaveBeenCalled();

  });

  it("still refuses an unreviewed node whose proof fails", async () => {
    const t = await setup(1, undefined, 0, { reviewless: true, unpinned: true });
    await expect(t.route()).rejects.toMatchObject({ code: "ENCLAVA_CHANNEL_UNVERIFIED" });
    expect(t.httpBytes.get(t.appraised.at(-1)!.socket)).toBeUndefined();
    expect(t.ambient).not.toHaveBeenCalled();
  });

  it("still refuses a node the operator disabled by hand", async () => {
    const t = await setup(undefined, undefined, undefined, { reviewless: true, unpinned: true, manuallyDisabled: true });
    // The refusal keeps its typed prewrite code; the operator's own instruction
    // is the cause, so nothing is appraised and no socket is opened.
    const error = await t.route().catch(cause => cause);
    expect(error).toMatchObject({ code: "ENCLAVA_IDENTITY_UNAVAILABLE" });
    expect(String(error.cause?.message ?? error.cause)).toMatch(/disabled or unavailable/);
    expect(t.proofs).toEqual([]);
    expect(t.ambient).not.toHaveBeenCalled();
  });

  it("auto attests a claiming origin with no review label and never downgrades it to ambient", async () => {
    const t = await setup(undefined, undefined, undefined, { reviewless: true, unpinned: true });
    t.client.setEnclavaMode("auto");
    // `auto` and `required` share one admission rule for enclave origins: the
    // signed listing and live appraisal decide, and a review label is not a
    // precondition. A plain provider is not an enclave at all, so `auto` routes
    // it normally rather than appraising it.
    expect(t.client.isEnclavaPinned(t.baseUrl)).toBe(true);
    expect(t.client.isEnclavaPinned("https://plain.example/")).toBe(false);
    const response = await t.route();
    expect(await response.json()).toMatchObject({ id: "loopback-completion" });
    await response.finalize?.();
    expect(t.proofs).toHaveLength(1);
    expect(t.appraised).toHaveLength(1);
    expect(t.ambient).not.toHaveBeenCalled();
  });

  it("auto still refuses a negatively reviewed claiming node, inference and wallet alike", async () => {
    const t = await setup(undefined, undefined, undefined, { unpinned: true, reviews: ["avoid"] });
    t.client.setEnclavaMode("auto");
    const error = await t.route().catch(cause => cause);
    expect(error).toMatchObject({ code: "ENCLAVA_IDENTITY_UNAVAILABLE" });
    expect(String(error.cause?.message ?? error.message)).toMatch(/negative review/);
    // The wallet path reaches the transport without the readiness probe, so
    // the wrapped error names the discovery refusal in its own message.
    await expect(t.client.getBalanceManager().refundApiKey({
      baseUrl: t.baseUrl, mintUrl, apiKey: canonicalKey, forceRefund: true,
    })).rejects.toMatchObject({
      code: "ENCLAVA_IDENTITY_UNAVAILABLE",
      message: expect.stringMatching(/negative review/),
    });
    expect(t.proofs).toEqual([]);
    expect(t.ambient).not.toHaveBeenCalled();
  });

  it("auto still refuses a node the operator disabled by hand, inference and wallet alike", async () => {
    const t = await setup(undefined, undefined, undefined,
      { reviewless: true, unpinned: true, manuallyDisabled: true });
    t.client.setEnclavaMode("auto");
    const error = await t.route().catch(cause => cause);
    expect(error).toMatchObject({ code: "ENCLAVA_IDENTITY_UNAVAILABLE" });
    expect(String(error.cause?.message ?? error.cause)).toMatch(/disabled or unavailable/);
    await expect(t.client.getBalanceManager().refundApiKey({
      baseUrl: t.baseUrl, mintUrl, apiKey: canonicalKey, forceRefund: true,
    })).rejects.toMatchObject({ code: "ENCLAVA_IDENTITY_UNAVAILABLE" });
    expect(t.proofs).toEqual([]);
    expect(t.ambient).not.toHaveBeenCalled();
  });

  it("auto shares one wallet and inference admission: refunds an unreviewed claiming node after a top-up", async () => {
    const t = await setup(undefined, undefined, undefined, { reviewless: true, unpinned: true });
    t.client.setEnclavaMode("auto");
    // Wallet recovery is part of the same admission: a missing review label
    // must not strand the balance the request just spent from.
    await expect(t.client.getBalanceManager().refundApiKey({
      baseUrl: t.baseUrl, mintUrl, apiKey: canonicalKey, forceRefund: true,
    })).resolves.toMatchObject({ success: true, refundedAmount: 7000, requestId: "loopback-id" });
    expect(t.paid.at(-1)).toMatchObject({ path: "/v1/wallet/refund", auth: `Bearer ${canonicalKey}` });
    const response = await t.route();
    await response.json();
    await response.finalize?.();
    // One origin entry and one proof cover both the wallet call and inference.
    expect(t.proofs).toHaveLength(1);
    expect(t.appraised).toHaveLength(1);
    expect(t.ambient).not.toHaveBeenCalled();
  });

  it("still refuses a negatively reviewed node", async () => {
    const t = await setup(undefined, undefined, undefined, { unpinned: true });
    const node = getPublicKey(keyFor(1));
    t.eventStore.add(finalizeEvent({ kind: 38425, created_at: Math.floor(Date.now() / 1000) + 1,
      content: "", tags: [["d", node], ["node", node], ["t", "avoid"]] }, keyFor(3)));
    // The review verdict is enforced where admission is decided, whatever
    // discovery refuses the request for first.
    expect(() => t.modelManager.readEnclavaCandidates(t.origin, t.modelManager.getReleasePubkey(), "attested"))
      .toThrow(/negative review/);
    const error = await t.route().catch(cause => cause);
    expect(error).toMatchObject({ code: "ENCLAVA_IDENTITY_UNAVAILABLE" });
    expect(t.proofs).toEqual([]);
  });
});

/**
 * Astra review: the `required` re-admission must be *scoped*.
 *
 * The only thing `required` may overlook is the review sync's "no positive
 * label" verdict. It must never override a negative review on any node that
 * advertises the URL, an explicit manual disable, or the unrelated
 * `excludeProviderUrls` policy. These go through the public `routeRequests`
 * entrypoint (forced and unforced) after the real review sync, so the
 * plumbing that forwards `forcedProvider` and the ranking used for unforced
 * selection are both exercised.
 */
describe("required re-admission is scoped to a missing positive review", () => {
  const publicRoute = async (t: Awaited<ReturnType<typeof setup>>, forcedProvider?: string) =>
    routeRequests({
      client: t.client, modelManager: t.modelManager, modelId, forcedProvider,
      path: inferencePath, requestBody: { model: modelId, messages: [{ role: "user", content: prompt }] },
      walletAdapter: t.wallet, storageAdapter: t.storage, discoveryAdapter: t.discovery,
      logger: noopLogger, trackLifecycle: false,
    });

  it("unforced selection routes an unreviewed claiming node in required", async () => {
    const t = await setup(undefined, undefined, undefined, { reviewless: true, unpinned: true });
    await t.modelManager.syncReviewedProvidersFromNostr([t.baseUrl]);
    expect(t.discovery.getDisabledProviders()).toContain(t.baseUrl);
    const response = await publicRoute(t);
    await response.json();
    await response.finalize?.();
    expect(t.appraised).toHaveLength(1);
    expect(t.ambient).not.toHaveBeenCalled();
  });

  it("forcedProvider routes the same unreviewed node instead of refusing it", async () => {
    const t = await setup(undefined, undefined, undefined, { reviewless: true, unpinned: true });
    await t.modelManager.syncReviewedProvidersFromNostr([t.baseUrl]);
    const response = await publicRoute(t, t.baseUrl);
    await response.json();
    await response.finalize?.();
    expect(t.appraised).toHaveLength(1);
    expect(t.ambient).not.toHaveBeenCalled();
  });

  it("a negative review on this node still blocks even after the review sync", async () => {
    const t = await setup(undefined, undefined, undefined, { unpinned: true, reviews: ["avoid"] });
    await t.modelManager.syncReviewedProvidersFromNostr([t.baseUrl]);
    for (const forcedProvider of [undefined, t.baseUrl]) {
      const error = await publicRoute(t, forcedProvider).catch(cause => cause);
      expect(error).toBeInstanceOf(Error);
      // Not re-admissible, so it never becomes an appraisal candidate.
      expect(t.modelManager.enclavaReviewDisableIsOverridable(t.baseUrl)).toBe(false);
    }
    expect(t.proofs).toEqual([]);
    expect(t.ambient).not.toHaveBeenCalled();
  });

  it("an explicit manual disable always blocks", async () => {
    const t = await setup(undefined, undefined, undefined,
      { reviewless: true, unpinned: true, manuallyDisabled: true });
    await t.modelManager.syncReviewedProvidersFromNostr([t.baseUrl]);
    expect(t.modelManager.enclavaReviewDisableIsOverridable(t.baseUrl)).toBe(false);
    for (const forcedProvider of [undefined, t.baseUrl]) {
      const error = await publicRoute(t, forcedProvider).catch(cause => cause);
      expect(error).toBeInstanceOf(Error);
    }
    expect(t.proofs).toEqual([]);
    expect(t.ambient).not.toHaveBeenCalled();
  });

  it("an origin excluded by the discovery policy is never re-admitted", async () => {
    const t = await setup(undefined, undefined, undefined, { reviewless: true, unpinned: true });
    // `excludeProviderUrls` is discovery policy, not a review verdict: the
    // scoped re-admission asks the manager, and the manager refuses.
    const excluded = new ModelManager(t.discovery, {
      logger: noopLogger, excludeProviderUrls: [t.baseUrl],
      routstrPubkey: t.modelManager.getReleasePubkey(),
    });
    expect(excluded.enclavaReviewDisableIsOverridable(t.baseUrl)).toBe(false);
    // The reviewed manager, with no exclusion, still answers true — so the
    // refusal above is the exclusion and not the review state.
    expect(t.modelManager.enclavaReviewDisableIsOverridable(t.baseUrl)).toBe(true);
  });
});

/**
 * Re-admission must be scoped to enclave origins in active modes,
 * must lose to a negative review from any signer at the URL, and must
 * travel with the request rather than with the client.
 */
describe("enclave re-admission scope and propagation", () => {
  const publicRoute = async (t: Awaited<ReturnType<typeof setup>>, forcedProvider?: string) =>
    routeRequests({
      client: t.client, modelManager: t.modelManager, modelId, forcedProvider,
      path: inferencePath, requestBody: { model: modelId, messages: [{ role: "user", content: prompt }] },
      walletAdapter: t.wallet, storageAdapter: t.storage, discoveryAdapter: t.discovery,
      logger: noopLogger, trackLifecycle: false,
    });

  it("off mode never re-admits: a review-disabled provider stays unroutable", async () => {
    const t = await setup(undefined, undefined, undefined, { reviewless: true, unpinned: true });
    await t.modelManager.syncReviewedProvidersFromNostr([t.baseUrl]);
    t.client.setEnclavaMode("off");
    // `off` routes over plain HTTPS, so the review sync's disable is the only
    // gate left. The scoped re-admission is an `auto`/`required` concept.
    const error = await publicRoute(t, t.baseUrl).catch(cause => cause);
    expect(error).toBeInstanceOf(Error);
    expect(String(error.message)).toMatch(/disabled/i);
    expect(t.appraised).toEqual([]);
  });

  it.each([false, true])("auto refuses a review-disabled plain provider (forced=%s)", async forced => {
    const t = await setup(undefined, undefined, undefined, { reviewless: true, unpinned: true, plain: true });
    await t.modelManager.syncReviewedProvidersFromNostr([t.baseUrl]);
    t.client.setEnclavaMode("auto");
    expect(t.discovery.getDisabledProviders()).toContain(t.baseUrl);
    expect(t.client.isEnclavaPinned(t.baseUrl)).toBe(false);
    await expect(publicRoute(t, forced ? t.baseUrl : undefined)).rejects.toThrow(
      forced ? /is disabled/i : /no providers found/i,
    );
    expect(t.appraised).toEqual([]);
    expect(t.ambient).not.toHaveBeenCalled();
  });

  it("auto re-admits an unreviewed provider after the review sync", async () => {
    const t = await setup(undefined, undefined, undefined, { reviewless: true, unpinned: true });
    await t.modelManager.syncReviewedProvidersFromNostr([t.baseUrl]);
    expect(t.discovery.getDisabledProviders()).toContain(t.baseUrl);
    t.client.setEnclavaMode("auto");
    for (const forcedProvider of [undefined, t.baseUrl]) {
      const response = await publicRoute(t, forcedProvider);
      expect(await response.json()).toMatchObject({ id: "loopback-completion" });
      await response.finalize?.();
    }
    expect(t.appraised.length).toBeGreaterThan(0);
    expect(t.ambient).not.toHaveBeenCalled();
  });

  it("a negative review added after the sync, from a second signer, blocks the URL", async () => {
    // The ordering that matters: sync first, risk finding second. The review
    // index is built by the sync, so a `avoid` that arrives afterwards is
    // invisible to it — admission must read the current claims, not the index.
    // The first signer is deliberately left neutral, so nothing here depends on
    // the admitted listing's own label either.
    const t = await setup(undefined, undefined, undefined, { reviewless: true, unpinned: true });
    t.discovery.setManuallyEnabledProviders?.([t.baseUrl]);
    await t.modelManager.syncReviewedProvidersFromNostr([t.baseUrl]);
    // No review existed at sync time, and the URL is manually enabled, so it
    // is admissible at this point.
    expect(t.modelManager.enclavaReviewDisableIsOverridable(t.baseUrl)).toBe(true);

    const other = keyFor(4);
    const otherPubkey = getPublicKey(other);
    t.eventStore.add(finalizeEvent({ kind: 38421, created_at: Math.floor(Date.now() / 1000), content: "",
      tags: [["d", "second"], ["u", t.origin], nodeTag(t.origin), listingTag(t.origin)] }, other));
    t.eventStore.add(finalizeEvent({ kind: 38425, created_at: Math.floor(Date.now() / 1000) + 5, content: "",
      tags: [["d", otherPubkey], ["node", otherPubkey], ["t", "avoid"]] }, keyFor(3)));

    // The index has not been rebuilt: the finding is only in the store.
    expect(t.modelManager.enclavaReviewDisableIsOverridable(t.baseUrl)).toBe(false);
    const error = await publicRoute(t, t.baseUrl).catch(cause => cause);
    expect(error).toBeInstanceOf(Error);
    expect(t.appraised).toEqual([]);
    expect(t.ambient).not.toHaveBeenCalled();
  });

  it("stops blocking once the negatively reviewed claimant withdraws", async () => {
    // The counterpart to the case above: a risk finding attaches to a *current*
    // claimant. Once that author's listing is withdrawn, its old `avoid` must
    // stop blocking the URL — otherwise a single historical review would deny
    // the origin forever. The remaining claimant is neutral and manually
    // enabled, so the URL becomes admissible again.
    const t = await setup(undefined, undefined, undefined, { reviewless: true, unpinned: true });
    const doomed = keyFor(5);
    const doomedPubkey = getPublicKey(doomed);
    const created_at = Math.floor(Date.now() / 1000);
    // A second claimant, negatively reviewed.
    t.eventStore.add(finalizeEvent({ kind: 38421, created_at, content: "",
      tags: [["d", "doomed"], ["u", t.origin], nodeTag(t.origin), listingTag(t.origin)] }, doomed));
    t.eventStore.add(finalizeEvent({ kind: 38425, created_at: created_at + 1, content: "",
      tags: [["d", doomedPubkey], ["node", doomedPubkey], ["t", "avoid"]] }, keyFor(3)));
    t.discovery.setManuallyEnabledProviders?.([t.baseUrl]);
    await t.modelManager.syncReviewedProvidersFromNostr([t.baseUrl]);
    expect(t.modelManager.enclavaReviewDisableIsOverridable(t.baseUrl)).toBe(false);

    // That author retires the listing: same address, no tags.
    t.eventStore.add(finalizeEvent({ kind: 38421, created_at: created_at + 2, content: "",
      tags: [["d", "doomed"]] }, doomed));
    // The withdrawal makes it a non-claimant, so its historical `avoid` no
    // longer blocks the origin the other node still serves.
    expect(t.modelManager.enclavaReviewDisableIsOverridable(t.baseUrl)).toBe(true);
  });

  it("fails over from a prewrite-refusing node to an unreviewed one, both review-disabled", async () => {
    // The end-to-end case: two real enclaves, no reviews for either, one shared
    // client supplied to the public entrypoint. A is cheaper (so it is chosen
    // first) and refuses appraisal; B must serve the request. Reaching B is
    // only possible if the scoped re-admission travelled with the operation
    // into the pre-write failover ranking.
    const t = await setupTwoNodes();
    await t.modelManager.syncReviewedProvidersFromNostr([t.baseUrlA, t.baseUrlB]);
    expect(t.discovery.getDisabledProviders())
      .toEqual(expect.arrayContaining([t.baseUrlA, t.baseUrlB]));

    const response = await routeRequests({
      client: t.client, modelManager: t.modelManager, modelId,
      path: inferencePath, requestBody: { model: modelId, messages: [{ role: "user", content: prompt }] },
      walletAdapter: walletAdapter(), storageAdapter: t.storage as never,
      discoveryAdapter: t.discovery, logger: noopLogger, trackLifecycle: false,
    });
    expect(await response.json()).toMatchObject({ id: "loopback-completion" });
    await response.finalize?.();

    // A was appraised FIRST (it is the cheaper candidate) and refused: it
    // received no paid inference write. Order matters — if B had simply been
    // selected, this would not be a failover.
    expect(t.appraisedOrigins[0]).toBe(new URL(t.baseUrlA).origin);
    expect(t.appraisedOrigins).toContain(new URL(t.baseUrlB).origin);
    expect(t.paidA.filter(entry => entry.path === inferencePath)).toEqual([]);
    // B was appraised, passed, and served exactly one inference write.
    expect(t.paidB.filter(entry => entry.path === inferencePath)).toHaveLength(1);
    expect(t.paidB.find(entry => entry.path === inferencePath)?.auth).toBe(`Bearer ${canonicalKey}`);
    // Precredit only: no deposit, mint send or top-up happened anywhere. A
    // wallet call here would mean the fixture was funding the request.
    for (const node of [t.paidA, t.paidB]) {
      expect(node.map(entry => entry.path)).not.toContain("/v1/wallet/topup");
    }
  });

  it("re-admits on the third selection after a replacement-funding failure", async () => {
    // Three review-disabled nodes, all cheaper in turn. A refuses appraisal, so
    // hop one fails. B passes appraisal but cannot fund this request — it
    // advertises only a mint the wallet does not hold, which is a typed
    // provider-mint shortfall — so the request makes a third selection instead
    // of writing. That third selection must still re-admit a review-disabled
    // candidate; forwarding the scoped policy only on the first two would
    // strand this hop on an empty ranking and report "no eligible provider".
    const walletMint = mintUrl;
    const otherMint = "https://other-mint.invalid";
    const t = await setupTwoNodes(3, {
      // B advertises a mint the wallet cannot spend from.
      mints: [walletMint, otherMint],
    });
    await t.modelManager.syncReviewedProvidersFromNostr(
      [t.baseUrlA, t.baseUrlB, t.baseUrlC!]);
    expect(t.discovery.getDisabledProviders())
      .toEqual(expect.arrayContaining([t.baseUrlA, t.baseUrlB, t.baseUrlC!]));
    // Only B is mint-blocked: A and C advertise the wallet's mint.
    t.discovery.setCachedMints({
      [t.baseUrlA]: [walletMint], [t.baseUrlB]: [otherMint], [t.baseUrlC!]: [walletMint],
    });

    const outcome = await routeRequests({
      client: t.client, modelManager: t.modelManager, modelId,
      path: inferencePath, requestBody: { model: modelId, messages: [{ role: "user", content: prompt }] },
      walletAdapter: walletAdapter(), storageAdapter: t.storage as never,
      discoveryAdapter: t.discovery, logger: noopLogger, trackLifecycle: false,
    }).catch(cause => cause);

    // A was the first hop and refused: no paid write there.
    expect(t.appraisedOrigins[0]).toBe(new URL(t.baseUrlA).origin);
    // B was reached (so the second selection happened and its funding failed).
    // Reaching a third selection at all is the behaviour under test.
    expect(t.paidB.filter(entry => entry.path === inferencePath)).toEqual([]);
    if (outcome instanceof Error) {
      // A defect shows up as the ranking being empty once the policy is lost.
      expect(String(outcome.message)).not.toMatch(/No providers found|no-eligible-provider/);
    } else {
      await outcome.finalize?.();
      expect(t.paidC!.filter(entry => entry.path === inferencePath)).toHaveLength(1);
    }
  });

});

/**
 * Two independent enclaves on one client, for failover.
 *
 * Both publish a listing and a stored release, neither carries a review, and
 * A's appraisal always FAILs. Under `required` both are admissible candidates,
 * so a typed pre-write failure on A must hand the request to B. Reaching B is
 * what proves the scoped re-admission reached the *failover* ranking, not just
 * the initial selection.
 */
async function setupTwoNodes(count = 2, options: {
  /** Nodes whose stored key is removed, so a deposit would be needed. */
  unfunded?: number[];
  /** Mints each node advertises; defaults to the wallet's own mint. */
  mints?: string[];
} = {}) {
  // Two loopback enclaves publishing the same release, neither reviewed. The
  // servers exist so both origins are real, appraisable candidates; these
  // tests only need the ranking and the operation snapshot, not a paid round
  // trip.
  type Node = {
    origin: string; baseUrl: string; server: import("node:https").Server; connections: TLSSocket[];
    /** Every request that reached this node after its appraisal passed. */
    paid: { path: string; auth?: string }[];
  };
  const appraisedOrigins: string[] = [];
  const nodes: Node[] = [];
  for (let index = 0; index < count; index++) {
    let origin = "";
    const paid: Node["paid"] = [];
    const server = createServer({ key, cert }, (req, res) => {
      const url = new URL(req.url!, origin);
      if (url.pathname === ENCLAVA_PROOF_BUNDLE_PATH) {
        const nonce = url.searchParams.get("nonce")!;
        res.writeHead(200, { "content-type": ENCLAVA_PROOF_BUNDLE_MEDIA_TYPE });
        res.end(enclavaProofBundle(digest, origin, Uint8Array.from(Buffer.from(nonce, "base64url"))));
        return;
      }
      req.on("data", () => {});
      req.on("end", () => {
        paid.push({ path: url.pathname, auth: req.headers.authorization });
        const payload = url.pathname === "/v1/wallet/info" ? { balance: 100_000, api_key: canonicalKey }
          : url.pathname === "/v1/wallet/topup" ? {}
          : { id: "loopback-completion", usage: { prompt_tokens: 1, completion_tokens: 1, cost_sats: 0 } };
        res.writeHead(200, { "content-type": "application/json", "x-routstr-request-id": "loopback-id" });
        res.end(JSON.stringify(payload));
      });
    });
    const connections: TLSSocket[] = [];
    server.on("secureConnection", socket => connections.push(socket));
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No loopback address");
    origin = `https://127.0.0.1:${address.port}`;
    nodes.push({ origin, baseUrl: `${origin}/`, server, connections, paid });
    cleanups.push(async () => {
      for (const socket of connections) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });
  }
  const [a, b, c] = nodes as [Node, Node, Node];

  const { store, hydrate } = createSdkStore({ driver: createMemoryDriver() });
  await hydrate;
  const storage = createStorageAdapterFromStore(store);
  const discovery = createDiscoveryAdapterFromStore(store);
  const mints = options.mints;
  if (mints) discovery.setCachedMints(Object.fromEntries(nodes.map(node => [node.baseUrl, mints])));
  discovery.setBaseUrlsList(nodes.map(node => node.baseUrl));
  discovery.setCachedModels(Object.fromEntries(nodes.map((node, index) => [node.baseUrl, [{
    id: modelId, name: modelId,
    // Distinct token rates, because the per-request fee is not part of the
    // ranking key: a difference there would only tie and let the random
    // ports decide the order.
    // Ascending token rates so the ranking order is A, B, C: the request must
    // be attempted in that order for a third hop to be observable.
    sats_pricing: { prompt: index + 1, completion: index + 1, request: 1, image: 0,
      web_search: 0, internal_reasoning: 0, max_cost: 5, max_prompt_cost: 0, max_completion_cost: 0 },
  }]])));

  const eventStore = new EventStore();
  const reviewer = keyFor(3);
  const created_at = Math.floor(Date.now() / 1000);
  eventStore.add(finalizeEvent({ kind: 8428, created_at, tags: [],
    content: enclavaReleaseContent(`${imageRepository}@${digest}`, digest) }, reviewer));
  const listings = nodes.map((node, index) => finalizeEvent({ kind: 38421, created_at, content: "", tags: [
    ["d", `node-${index}`], ["u", node.origin], nodeTag(node.origin), listingTag(node.origin),
  ] }, keyFor(1 + index)));
  for (const listing of listings) eventStore.add(listing);
  // The relay serves what the store holds, so a cold prime's exact address
  // re-read confirms each listing instead of looking like a withdrawal.
  relay.events.push(...listings);
  // No 38425 review for either node: this is the case `required` must serve.
  const modelManager = new ModelManager(discovery, {
    eventStore, routstrPubkey: getPublicKey(reviewer), logger: noopLogger,
  });

  // Precredit both providers with a valid canonical key, so neither funding a
  // new key nor a wallet round trip can be mistaken for the failover under
  // test. Nothing here spends.
  nodes.forEach((node, index) => {
    if (options.unfunded?.includes(index)) return;
    storage.setApiKey(node.baseUrl, canonicalKey);
    storage.updateApiKeyBalance(node.baseUrl, 100_000);
  });
  const transport = createEnclavaTransport({
    appraiser: async input => {
      const target = input.context.expected_target_origin;
      appraisedOrigins.push(target);
      const outcome = await passEnclavaTestAppraisal(input);
      // A refuses: a typed, cacheable rejection, so nothing is written there.
      return target === a.origin ? { ...outcome, verdict: "FAIL" as const } : outcome;
    },
    ca: cert, modelManager, discoveryAdapter: discovery,
  });
  const client = new RoutstrClient(walletAdapter(), storage, discovery, "min", "apikeys", {
    logger: noopLogger, sdkStore: store, usageTrackingDriver: createMemoryUsageTrackingDriver(),
    enclava: { mode: "required", transport },
  });
  return { client, storage, discovery, modelManager, appraisedOrigins,
    baseUrlA: a.baseUrl, baseUrlB: b.baseUrl, baseUrlC: c?.baseUrl,
    paidA: a.paid, paidB: b.paid, paidC: c?.paid };
}

/**
 * A wallet holding the fixture mint. Providers are precredited, so a request
 * never needs a deposit: any send here would be a test bug.
 */
function walletAdapter(): WalletAdapter {
  return {
    sendToken: (async () => {
      throw new Error("No wallet send expected: both providers are precredited");
    }) as unknown as WalletAdapter["sendToken"],
    receiveToken: (async () => ({ success: true, amount: 1, unit: "sat" })) as unknown as WalletAdapter["receiveToken"],
    getBalances: async () => ({ [mintUrl]: 100 }),
    getMintUnits: () => ({ [mintUrl]: "sat" }),
    getActiveMintUrl: () => mintUrl,
  } as WalletAdapter;
}
