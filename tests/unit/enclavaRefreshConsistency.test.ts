import { afterEach, describe, expect, it, vi } from "vitest";
import { EventStore } from "applesauce-core";
import { finalizeEvent, getPublicKey, type Filter, type NostrEvent } from "applesauce-core/helpers";
import { Observable } from "rxjs";
import { noopLogger } from "../../core/types";
import { ModelManager } from "../../discovery/ModelManager";
import { createEnclavaTransport } from "../../client/EnclavaTrustNode";
import { createDiscoveryAdapterFromStore, createMemoryDriver, createSdkStore } from "../../storage";
import { enclavaReleaseContent, nodeTag } from "../fixtures/enclavaAppraisal";

/**
 * Refresh consistency for tracked Enclava listings: what a prime must ask the
 * relays, what survives a restart, and which version of a signed address wins.
 *
 * The invariant is that evidence is never *assumed* current. A withdrawal has
 * to be fetchable after a restart, a malformed newer version has to take effect
 * instead of being silently skipped, and an address that was not consulted must
 * not be reported as refreshed.
 */

const relay = vi.hoisted(() => ({
  queries: [] as Filter[],
  events: [] as NostrEvent[],
  peakConcurrent: 0,
  peakAddressConcurrent: 0,
  inFlight: 0,
  addressesInFlight: 0,
  delayMs: 0,
  /**
   * Address identifiers whose exact query fails instead of completing. This is
   * the same code path as a relay timeout (the query did not finish, so an empty
   * answer proves nothing) but resolves deterministically instead of burning
   * the real five-second budget.
   */
  failIdentifiers: new Set<string>(),
  /**
   * Address identifiers whose query throws synchronously. That rejects the
   * `getNostrEvents` promise itself, exercising the rejected-result branch
   * rather than the observable's error callback.
   */
  throwIdentifiers: new Set<string>(),
}));
vi.mock("applesauce-relay", () => ({
  RelayPool: class {
    relay(url: string) { return { request: (filter: Filter) => this.request([url], filter) }; }
    request(_urls: string[], filter: Filter) {
      relay.queries.push(filter);
      if (filter["#d"]?.some(identifier => relay.throwIdentifiers.has(identifier))) {
        throw new Error("relay request failed before subscribing");
      }
      const page = relay.events.filter(event =>
        filter.kinds?.includes(event.kind) &&
        (!filter.authors || filter.authors.includes(event.pubkey)) &&
        (!filter["#u"] || event.tags.some(tag => tag[0] === "u" && filter["#u"]!.includes(tag[1]))) &&
        (!filter["#d"] || event.tags.some(tag => tag[0] === "d" && filter["#d"]!.includes(tag[1])))
      );
      // A real subscription is asynchronous, and the concurrency bound is only
      // observable if overlapping requests actually overlap.
      const isAddressQuery = filter["#d"] !== undefined;
      return new Observable<NostrEvent>(subscriber => {
        relay.inFlight += 1;
        relay.peakConcurrent = Math.max(relay.peakConcurrent, relay.inFlight);
        if (isAddressQuery) {
          relay.addressesInFlight += 1;
          relay.peakAddressConcurrent = Math.max(relay.peakAddressConcurrent, relay.addressesInFlight);
        }
        let settled = false;
        const release = () => {
          if (settled) return;
          settled = true;
          relay.inFlight -= 1;
          if (isAddressQuery) relay.addressesInFlight -= 1;
        };
        const fails = filter["#d"]?.some(identifier => relay.failIdentifiers.has(identifier)) ?? false;
        if (fails) {
          const timer = setTimeout(() => {
            release();
            subscriber.error(new Error("relay did not answer"));
          }, relay.delayMs);
          return () => { clearTimeout(timer); release(); };
        }
        const timer = setTimeout(() => {
          release();
          for (const event of page) subscriber.next(event);
          subscriber.complete();
        }, relay.delayMs);
        return () => { clearTimeout(timer); release(); };
      });
    }
  },
}));

const key = (n: number) => Uint8Array.from({ length: 32 }, (_, i) => i === 31 ? n : 0);
const nodeKey = key(1), reviewerKey = key(2);
const now = Math.floor(Date.now() / 1000);
const origin = "https://enclave.invalid";
const digest = `sha256:${"e".repeat(64)}`;
const releaseSigner = getPublicKey(reviewerKey);

