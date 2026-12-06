import { afterEach, describe, expect, it, vi } from "vitest";
import { EventStore } from "applesauce-core";
import { finalizeEvent, getPublicKey, type Filter, type NostrEvent } from "applesauce-core/helpers";
import { of } from "rxjs";
import { RoutstrClient } from "../../client/RoutstrClient";
import { isProviderPrewriteError } from "../../client/ProviderFetch";
import { noopLogger } from "../../core/types";
import { checkEnclavaPinIdentity, createEnclavaTransport, ModelManager, type EnclavaProviderPin } from "../../node";
import { createBundledEnclavaAppraiser } from "../../client/EnclavaAttest";
import { nodeTag, enclavaReleaseContent } from "../fixtures/enclavaAppraisal";
import { createDiscoveryAdapterFromStore, createMemoryDriver, createSdkStore, createStorageAdapterFromStore } from "../../storage";
import type { WalletAdapter } from "../../wallet/interfaces";

const relay = vi.hoisted(() => ({ queries: [] as Filter[], events: [] as NostrEvent[] }));
vi.mock("applesauce-relay", () => ({
  RelayPool: class {
    request(_urls: string[], filter: Filter) {
      relay.queries.push(filter);
      return of(...relay.events.filter(event =>
        filter.kinds?.includes(event.kind) && (!filter.authors || filter.authors.includes(event.pubkey)) &&
        (!filter.ids || filter.ids.includes(event.id))
      ));
    }
  },
}));

const key = (n: number) => Uint8Array.from({ length: 32 }, (_, i) => i === 31 ? n : 0);
const author = key(1), reviewer = key(2), releaseSigner = key(3), other = key(4);
const now = Math.floor(Date.now() / 1000);
const coordinate = `38421:${getPublicKey(author)}:test-node`;
const origin = "https://enclave.invalid";
const imageRepository = "ghcr.io/routstr/core";
const digest = `sha256:${"e".repeat(64)}`;
const release = (imageDigest = digest, signer = releaseSigner, created_at = now, extras: Record<string, unknown> = {}) => finalizeEvent({
  kind: 8428, created_at, tags: [],
  content: enclavaReleaseContent(`${imageRepository}@${imageDigest}`, imageDigest, extras),
}, signer);
const announce = (reference: NostrEvent, created_at = now) => finalizeEvent({
  kind: 38421, created_at, tags: [["d", "test-node"], ["u", origin], nodeTag(origin), ["attestation", "enclava-tee", origin, reference.id]],
  content: "",
}, author);
const review = (node: Uint8Array, label = "lgtm", created_at = now) => finalizeEvent({
  kind: 38425, created_at, tags: [["d", getPublicKey(node)], ["node", getPublicKey(node)], ["t", label]], content: "",
}, reviewer);
const pin: EnclavaProviderPin = {
  origin, coordinate, releasePubkey: getPublicKey(releaseSigner), imageRepository,
  appraiser: async () => { throw new Error("Tests must not connect to the provider"); },
};

async function setup(inStore: NostrEvent[] = [], register = true) {
  const { store, hydrate } = createSdkStore({ driver: createMemoryDriver() });
  await hydrate;
  const discovery = createDiscoveryAdapterFromStore(store);
  if (register) discovery.setBaseUrlsList([`${origin}/`]);
  const storage = createStorageAdapterFromStore(store);
  const eventStore = new EventStore();
  for (const event of inStore) eventStore.add(event);
  const config = { eventStore, routstrPubkey: getPublicKey(reviewer), logger: noopLogger };
  const manager = new ModelManager(discovery, config);
  const sendToken = vi.fn(async () => { throw new Error("No wallet send expected"); });
  const wallet: WalletAdapter = {
    getBalances: async () => ({ "https://mint.invalid": 100 }),
    getMintUnits: () => ({ "https://mint.invalid": "sat" }), getActiveMintUrl: () => "https://mint.invalid",
    sendToken, receiveToken: async () => ({ success: false, amount: 0, unit: "sat" }),
  };
  const transport = createEnclavaTransport({ pins: [pin], modelManager: manager, discoveryAdapter: discovery });
  const client = new RoutstrClient(wallet, storage, discovery, "min", "apikeys", { logger: noopLogger, enclava: { transport } });
  return { discovery, eventStore, manager, client, transport, wallet, storage, sendToken };
}

afterEach(() => { relay.queries.length = 0; relay.events.length = 0; });

