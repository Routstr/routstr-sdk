import { afterEach, describe, expect, it, vi } from "vitest";
import { EventStore } from "applesauce-core";
import { finalizeEvent, getPublicKey, type Filter, type NostrEvent } from "applesauce-core/helpers";
import { concat, of, throwError } from "rxjs";
import { RoutstrClient } from "../../client/RoutstrClient";
import { isProviderPrewriteError } from "../../client/ProviderFetch";
import { noopLogger } from "../../core/types";
import { checkEnclavaPinIdentity, createEnclavaTransport, ModelManager, type EnclavaProviderPin } from "../../node";
import { resolveEnclavaRelease } from "../../client/EnclavaRelease";
import { createBundledEnclavaAppraiser } from "../../client/EnclavaAttest";
import { nodeTag, enclavaReleaseContent, testPlatform } from "../fixtures/enclavaAppraisal";
import { createDiscoveryAdapterFromStore, createMemoryDriver, createSdkStore, createStorageAdapterFromStore } from "../../storage";
import type { WalletAdapter } from "../../wallet/interfaces";

const relay = vi.hoisted(() => ({ queries: [] as Filter[], events: [] as NostrEvent[],
  histories: new Map<string, NostrEvent[]>(), failReleasePage: false }));
vi.mock("applesauce-relay", () => ({
  RelayPool: class {
    relay(url: string) { return { request: (filter: Filter) => this.request([url], filter) }; }
    request(urls: string[], filter: Filter) {
      relay.queries.push(filter);
      const history = (filter.kinds?.includes(8428) && relay.histories.get(urls[0])) || relay.events;
      const page = history.filter(event =>
        filter.kinds?.includes(event.kind) && (!filter.authors || filter.authors.includes(event.pubkey)) &&
        (!filter.ids || filter.ids.includes(event.id)) && (filter.until === undefined || event.created_at <= filter.until)
      ).sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id)).slice(0, filter.limit ?? history.length);
      if (filter.kinds?.includes(8428) && filter.until !== undefined && relay.failReleasePage) {
        return concat(of(...page.slice(0, 1)), throwError(() => new Error("relay disconnected mid-page")));
      }
      return of(...page);
    }
  },
}));

const key = (n: number) => Uint8Array.from({ length: 32 }, (_, i) => i === 31 ? n : 0);
const author = key(1), reviewer = key(2), releaseSigner = reviewer, other = key(4);
const now = Math.floor(Date.now() / 1000);
const coordinate = `38421:${getPublicKey(author)}:test-node`;
const origin = "https://enclave.invalid";
const imageRepository = "ghcr.io/routstr/core";
const digest = `sha256:${"e".repeat(64)}`;
const release = (imageDigest = digest, signer = releaseSigner, created_at = now, extras: Record<string, unknown> = {}) => finalizeEvent({
  kind: 8428, created_at, tags: [],
  content: enclavaReleaseContent(`${imageRepository}@${imageDigest}`, imageDigest, extras),
}, signer);
const announce = (created_at = now) => finalizeEvent({
  kind: 38421, created_at, tags: [["d", "test-node"], ["u", origin], nodeTag(origin), ["attestation", "enclava-tee", origin]],
  content: "",
}, author);
const review = (node: Uint8Array, label = "lgtm", created_at = now) => finalizeEvent({
  kind: 38425, created_at, tags: [["d", getPublicKey(node)], ["node", getPublicKey(node)], ["t", label]], content: "",
}, reviewer);
const signer = getPublicKey(releaseSigner);
const pin: EnclavaProviderPin = {
  origin,
  appraiser: async () => { throw new Error("Tests must not connect to the provider"); },
};