const release = () => finalizeEvent({
  kind: 8428, created_at: now, tags: [],
  content: enclavaReleaseContent(`ghcr.io/routstr/core@${digest}`, digest),
}, reviewerKey);

const listing = (created_at = now, advertise = true, identifier = "node-a") => finalizeEvent({
  kind: 38421, created_at, content: "",
  tags: [["d", identifier], ...(advertise
    ? [["u", origin], nodeTag(origin), ["attestation", "enclava-tee", origin]]
    : [])],
}, nodeKey);

const review = () => finalizeEvent({
  kind: 38425, created_at: now, content: "",
  tags: [["d", getPublicKey(nodeKey)], ["node", getPublicKey(nodeKey)], ["t", "lgtm"]],
}, reviewerKey);

async function adapter() {
  const { store, hydrate } = createSdkStore({ driver: createMemoryDriver() });
  await hydrate;
  const discovery = createDiscoveryAdapterFromStore(store);
  discovery.setBaseUrlsList([`${origin}/`]);
  return discovery;
}

/** A manager over an already-populated store: the state a restart begins from. */
async function manager(events: NostrEvent[] = [], store = new EventStore(), discovery?: Awaited<ReturnType<typeof adapter>>) {
  const events_ = events;
  for (const event of events_) store.add(event);
  const discovered = discovery ?? await adapter();
  const instance = new ModelManager(discovered, {
    eventStore: store, nostrRelays: ["wss://one.invalid"], routstrPubkey: releaseSigner, logger: noopLogger,
  });
  instance.trackEnclavaOrigin(origin);
  return { manager: instance, store, discovery: discovered };
}

afterEach(() => {
  relay.queries.length = 0; relay.events.length = 0;
  relay.peakConcurrent = 0; relay.peakAddressConcurrent = 0;
  relay.inFlight = 0; relay.addressesInFlight = 0; relay.delayMs = 0;
  relay.failIdentifiers.clear();
  relay.throwIdentifiers.clear();
});

describe("a fresh manager still chases a known withdrawal", () => {
  it("sends the exact address query on its first forced prime", async () => {
    // The store already holds the listing; this instance has never read it, so
    // its in-memory set is empty. Seeding must come from the store, not memory.
    const { manager: instance } = await manager([listing(now - 100), review(), release()]);
    relay.events.push(listing(now + 10, false));
    relay.queries.length = 0;

    await expect(instance.primeEnclavaIdentity(origin, releaseSigner, true))
      .rejects.toThrow(expect.objectContaining({ code: "ENCLAVA_IDENTITY_WITHDRAWN" }));
    expect(relay.queries.some(query =>
      query["#d"]?.includes("node-a") && query.authors?.includes(getPublicKey(nodeKey)))).toBe(true);
    expect(relay.queries.find(query => query["#d"])!["#u"]).toBeUndefined();
  });

  it("keeps the withdrawal visible across restart and pruning", async () => {
    const discovery = await adapter();
    const shared = new EventStore();
    const first = await manager([listing(now - 100), review(), release()], shared, discovery);
    first.manager.readEnclavaIdentity(origin, releaseSigner);

    shared.add(listing(now + 10, false));
    await first.manager.pruneSupersededDiscoveryEvents();
    expect(shared.getTimeline({ kinds: [38421] }).map(event => event.id))
      .toEqual([listing(now + 10, false).id]);

    // Restart: same store, no memory. Pruning must not destroy the row it can
    // no longer attribute to an origin, or a lagging relay resurrects the older
    // version and `required` starts trusting a retired listing again.
    const second = await manager([], shared, discovery);
    await second.manager.pruneSupersededDiscoveryEvents();
    expect(shared.getTimeline({ kinds: [38421] })).toHaveLength(1);

    shared.add(listing(now - 100));
    expect(() => second.manager.readEnclavaIdentity(origin, releaseSigner, "attested"))
      .toThrow(/withdrawn/i);
  });
});