describe("Enclava discovery/client identity", () => {
  it("checks a pin using only stored signed evidence", async () => {
    const good = release();
    const wrongSigner = release(digest, other);
    const wrongPolicy = release(digest, releaseSigner, now, { not_after: now });
    const cases = [
      [undefined, "ENCLAVA_IDENTITY_UNAVAILABLE"],
      [wrongSigner, "ENCLAVA_IDENTITY_MISMATCH"],
      [wrongPolicy, "ENCLAVA_POLICY_MISMATCH"],
      [good, undefined],
    ] as const;
    for (const [signedRelease, code] of cases) {
      const { manager } = await setup(signedRelease ? [signedRelease, announce(signedRelease), review(author)] : []);
      expect(checkEnclavaPinIdentity(manager, pin)).toEqual(code
        ? { ok: false, origin, code, reason: expect.stringContaining(origin) }
        : { ok: true, origin, imageDigest: digest });
    }
    expect(relay.queries).toEqual([]);
  });

  it("accepts a complete signed v2 release/listing at bundled-verifier readiness without appraising", async () => {
    const signedRelease = release();
    const { manager } = await setup([signedRelease, announce(signedRelease), review(author)]);
    expect(checkEnclavaPinIdentity(manager, { ...pin, appraiser: createBundledEnclavaAppraiser() })).toMatchObject({
      ok: true, imageDigest: digest,
    });
    expect(relay.queries).toEqual([]);
  });

  it("reports an actionable policy mismatch when the admitted listing lacks its signed node tuple", async () => {
    const signedRelease = release();
    const original = announce(signedRelease);
    const staleListing = finalizeEvent({ ...original, tags: original.tags.filter(tag => tag[0] !== "enclava-node-v1") }, author);
    const { manager } = await setup([signedRelease, staleListing, review(author)]);
    expect(checkEnclavaPinIdentity(manager, pin)).toMatchObject({
      ok: false, code: "ENCLAVA_POLICY_MISMATCH", reason: expect.stringContaining("enclava-node-v1"),
    });
  });

  it("returns a policy reason instead of throwing for a legacy release", async () => {
    const malformed = finalizeEvent({ kind: 8428, created_at: now, tags: [], content: JSON.stringify({
      schema: "routstr.enclava-image-release.v1", scheme: "enclava-tee",
      image: `${imageRepository}@${digest}`, image_digest: digest, policy: "not a policy",
    }) }, releaseSigner);
    const { manager } = await setup([malformed, announce(malformed), review(author)]);
    expect(checkEnclavaPinIdentity(manager, pin)).toMatchObject({
      ok: false, origin, code: "ENCLAVA_POLICY_MISMATCH", reason: expect.stringMatching(/policy/i),
    });
    expect(relay.queries).toEqual([]);
  });

  it("fails closed before funding when cold, then permits a warm identity without relays", async () => {
    const { client, manager, sendToken, transport } = await setup();
    await expect(client.routeRequest({ baseUrl: origin, path: "/v1/chat/completions", method: "POST",
      mintUrl: "https://mint.invalid", body: {}, pinnedProvider: true,
    })).rejects.toThrow(/identity is not ready/i);
    expect(sendToken).not.toHaveBeenCalled();
    expect(relay.queries).toEqual([]);
    const signedRelease = release();
    relay.events.push(announce(signedRelease), review(author), signedRelease);
    expect((await client.primeEnclavaProviders()).get(origin)).toEqual({ status: "fulfilled", value: undefined });
    expect(relay.queries.map(q => q.kinds?.[0])).toEqual([38421, 38425, 8428]);
    expect(relay.queries.at(-1)?.ids).toEqual([signedRelease.id]);
    relay.queries.length = 0;
    relay.events.length = 0;
    expect(manager.readEnclavaIdentity(coordinate, origin).release.id).toBe(signedRelease.id);
    await transport.assertReady(`${origin}/some-prefix/`, "auto");
    expect(client.isEnclavaPinned(`${origin}/some-prefix/`)).toBe(true);
    expect(transport.fetch(origin, "auto")).toBe(transport.fetch(`${origin}/some-prefix/`, "auto"));
    expect(relay.queries).toEqual([]);
  });

  it("uses preloaded shared state and rejects a newly referenced release until it is loaded", async () => {
    const initial = release();
    const next = release(`sha256:${"a".repeat(64)}`);
    const { client, eventStore, transport } = await setup([initial, announce(initial), review(author)]);
    await expect(transport.assertReady(origin, "auto")).resolves.toBeUndefined();
    eventStore.add(announce(next, now + 1));
    await expect(transport.assertReady(origin, "auto")).rejects.toMatchObject({ code: "ENCLAVA_IDENTITY_UNAVAILABLE" });
    expect(relay.queries).toEqual([]);
    relay.events.push(announce(next, now + 1), next, review(author));
    // A replacement team-signed release needs no local re-pin.
    expect((await client.primeEnclavaProviders()).get(origin)).toMatchObject({ status: "fulfilled" });
    await expect(transport.assertReady(origin, "auto")).resolves.toBeUndefined();
  });

  it("lets an explicit manual enable stand in for a missing review, but not a negative one", async () => {
    const signedRelease = release();
    const { manager, transport, eventStore, discovery } = await setup([signedRelease, announce(signedRelease), review(other)]);
    expect(() => manager.readEnclavaIdentity(coordinate, origin)).toThrow(/missing an enabled review/);
    discovery.setManuallyEnabledProviders?.([`${origin}/`]);
    await expect(transport.assertReady(origin, "auto")).resolves.toBeUndefined();
    eventStore.add(review(author, "avoid", now + 1));
    expect(() => manager.readEnclavaIdentity(coordinate, origin)).toThrow(/negative review/);
    expect(relay.queries).toEqual([]);
  });

  it("does not substitute a stale valid tuple for a newer signed withdrawal", async () => {
    const signedRelease = release();
    const { transport, eventStore, manager } = await setup([signedRelease, announce(signedRelease), review(author)]);
    const withdrawn = finalizeEvent({ kind: 38421, created_at: now + 1, tags: [["d", "test-node"]], content: "" }, author);
    eventStore.add(withdrawn);
    await manager.pruneSupersededDiscoveryEvents();
    expect(eventStore.getTimeline({ ids: [withdrawn.id] })).toHaveLength(1);
    await expect(transport.assertReady(origin, "auto")).rejects.toMatchObject({ code: "ENCLAVA_IDENTITY_UNAVAILABLE" });
    expect(relay.queries).toEqual([]);
  });

  it.each(["listing first", "withdrawal first"])("honors a winning same-second withdrawal (%s)", async order => {
    // Fixed timestamps produce stable event IDs; this withdrawal is the NIP-01 tie winner.
    const timestamp = 1_700_000_000;
    const signedRelease = release(digest, releaseSigner, timestamp);
    const listed = announce(signedRelease, timestamp);
    const withdrawn = finalizeEvent({ kind: 38421, created_at: timestamp, tags: [["d", "test-node"]], content: "" }, author);
    expect(withdrawn.id < listed.id).toBe(true);
    const { manager, eventStore, transport } = await setup([signedRelease, review(author)]);
    relay.events.push(...(order === "listing first" ? [listed, withdrawn] : [withdrawn, listed]));

    await expect(manager.primeEnclavaIdentity(coordinate, origin, true)).rejects.toThrow(/announcement does not match/i);
    await manager.pruneSupersededDiscoveryEvents();
    expect(eventStore.getTimeline({ kinds: [38421] }).map(event => event.id)).toEqual([withdrawn.id]);
    await expect(transport.assertReady(origin, "auto")).rejects.toMatchObject({ code: "ENCLAVA_IDENTITY_UNAVAILABLE" });
  });

  it("rejects an exact-ID release from an unpinned signer even when it advertises the pinned digest", async () => {
    const untrusted = release(digest, other);
    const { transport } = await setup([untrusted, announce(untrusted), review(author)]);
    await expect(transport.assertReady(origin, "auto")).rejects.toMatchObject({ code: "ENCLAVA_IDENTITY_MISMATCH" });
    expect(relay.queries).toEqual([]);
  });

  it("primes independently per origin and does not register configured pins as discovered providers", async () => {
    const signedRelease = release();
    const { manager, discovery } = await setup([signedRelease, announce(signedRelease), review(author)]);
    const second = { ...pin, origin: "https://second.invalid", coordinate: `38421:${getPublicKey(other)}:other-node` };
    const transport = createEnclavaTransport({ modelManager: manager, discoveryAdapter: discovery, pins: [pin, second] });
    const primed = await transport.prime(false);
    expect(primed.get(origin)?.status).toBe("fulfilled");
    expect(primed.get(second.origin)?.status).toBe("rejected");
    expect(transport.fetch(origin, "auto")).not.toBe(transport.fetch(second.origin, "auto"));
    expect(discovery.getBaseUrlsList()).toEqual([`${origin}/`]);
  });

  it("requires normal provider registration for routing and rejects duplicate or browser pins", async () => {
    const signedRelease = release();
    const { client, discovery, manager, transport, wallet, storage } = await setup([signedRelease, announce(signedRelease), review(author)], false);
    const unregistered = await transport.assertReady(origin, "auto").catch(error => error);
    expect(isProviderPrewriteError(unregistered)).toBe(true);
    expect(client.isEnclavaPinned(origin)).toBe(true); // config never downgrades to ambient
    discovery.setBaseUrlsList([origin]);
    await expect(transport.assertReady(`${origin}/some-prefix/`, "auto")).resolves.toBeUndefined();
    discovery.setBaseUrlsList([`${origin}/some-prefix/`]);
    await expect(transport.assertReady(origin, "auto")).resolves.toBeUndefined();
    expect(() => createEnclavaTransport({ pins: [pin, pin], modelManager: manager, discoveryAdapter: discovery }))
      .toThrow(/Duplicate Enclava/);
    const otherClient = await setup();
    expect(() => createEnclavaTransport({ pins: [pin], modelManager: otherClient.manager, discoveryAdapter: discovery }))
      .toThrow(/requires the shared ModelManager/);
    // Required mode cannot run on a browser-safe client without an injected transport.
    expect(() => new RoutstrClient(wallet, storage, discovery, "min", "apikeys", { enclava: { mode: "required" }, logger: noopLogger }))
      .toThrow(TypeError);
  });
});