async function setup(inStore: NostrEvent[] = [], register = true, nostrRelays = ["wss://one.invalid"]) {
  const { store, hydrate } = createSdkStore({ driver: createMemoryDriver() });
  await hydrate;
  const discovery = createDiscoveryAdapterFromStore(store);
  if (register) discovery.setBaseUrlsList([`${origin}/`]);
  const storage = createStorageAdapterFromStore(store);
  const eventStore = new EventStore();
  for (const event of inStore) eventStore.add(event);
  // The relay knows the *listings* the store knows: they were fetched from it
  // in the first place. Without this the mock answers an exact re-read with
  // nothing, which the manager must treat as unconfirmed rather than current.
  // Reviews and releases are excluded so each test keeps control of when its
  // own release evidence appears.
  relay.events.push(...inStore.filter(event => event.kind === 38421));
  const config = { eventStore, nostrRelays, routstrPubkey: getPublicKey(reviewer), logger: noopLogger };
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

afterEach(() => { relay.queries.length = 0; relay.events.length = 0; relay.histories.clear(); relay.failReleasePage = false; });

describe("Enclava discovery/client identity", () => {
  it("checks only the stored signed listing, with no release needed", async () => {
    const good = announce();
    const cases = [
      [undefined, "ENCLAVA_IDENTITY_UNAVAILABLE"],
      [finalizeEvent({ kind: 38421, created_at: now, content: "",
        tags: [["d", "test-node"], ["u", origin], ["attestation", "enclava-tee", origin]] }, author), "ENCLAVA_POLICY_MISMATCH"],
      [good, undefined],
    ] as const;
    for (const [listing, code] of cases) {
      const { manager } = await setup(listing ? [listing, review(author)] : []);
      expect(checkEnclavaPinIdentity(manager, origin, signer)).toEqual(code
        ? { ok: false, origin, code, reason: expect.stringContaining(origin) }
        : { ok: true, origin, listingId: good.id });
    }
    expect(relay.queries).toEqual([]);
  });

  it("readiness does not verify a release: resolution happens at request time", async () => {
    // A stored release from the wrong signer, and an expired one from the right
    // signer, are not evidence for the attested digest. Neither can fail
    // readiness, which knows no digest.
    const wrongSigner = release(digest, other);
    const expired = release(digest, releaseSigner, now, { not_after: now });
    const { manager } = await setup([wrongSigner, expired, announce(), review(author)]);
    expect(checkEnclavaPinIdentity(manager, origin, signer)).toEqual({ ok: true, origin, listingId: announce().id });
    // Neither can be selected, and the failure says *which* failure it is:
    // nothing stored could authorize a proof, rather than "no release matches
    // the attested digest" (which would blame the image).
    const error = (() => {
      try {
        resolveEnclavaRelease({ releases: [wrongSigner, expired], releasePubkey: signer,
          imageDigest: digest, measurement: testPlatform.measurement });
      } catch (cause) { return cause; }
    })();
    expect(error).toMatchObject({ code: "ENCLAVA_RELEASE_UNAUTHORIZABLE" });
    expect((error as Error).message).toMatch(/cannot authorize a proof/);
    expect(relay.queries).toEqual([]);
  });

  it("reports an actionable policy mismatch when the admitted listing lacks its signed node tuple", async () => {
    const original = announce();
    const staleListing = finalizeEvent({ ...original, tags: original.tags.filter(tag => tag[0] !== "enclava-node-v1") }, author);
    const { manager } = await setup([staleListing, review(author)]);
    expect(checkEnclavaPinIdentity(manager, origin, signer)).toMatchObject({
      ok: false, code: "ENCLAVA_POLICY_MISMATCH", reason: expect.stringContaining("enclava-node-v1"),
    });
  });

  it("fails closed before funding when cold, then permits a warm identity without relays", async () => {
    const { client, manager, sendToken, transport } = await setup();
    await expect(client.routeRequest({ baseUrl: origin, path: "/v1/chat/completions", method: "POST",
      mintUrl: "https://mint.invalid", body: {}, pinnedProvider: true,
    })).rejects.toThrow(/identity is not ready/i);
    expect(sendToken).not.toHaveBeenCalled();
    expect(relay.queries).toEqual([]);
    const signedRelease = release();
    relay.events.push(announce(), review(author), signedRelease);
    expect((await client.primeEnclavaProviders()).get(origin)).toEqual({ status: "fulfilled", value: undefined });
    // One `#u` claim query, the review labels, the signer's releases, and one
    // exact refresh per already-tracked address (an untagged withdrawal can
    // only be found that way).
    expect(relay.queries.map(q => q.kinds?.[0]).slice(0, 3)).toEqual([38421, 38425, 8428]);
    expect(relay.queries.filter(q => q.kinds?.[0] === 8428)).toHaveLength(1);
    // Priming fetches the release signer's recent releases, not one referenced id.
    const releaseQuery = relay.queries.find(q => q.kinds?.[0] === 8428)!;
    expect(releaseQuery).toMatchObject({ authors: [signer], limit: 50 });
    expect(releaseQuery).not.toHaveProperty("ids");
    relay.queries.length = 0;
    relay.events.length = 0;
    const stored = manager.readEnclavaIdentity(origin, signer);
    expect(stored.releases.map(event => event.id)).toContain(signedRelease.id);
    expect(resolveEnclavaRelease({ releases: stored.releases, releasePubkey: signer,
      imageDigest: digest, measurement: testPlatform.measurement }).event.id).toBe(signedRelease.id);
    await transport.assertReady(`${origin}/some-prefix/`, "auto");
    expect(client.isEnclavaPinned(`${origin}/some-prefix/`)).toBe(true);
    expect(transport.fetch(origin, "auto")).toBe(transport.fetch(`${origin}/some-prefix/`, "auto"));
    expect(relay.queries).toEqual([]);
  });

  it("pages each relay independently, including more than a page signed in one second", async () => {
    const sign = (n: number, time: number) => release(`sha256:${n.toString(16).padStart(64, "0")}`, releaseSigner, time);
    const tied = Array.from({ length: 60 }, (_, i) => sign(i, now));
    const older = sign(60, now - 1);
    const differentRelay = Array.from({ length: 51 }, (_, i) => sign(61 + i, now - 100 - i));
    relay.histories.set("wss://one.invalid", [...tied, older]);
    relay.histories.set("wss://two.invalid", differentRelay);
    const { manager } = await setup([announce(), review(author)], true, [...relay.histories.keys()]);
    await manager.primeEnclavaIdentity(origin, signer);
    const stored = manager.readEnclavaIdentity(origin, signer);
    expect(new Set(stored.releases.map(e => e.id))).toEqual(new Set([...tied, older, ...differentRelay].map(e => e.id)));
  });

  it("does not skip an ambiguous same-second boundary when the page budget is saturated", async () => {
    const tied = Array.from({ length: 401 }, (_, i) =>
      release(`sha256:${i.toString(16).padStart(64, "0")}`, releaseSigner, now));
    const missing = release(digest, releaseSigner, now - 1);
    relay.events.push(...tied, missing);
    const { manager } = await setup([announce(), review(author)]);
    await manager.primeEnclavaIdentity(origin, signer);
    const pages = relay.queries.filter(q => q.kinds?.includes(8428));
    expect(pages.map(q => q.limit)).toEqual([50, 50, 100, 200, 400]);
    expect(pages.slice(1).every(q => q.until === now)).toBe(true);
    const { releases } = manager.readEnclavaIdentity(origin, signer);
    expect(releases).toHaveLength(400);
    expect(() => resolveEnclavaRelease({ releases, releasePubkey: signer,
      imageDigest: digest, measurement: testPlatform.measurement })).toThrow(/No signed kind-8428 release/);
  });

  it("retains signed evidence but retries an interrupted page instead of caching an incomplete scan", async () => {
    const history = Array.from({ length: 52 }, (_, i) => release(digest, releaseSigner, now - i));
    relay.events.push(...history);
    const { manager } = await setup([announce(), review(author)]);
    relay.failReleasePage = true;
    await manager.primeEnclavaIdentity(origin, signer);
    const stored = () => manager.readEnclavaIdentity(origin, signer).releases.map(e => e.id);
    expect(stored()).toHaveLength(50);
    expect(stored()).not.toContain(history.at(-1)!.id);
    relay.failReleasePage = false;
    await manager.primeEnclavaIdentity(origin, signer);
    expect(stored()).toContain(history.at(-1)!.id);
  });

  it("resolves a release added to the store later without touching relays", async () => {
    const { eventStore, manager } = await setup([announce(), review(author)]);
    const stored = () => manager.readEnclavaIdentity(origin, signer).releases;
    const resolveStored = () => resolveEnclavaRelease({ releases: stored(), releasePubkey: signer,
      imageDigest: digest, measurement: testPlatform.measurement });
    expect(resolveStored).toThrow(/cannot authorize a proof/);
    const later = release(digest, releaseSigner, now + 1);
    eventStore.add(later);
    expect(resolveStored().event.id).toBe(later.id);
    expect(relay.queries).toEqual([]);
  });

  it("admits an attested claim with no review label, but not a negative one", async () => {
    const { manager, transport, eventStore } = await setup([announce(), review(other)]);
    // The signed claim is the admission in `auto`: no review label and no
    // manual enable are needed. The review-gated view still refuses it.
    expect(() => manager.readEnclavaIdentity(origin, signer)).toThrow(/missing an enabled review/);
    await expect(transport.assertReady(origin, "auto")).resolves.toBeUndefined();
    eventStore.add(review(author, "avoid", now + 1));
    await expect(transport.assertReady(origin, "auto")).rejects.toMatchObject({ code: "ENCLAVA_IDENTITY_UNAVAILABLE" });
    expect(() => manager.readEnclavaIdentity(origin, signer, "attested")).toThrow(/negative review/);
    expect(relay.queries).toEqual([]);
  });

  it("does not substitute a stale valid tuple for a newer signed withdrawal", async () => {
    const { transport, eventStore, manager } = await setup([announce(), review(author)]);
    // Admitting the listing is what remembers its address; there is no
    // coordinate to be configured with any more.
    await transport.assertReady(origin, "auto");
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
    const listed = announce(timestamp);
    const withdrawn = finalizeEvent({ kind: 38421, created_at: timestamp, tags: [["d", "test-node"]], content: "" }, author);
    expect(withdrawn.id < listed.id).toBe(true);
    const { manager, eventStore, transport } = await setup([review(author)]);
    relay.events.push(...(order === "listing first" ? [listed, withdrawn] : [withdrawn, listed]));
    // Competing listings at one second are both retained by the fetch path, so
    // the tie is decided by ID rather than by arrival order.
    eventStore.keepOldVersions = true;
    for (const event of order === "listing first" ? [listed, withdrawn] : [withdrawn, listed]) {
      eventStore.add(event);
    }
    eventStore.keepOldVersions = false;

    // The withdrawal wins the address, so priming finds no admissible listing:
    // the newest version of the address does not claim this origin.
    await expect(manager.primeEnclavaIdentity(origin, signer, true))
      .rejects.toThrow(/withdrawn/i);
    await manager.pruneSupersededDiscoveryEvents();
    expect(eventStore.getTimeline({ kinds: [38421] }).map(event => event.id)).toEqual([withdrawn.id]);
    await expect(transport.assertReady(origin, "auto")).rejects.toMatchObject({ code: "ENCLAVA_IDENTITY_UNAVAILABLE" });
  });

  it("a release from a foreign signer is never selected, even for the attested digest", async () => {
    const untrusted = release(digest, other);
    const { transport, manager } = await setup([untrusted, announce(), review(author)]);
    // Readiness knows no digest and does not verify releases.
    await expect(transport.assertReady(origin, "auto")).resolves.toBeUndefined();
    const releases = manager.readEnclavaIdentity(origin, signer).releases;
    expect(() => resolveEnclavaRelease({ releases: [...releases, untrusted], releasePubkey: signer,
      imageDigest: digest, measurement: testPlatform.measurement })).toThrow(/cannot authorize a proof/);
    expect(relay.queries).toEqual([]);
  });

  it("primes independently per origin and does not register configured pins as discovered providers", async () => {
    const signedRelease = release();
    const { manager, discovery } = await setup([announce(), review(author)]);
    const second = { ...pin, origin: "https://second.invalid" };
    const transport = createEnclavaTransport({ modelManager: manager, discoveryAdapter: discovery, pins: [pin, second] });
    const primed = await transport.prime(false);
    expect(primed.get(origin)?.status).toBe("fulfilled");
    expect(primed.get(second.origin)?.status).toBe("rejected");
    expect(transport.fetch(origin, "auto")).not.toBe(transport.fetch(second.origin, "auto"));
    expect(discovery.getBaseUrlsList()).toEqual([`${origin}/`]);
  });

  it("requires normal provider registration for routing and rejects duplicate or browser pins", async () => {
    const signedRelease = release();
    const { client, discovery, manager, transport, wallet, storage } = await setup([announce(), review(author)], false);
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

  it("covers every discovered origin that publishes a claim, never a plain one", async () => {
    // No pins is not "nothing" and it is not "everything": the operator signs
    // its own claim and the team-signed release decides whether the live proof
    // is acceptable. A node that publishes no claim is not an enclave at all,
    // which is what keeps `auto` routing plain providers normally.
    const { manager, discovery } = await setup([announce(), review(author), release()], false);
    const unpinned = createEnclavaTransport({ pins: [], modelManager: manager, discoveryAdapter: discovery });
    discovery.setBaseUrlsList([`${origin}/`, "https://other.example/"]);
    expect(unpinned.pinnedOrigins()).toEqual([origin]);
    expect(unpinned.isPinned(origin)).toBe(true);
    expect(unpinned.isPinned("https://other.example")).toBe(false);
    // Coverage is not admission: this origin's own listing is still appraised.
    await unpinned.assertReady(origin, "required");
    // A plain origin is never appraised: `auto` routes it, so a node that
    // publishes no claim cannot become a TEE refusal.
    await expect(unpinned.assertReady("https://other.example", "auto")).resolves.toBeUndefined();
    // `required` still refuses it, and refuses it without appraising.
    await expect(unpinned.assertReady("https://other.example", "required"))
      .rejects.toThrow(/No TEE provider discovered/);
  });
});

describe("coverage, readiness and dispatch agree", () => {
  it("auto routes a plain provider ambiently instead of appraising it", async () => {
    // The failure this pins: `auto` selected a plain node, permitted readiness,
    // then dispatched it over the attested fetch, which failed for want of a
    // listing. A mode that is supposed to route plain nodes must route them.
    const { manager, discovery } = await setup([announce(), review(author)], false);
    const unpinned = createEnclavaTransport({ pins: [], modelManager: manager, discoveryAdapter: discovery });
    discovery.setBaseUrlsList([`${origin}/`, "https://plain.invalid/"]);
    expect(unpinned.requiresAttestation?.(origin, "auto")).toBe(true);
    expect(unpinned.requiresAttestation?.("https://plain.invalid", "auto")).toBe(false);
    await expect(unpinned.assertReady("https://plain.invalid", "auto")).resolves.toBeUndefined();
    // Ambient dispatch is the global fetch, wrapped by the origin guard.
    const ambient = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", ambient);
    const response = await unpinned.fetch("https://plain.invalid", "auto")("https://plain.invalid/v1/chat/completions", {});
    expect(response.status).toBe(200);
    expect(ambient).toHaveBeenCalledTimes(1);
  });

  it("required never dispatches a claimant ambiently, even outside a narrowing pin list", async () => {
    // Wallet calls dispatch through the transport without the routing guard,
    // so a claiming origin this transport does not cover must be refused by the
    // dispatch itself rather than quietly sent over plain HTTPS.
    const outside = "https://outside.invalid";
    const outsideClaim = finalizeEvent({ kind: 38421, created_at: now, content: "", tags: [
      ["d", "outside"], ["u", outside], nodeTag(outside), ["attestation", "enclava-tee", outside],
    ] }, author);
    const { manager, discovery } = await setup([announce(), review(author), outsideClaim], false);
    const pinned = createEnclavaTransport({ pins: [pin], modelManager: manager, discoveryAdapter: discovery });
    // The claim is what makes it an enclave, even though the pin list is the
    // coverage answer used for eligibility.
    manager.trackEnclavaOrigin(outside);
    // A pin narrows eligibility to the listed origins.
    expect(pinned.isPinned(outside)).toBe(false);
    expect(pinned.requiresAttestation?.(outside, "required")).toBe(false);
    const ambient = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", ambient);
    await expect(pinned.fetch(outside, "required")(`${outside}/v1/chat/completions`, {}))
      .rejects.toThrow(/No attested transport covers/);
    expect(ambient).not.toHaveBeenCalled();
  });

  it("sees a claim written straight into the event store, without going through this client", async () => {
    // Hosts and tests add events with `eventStore.add`, not through a prime.
    // Any memo keyed on this class's own writes would go stale here and the
    // answer decides whether a request is dispatched attested, so coverage must
    // be derived from the store as it is now.
    const { manager, eventStore, discovery } = await setup([], false);
    const unpinned = createEnclavaTransport({ pins: [], modelManager: manager, discoveryAdapter: discovery });
    discovery.setBaseUrlsList([`${origin}/`]);
    expect(unpinned.isPinned(origin)).toBe(false);
    expect(unpinned.requiresAttestation?.(origin, "required")).toBe(false);

    eventStore.add(announce());
    expect(unpinned.isPinned(origin)).toBe(true);
    expect(unpinned.requiresAttestation?.(origin, "required")).toBe(true);

    // And the reverse: a straight-in withdrawal must stop coverage again.
    eventStore.add(finalizeEvent({ kind: 38421, created_at: now + 5, tags: [["d", "test-node"]], content: "" }, author));
    await manager.pruneSupersededDiscoveryEvents();
    expect(unpinned.isPinned(origin)).toBe(false);
  });

  it("still routes a plain provider ambiently in required mode", async () => {
    // Mode governs which nodes serve inference, not whether a balance can be
    // recovered from a node that does not attest at all.
    const { manager, discovery } = await setup([announce(), review(author)], false);
    const unpinned = createEnclavaTransport({ pins: [], modelManager: manager, discoveryAdapter: discovery });
    discovery.setBaseUrlsList([`${origin}/`, "https://plain.invalid/"]);
    const ambient = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", ambient);
    const response = await unpinned.fetch("https://plain.invalid", "required")("https://plain.invalid/v1/wallet/info", {});
    expect(response.status).toBe(200);
    expect(ambient).toHaveBeenCalledTimes(1);
  });

  it("keeps registration working when the directory also lists an http provider", async () => {
    // `originFor` accepts http, but appraisal is TLS-bound. An unrelated onion
    // or loopback entry used to abort transport construction.
    const { manager, discovery } = await setup([announce(), review(author), release()], false);
    discovery.setBaseUrlsList([`${origin}/`, "http://localhost:8080/", "http://abc.onion/"]);
    const unpinned = createEnclavaTransport({ pins: [], modelManager: manager, discoveryAdapter: discovery });
    expect(unpinned.pinnedOrigins()).toEqual([origin]);
    await expect(unpinned.assertReady(origin, "required")).resolves.toBeUndefined();
  });

  it("primes release evidence on the first attempt when bootstrap loaded no release", async () => {
    // A listing can arrive through ordinary discovery with no kind-8428 at all.
    // Readiness used to pass on the listing alone, and the transport then
    // refused the proof for want of a stored release, with priming never run
    // because priming only swept entries that already existed.
    const { manager, discovery } = await setup([announce(), review(author)], false);
    const unpinned = createEnclavaTransport({ pins: [], modelManager: manager, discoveryAdapter: discovery });
    discovery.setBaseUrlsList([`${origin}/`]);
    const signedRelease = release();
    relay.events.push(signedRelease);
    await expect(unpinned.assertReady(origin, "required")).resolves.toBeUndefined();
    expect(relay.queries.map(query => query.kinds?.[0])).toContain(8428);
    expect(manager.readEnclavaIdentity(origin, signer, "attested").releases.map(event => event.id))
      .toContain(signedRelease.id);
  });

  it("does not let a legacy v1-only release store suppress the prime that fetches v2", async () => {
    // The live failure: a store holding only a v1 kind-8428 satisfied "the
    // signer has a release", so readiness skipped its one prime, the v2 release
    // was never fetched, and the first paid request failed with "no signed
    // release matches the attested digest" — blaming the image for a stale
    // store. Readiness must gate on a release that could actually authorize.
    const legacy = finalizeEvent({ kind: 8428, created_at: now, tags: [],
      content: enclavaReleaseContent(`${imageRepository}@${digest}`, digest,
        { schema: "routstr.enclava-image-release.v1", platform: undefined }),
    }, releaseSigner);
    const { manager, discovery, eventStore } = await setup([legacy, announce(), review(author)], false);
    const unpinned = createEnclavaTransport({ pins: [], modelManager: manager, discoveryAdapter: discovery });
    discovery.setBaseUrlsList([`${origin}/`]);
    expect(manager.hasAuthorizableEnclavaRelease(signer)).toBe(false);
    const current = release();
    relay.events.push(current);
    await expect(unpinned.assertReady(origin, "required")).resolves.toBeUndefined();
    expect(relay.queries.map(query => query.kinds?.[0])).toContain(8428);
    expect(manager.hasAuthorizableEnclavaRelease(signer)).toBe(true);
    // And the record that was fetched is the one that authorizes this proof.
    expect(eventStore.getTimeline({ ids: [current.id] })).toHaveLength(1);
    expect(() => resolveEnclavaRelease({
      releases: manager.readEnclavaIdentity(origin, signer, "attested").releases, releasePubkey: signer,
      imageDigest: digest, measurement: testPlatform.measurement,
    })).not.toThrow();
  });

  it("primes a cold origin once, then answers the next request from the store", async () => {
    // One prime per origin per transport is the contract: a warm store must not
    // re-query relays on every request, and a cold one must query exactly once.
    const { manager, discovery } = await setup([announce(), review(author)], false);
    const unpinned = createEnclavaTransport({ pins: [], modelManager: manager, discoveryAdapter: discovery });
    discovery.setBaseUrlsList([`${origin}/`]);
    relay.events.push(release());
    await expect(unpinned.assertReady(origin, "required")).resolves.toBeUndefined();
    const coldQueries = relay.queries.length;
    expect(coldQueries).toBeGreaterThan(0);
    const releaseQueries = () => relay.queries.filter(query => query.kinds?.includes(8428)).length;
    const afterCold = releaseQueries();
    expect(afterCold).toBeGreaterThan(0);
    await expect(unpinned.assertReady(origin, "required")).resolves.toBeUndefined();
    expect(relay.queries.filter(query => query.kinds?.includes(8428))).toHaveLength(afterCold);
    expect(relay.queries).toHaveLength(coldQueries);
  });

  it("names an unusable release store instead of the attested digest", async () => {
    // Nothing the signer published can authorize a proof. Saying "no release
    // matches this digest" would send an operator chasing an image build.
    const legacy = finalizeEvent({ kind: 8428, created_at: now, tags: [],
      content: enclavaReleaseContent(`${imageRepository}@${digest}`, digest,
        { schema: "routstr.enclava-image-release.v1", platform: undefined }),
    }, releaseSigner);
    const { manager, discovery } = await setup([legacy, announce(), review(author)], false);
    const unpinned = createEnclavaTransport({ pins: [], modelManager: manager, discoveryAdapter: discovery });
    discovery.setBaseUrlsList([`${origin}/`]);
    await expect(unpinned.assertReady(origin, "required")).rejects.toMatchObject({
      code: "ENCLAVA_RELEASE_UNAUTHORIZABLE", message: expect.stringMatching(/cannot authorize a proof/),
    });
  });
});