describe("every offered candidate stays followed", () => {
  it("tracks a second candidate so its later withdrawal is fetchable", async () => {
    const { manager: instance } = await manager([
      listing(now - 100), listing(now - 50, true, "node-b"), review(), release(),
    ]);
    expect(instance.readEnclavaCandidates(origin, releaseSigner, "attested")).toHaveLength(2);

    relay.queries.length = 0;
    // The relay serves node-a's current version (so its exact query yields real
    // evidence) and node-b's newer untagged withdrawal. A relay that answered
    // with nothing for node-a would leave it unconfirmed rather than current,
    // which is the separate case covered below.
    relay.events.push(listing(now - 100), listing(now + 10, false, "node-b"));
    await instance.primeEnclavaIdentity(origin, releaseSigner, true, "attested");

    expect(relay.queries.some(query => query["#d"]?.includes("node-b"))).toBe(true);
    expect(instance.readEnclavaCandidates(origin, releaseSigner, "attested")
      .map(candidate => candidate.coordinate))
      .toEqual([`38421:${getPublicKey(nodeKey)}:node-a`]);
  });
});

describe("the winning version is decided by the store's address", () => {
  it("refuses a newer version whose shape is malformed instead of serving the older one", async () => {
    const { manager: instance, store } = await manager([listing(now - 100), review(), release()]);
    expect(instance.readEnclavaIdentity(origin, releaseSigner, "attested").announcement.id)
      .toBe(listing(now - 100).id);

    // Same author, same first `d`, plus a duplicate `d`: the store collapses it
    // under author:node-a, so it is the newest version of that address. Validity
    // is decided afterwards, which is what makes a broken update take effect.
    const malformed = finalizeEvent({ kind: 38421, created_at: now + 10, content: "", tags: [
      ["d", "node-a"], ["d", "node-b"], ["u", origin], nodeTag(origin),
      ["attestation", "enclava-tee", origin]] }, nodeKey);
    store.keepOldVersions = true;
    store.add(malformed);
    store.keepOldVersions = false;

    expect(() => instance.readEnclavaIdentity(origin, releaseSigner, "attested")).toThrow();
  });
});

describe("prime keeps relay work bounded", () => {
  it("never opens more address queries at once than the batch size allows", async () => {
    const many = Array.from({ length: 12 }, (_, index) => listing(now - 100, true, `node-${index}`));
    const { manager: instance } = await manager([...many, review(), release()]);
    instance.readEnclavaCandidates(origin, releaseSigner, "attested");

    relay.queries.length = 0;
    relay.peakAddressConcurrent = 0;
    relay.delayMs = 5;
    // Serve them, so every exact query completes with evidence and the test
    // measures concurrency rather than the unconfirmed path.
    relay.events.push(...many);
    await instance.primeEnclavaIdentity(origin, releaseSigner, true, "attested");

    const addressQueries = relay.queries.filter(query => query["#d"]).length;
    expect(addressQueries).toBeGreaterThan(1);
    // Only the exact address queries are batched; the concurrent `#u` and
    // release/review queries are separate work.
    expect(relay.peakAddressConcurrent).toBeLessThanOrEqual(4);
  });
});

describe("a first-ever claim is chased in the same pass it is discovered", () => {
  it("runs the exact query for an address only the #u result revealed", async () => {
    // Empty store and empty memory: both address sets start empty, so the only
    // way this address can be chased is if the `#u` result feeds the exact
    // phase. When those phases ran concurrently, this address was never queried
    // by address, and its own newer withdrawal (which carries no `u` tag) was
    // invisible for the rest of the pass.
    const { manager: instance } = await manager([]);
    const revealed = listing(now - 100, true, "fresh-node");
    const withdrawn = listing(now + 10, false, "fresh-node");
    relay.events.push(revealed, withdrawn, review(), release());
    relay.queries.length = 0;

    await expect(instance.primeEnclavaIdentity(origin, releaseSigner, true, "attested"))
      .rejects.toThrow(/withdrawn/i);

    const exact = relay.queries.filter(query => query["#d"]?.includes("fresh-node"));
    expect(exact).toHaveLength(1);
    expect(exact[0]!.authors).toEqual([getPublicKey(nodeKey)]);
    // Ordering, not just presence: the exact query has to come after the `#u`
    // query, otherwise the freshly revealed claim could not have been included.
    expect(relay.queries.findIndex(query => query["#u"] !== undefined))
      .toBeLessThan(relay.queries.findIndex(query => query["#d"] !== undefined));
  });

  it("admits the freshly discovered claim when it was not withdrawn", async () => {
    const { manager: instance } = await manager([]);
    relay.events.push(listing(now - 100, true, "fresh-node"), review(), release());
    await instance.primeEnclavaIdentity(origin, releaseSigner, true, "attested");
    expect(instance.readEnclavaIdentity(origin, releaseSigner, "attested").announcement.id)
      .toBe(listing(now - 100, true, "fresh-node").id);
  });
});

describe("the per-prime address budget rotates instead of starving", () => {
  /** 40 addresses is past the 32-address cap, so some must wait for a later pass. */
  const many = () => Array.from({ length: 40 }, (_, index) =>
    listing(now - 200 + index, true, `node-${String(index).padStart(2, "0")}`));

  it("eventually queries every address across repeated primes", async () => {
    const listings = many();
    const { manager: instance } = await manager([...listings, review(), release()]);
    instance.readEnclavaCandidates(origin, releaseSigner, "attested");
    relay.events.push(...listings);

    const queried = new Set<string>();
    for (let pass = 0; pass < 5; pass++) {
      relay.queries.length = 0;
      await instance.primeEnclavaIdentity(origin, releaseSigner, true, "attested")
        .catch(() => undefined);
      for (const query of relay.queries) {
        for (const identifier of query["#d"] ?? []) queried.add(identifier);
      }
    }
    // A fixed front slice would leave the tail permanently unqueried.
    expect(queried.size).toBe(40);
    expect(queried.has("node-00")).toBe(true);
    expect(queried.has("node-39")).toBe(true);
  });

  it("keeps each pass bounded while rotating", async () => {
    const listings = many();
    const { manager: instance } = await manager([...listings, review(), release()]);
    instance.readEnclavaCandidates(origin, releaseSigner, "attested");
    relay.events.push(...listings);
    relay.queries.length = 0;
    await instance.primeEnclavaIdentity(origin, releaseSigner, true, "attested")
      .catch(() => undefined);
    expect(relay.queries.filter(query => query["#d"]).length).toBeLessThanOrEqual(32);
  });

  it("does not offer an address the pass could not reach", async () => {
    const listings = many();
    const { manager: instance } = await manager([...listings, review(), release()]);
    // Track every candidate so the tail is genuinely followed, then prime once.
    instance.readEnclavaCandidates(origin, releaseSigner, "attested");
    relay.events.push(...listings);
    relay.queries.length = 0;
    await instance.primeEnclavaIdentity(origin, releaseSigner, true, "attested")
      .catch(() => undefined);

    const offered = instance.readEnclavaCandidates(origin, releaseSigner, "attested")
      .map(candidate => candidate.coordinate);
    // Whatever is offered must have been confirmed this pass, never the
    // unrefreshed remainder.
    const unrefreshed = (instance as unknown as {
      enclavaUnrefreshed: Map<string, Set<string>>;
    }).enclavaUnrefreshed.get(origin) ?? new Set<string>();
    expect(unrefreshed.size).toBeGreaterThan(0);
    for (const coordinate of offered) {
      const identifier = coordinate.slice(coordinate.lastIndexOf(":") + 1);
      expect(unrefreshed.has(`${getPublicKey(nodeKey)}:${identifier}`)).toBe(false);
    }
  });
});

describe("an unanswered address query is not a verified absence", () => {
  it("refuses to route to a listing it could not re-confirm", async () => {
    const { manager: instance } = await manager([listing(now - 100), review(), release()]);
    expect(instance.readEnclavaIdentity(origin, releaseSigner, "attested")).toBeDefined();

    // The relay answers `#u` but the exact query fails: nothing was read.
    relay.failIdentifiers.add("node-a");
    relay.queries.length = 0;
    await instance.primeEnclavaIdentity(origin, releaseSigner, true, "attested")
      .catch(() => undefined);

    // A read that did not happen is not a withdrawal: the code says so, so a
    // caller can retry instead of retiring the node.
    expect(() => instance.readEnclavaIdentity(origin, releaseSigner, "attested"))
      .toThrow(expect.objectContaining({
        code: "ENCLAVA_IDENTITY_UNCONFIRMED",
        message: expect.stringMatching(/could not be re-confirmed/i),
      }));
  });

  it("surfaces an unanswered read as its own prewrite code", async () => {
    const { manager: instance, discovery } = await manager([listing(now - 100), review(), release()]);
    const transport = createEnclavaTransport({ modelManager: instance, discoveryAdapter: discovery });
    relay.failIdentifiers.add("node-a");
    await expect(transport.assertReady(origin, "required"))
      .rejects.toMatchObject({ code: "ENCLAVA_IDENTITY_UNCONFIRMED" });
  });

  it("re-primes a primed origin instead of staying refused after a failed pass", async () => {
    const { manager: instance, discovery } = await manager([listing(now - 100), review(), release()]);
    const transport = createEnclavaTransport({ modelManager: instance, discoveryAdapter: discovery });
    // The relay knows the listing it served in the first place.
    relay.events.push(listing(now - 100));

    // Cold priming succeeds and latches this origin. Priming once is what keeps
    // the first request from loading evidence on every call.
    await transport.assertReady(origin, "required");

    // A forced background pass now cannot read the address, which leaves the
    // stored listing unconfirmed even though the origin was already primed.
    relay.failIdentifiers.add("node-a");
    await transport.prime(true);
    expect(() => instance.readEnclavaIdentity(origin, releaseSigner, "attested"))
      .toThrow(/could not be re-confirmed/i);

    // The relays answer again. Readiness has to recover on its own: a latch that
    // outlives the evidence turns one unanswered pass into a refusal that lasts
    // until some later background pass happens to succeed.
    relay.failIdentifiers.clear();
    await expect(transport.assertReady(origin, "required")).resolves.toBeUndefined();
  });

  it("routes again once the relay answers the exact query", async () => {
    const { manager: instance } = await manager([listing(now - 100), review(), release()]);
    relay.failIdentifiers.add("node-a");
    await instance.primeEnclavaIdentity(origin, releaseSigner, true, "attested")
      .catch(() => undefined);
    expect(() => instance.readEnclavaIdentity(origin, releaseSigner, "attested"))
      .toThrow(/could not be re-confirmed/i);

    relay.failIdentifiers.clear();
    relay.events.push(listing(now - 100));
    await instance.primeEnclavaIdentity(origin, releaseSigner, true, "attested");
    expect(instance.readEnclavaIdentity(origin, releaseSigner, "attested")).toBeDefined();
  });
});

describe("address tracking never leaks between origins", () => {
  it("keeps two origins' addresses separate across repeated prunes", async () => {
    const otherOrigin = "https://other.invalid";
    const discovery = await adapter();
    discovery.setBaseUrlsList([`${origin}/`, `${otherOrigin}/`]);
    const store = new EventStore();
    const mine = listing(now - 100, true, "node-a");
    const theirs = finalizeEvent({
      kind: 38421, created_at: now - 100, content: "",
      tags: [["d", "node-b"], ["u", otherOrigin], nodeTag(otherOrigin),
        ["attestation", "enclava-tee", otherOrigin]],
    }, nodeKey);
    store.add(mine); store.add(theirs); store.add(review()); store.add(release());

    const instance = new ModelManager(discovery, {
      eventStore: store, nostrRelays: ["wss://one.invalid"],
      routstrPubkey: releaseSigner, logger: noopLogger,
    });
    instance.trackEnclavaOrigin(origin);
    instance.trackEnclavaOrigin(otherOrigin);

    for (let pass = 0; pass < 2; pass++) await instance.pruneSupersededDiscoveryEvents();

    const tracked = instance as unknown as { enclavaAdmitted: Map<string, Set<string>> };
    const mineAddresses = [...(tracked.enclavaAdmitted.get(origin) ?? [])];
    const theirAddresses = [...(tracked.enclavaAdmitted.get(otherOrigin) ?? [])];
    // Each origin follows only its own listing. Global membership would have
    // attached both addresses to both origins.
    expect(mineAddresses).toEqual([`${getPublicKey(nodeKey)}:node-a`]);
    expect(theirAddresses).toEqual([`${getPublicKey(nodeKey)}:node-b`]);
  });
});

describe("successive non-forced primes keep a healthy listing healthy", () => {
  it("treats a TTL cache hit as current evidence, with no live I/O required", async () => {
    const { manager: instance } = await manager([listing(now - 100), review(), release()]);
    relay.events.push(listing(now - 100), review(), release());

    await instance.primeEnclavaIdentity(origin, releaseSigner, false, "attested");
    expect(instance.readEnclavaIdentity(origin, releaseSigner, "attested")).toBeDefined();

    // Second non-forced prime inside the TTL. The first populated the query
    // cache, so this pass serves `cache-valid` and must not be read as a failed
    // refresh just because no socket was opened.
    relay.queries.length = 0;
    await expect(instance.primeEnclavaIdentity(origin, releaseSigner, false, "attested"))
      .resolves.toBeUndefined();
    expect(instance.readEnclavaIdentity(origin, releaseSigner, "attested")).toBeDefined();
    // A TTL hit does no address I/O at all: nothing to re-verify yet.
    expect(relay.queries.filter(query => query["#d"])).toHaveLength(0);
  });

  it("also survives a third consecutive non-forced prime", async () => {
    const { manager: instance } = await manager([listing(now - 100), review(), release()]);
    relay.events.push(listing(now - 100), review(), release());
    for (let pass = 0; pass < 3; pass++) {
      await expect(instance.primeEnclavaIdentity(origin, releaseSigner, false, "attested"))
        .resolves.toBeUndefined();
      expect(instance.readEnclavaIdentity(origin, releaseSigner, "attested")).toBeDefined();
    }
  });
});

describe("an unsuccessful refresh never silently falls back to cached data", () => {
  it("does not accept a completed-but-empty stream as evidence", async () => {
    // Seeded store, so a cached fallback would happily return the old listing.
    const { manager: instance } = await manager([listing(now - 100), review(), release()]);
    expect(instance.readEnclavaIdentity(origin, releaseSigner, "attested")).toBeDefined();

    // Forced prime, relay answers nothing at all. `collectNostrEvents`
    // documents that this can mean every connection failed, so it is not proof
    // the listing is gone — and it is not proof it is still there either.
    relay.events.length = 0;
    relay.queries.length = 0;
    await instance.primeEnclavaIdentity(origin, releaseSigner, true, "attested")
      .catch(() => undefined);

    expect(() => instance.readEnclavaIdentity(origin, releaseSigner, "attested"))
      .toThrow(/could not be re-confirmed/i);
  });

  it("accepts real fetched exact evidence after a failed pass", async () => {
    const { manager: instance } = await manager([listing(now - 100), review(), release()]);
    relay.events.length = 0;
    await instance.primeEnclavaIdentity(origin, releaseSigner, true, "attested")
      .catch(() => undefined);
    expect(() => instance.readEnclavaIdentity(origin, releaseSigner, "attested"))
      .toThrow(/could not be re-confirmed/i);

    // Now the relay actually serves this address: that is evidence.
    relay.events.push(listing(now - 100));
    await instance.primeEnclavaIdentity(origin, releaseSigner, true, "attested");
    expect(instance.readEnclavaIdentity(origin, releaseSigner, "attested").announcement.id)
      .toBe(listing(now - 100).id);
  });

  it("marks the address unconfirmed when its query promise rejects", async () => {
    const { manager: instance } = await manager([listing(now - 100), review(), release()]);
    expect(instance.readEnclavaIdentity(origin, releaseSigner, "attested")).toBeDefined();

    // The request throws before subscribing, so `getNostrEvents` rejects and no
    // fulfilled result can carry the address. It must still be attributed.
    relay.throwIdentifiers.add("node-a");
    relay.queries.length = 0;
    await instance.primeEnclavaIdentity(origin, releaseSigner, true, "attested")
      .catch(() => undefined);

    const unrefreshed = (instance as unknown as {
      enclavaUnrefreshed: Map<string, Set<string>>;
    }).enclavaUnrefreshed.get(origin);
    expect(unrefreshed?.has(`${getPublicKey(nodeKey)}:node-a`)).toBe(true);
    expect(() => instance.readEnclavaIdentity(origin, releaseSigner, "attested"))
      .toThrow(/could not be re-confirmed/i);
  });
});
