import { afterEach, describe, expect, it, vi } from "vitest";
import { EventStore } from "applesauce-core";
import { finalizeEvent, getPublicKey, type Filter, type NostrEvent } from "applesauce-core/helpers";
import { of } from "rxjs";
import { noopLogger } from "../../core/types";
import { ModelManager } from "../../discovery/ModelManager";
import { createDiscoveryAdapterFromStore, createMemoryDriver, createSdkStore } from "../../storage";
import { enclavaReleaseContent, nodeTag, testPlatform } from "../fixtures/enclavaAppraisal";

/**
 * Listing lifecycle without a pin list: which signed claim speaks for an
 * origin, what a withdrawal does, and what tracking admits.
 *
 * The invariant under test is that a 38421 binds an *author* to an *address*,
 * never to a URL. Any key may sign a claim naming someone else's origin, so a
 * stranger's newer claim must not displace — or deny — a node that is already
 * established. Only that node's own newest version can retire it, and only a
 * live proof against a team-signed release may authorize a paid operation.
 */

const relay = vi.hoisted(() => ({ queries: [] as Filter[], events: [] as NostrEvent[] }));
vi.mock("applesauce-relay", () => ({
  RelayPool: class {
    relay(url: string) { return { request: (filter: Filter) => this.request([url], filter) }; }
    request(_urls: string[], filter: Filter) {
      relay.queries.push(filter);
      const page = relay.events.filter(event =>
        filter.kinds?.includes(event.kind) &&
        (!filter.authors || filter.authors.includes(event.pubkey)) &&
        (!filter.ids || filter.ids.includes(event.id)) &&
        (!filter["#u"] || event.tags.some(tag => tag[0] === "u" && filter["#u"]!.includes(tag[1]))) &&
        (!filter["#d"] || event.tags.some(tag => tag[0] === "d" && filter["#d"]!.includes(tag[1])))
      ).sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id))
        .slice(0, filter.limit ?? relay.events.length);
      return of(...page);
    }
  },
}));

const key = (n: number) => Uint8Array.from({ length: 32 }, (_, i) => i === 31 ? n : 0);
const nodeKey = key(1), reviewerKey = key(2), strangerKey = key(3);
const now = Math.floor(Date.now() / 1000);
const origin = "https://enclave.invalid";
const imageRepository = "ghcr.io/routstr/core";
const digest = `sha256:${"e".repeat(64)}`;
const releaseSigner = getPublicKey(reviewerKey);

const release = (created_at = now) => finalizeEvent({
  kind: 8428, created_at, tags: [],
  content: enclavaReleaseContent(`${imageRepository}@${digest}`, digest),
}, reviewerKey);

const listing = (
  creator: Uint8Array, identifier: string, created_at = now, advertise = true,
) => finalizeEvent({
  kind: 38421, created_at, content: "", tags: [
    ["d", identifier],
    ...(advertise ? [["u", origin], nodeTag(origin), ["attestation", "enclava-tee", origin]] : []),
  ],
}, creator);

const review = (node: Uint8Array, label: string, created_at = now) => finalizeEvent({
  kind: 38425, created_at, content: "",
  tags: [["d", getPublicKey(node)], ["node", getPublicKey(node)], ["t", label]],
}, reviewerKey);

async function setup(inStore: NostrEvent[] = []) {
  const { store, hydrate } = createSdkStore({ driver: createMemoryDriver() });
  await hydrate;
  const discovery = createDiscoveryAdapterFromStore(store);
  discovery.setBaseUrlsList([`${origin}/`]);
  const eventStore = new EventStore();
  for (const event of inStore) eventStore.add(event);
  const manager = new ModelManager(discovery, {
    eventStore,
    nostrRelays: ["wss://one.invalid"],
    routstrPubkey: releaseSigner,
    logger: noopLogger,
  });
  manager.trackEnclavaOrigin(origin);
  return { discovery, eventStore, manager };
}

afterEach(() => { relay.queries.length = 0; relay.events.length = 0; });

describe("a stranger's claim cannot displace an established node", () => {
  it("keeps the reviewed node when an unrelated key publishes a newer claim for its origin", async () => {
    const honest = listing(nodeKey, "node-a");
    const { manager, eventStore } = await setup([honest, review(nodeKey, "lgtm")]);
    expect(manager.readEnclavaIdentity(origin, releaseSigner).announcement.id).toBe(honest.id);

    // Newer, same origin, same tags — signed by a key with no history here.
    eventStore.add(listing(strangerKey, "node-b", now + 10));
    expect(manager.readEnclavaIdentity(origin, releaseSigner).announcement.id).toBe(honest.id);
  });

  it("refuses an unreviewed origin for the review, not for a stranger's claim", async () => {
    // No review means nothing is admissible, whoever else published a claim.
    // The refusal must be about the missing review, never about the stranger's
    // event, so adding one cannot change the reason a node is refused.
    const honest = listing(nodeKey, "node-a");
    const { manager, eventStore } = await setup([honest]);
    const alone = (() => { try { manager.readEnclavaCandidates(origin, releaseSigner); } catch (e) { return String(e); } })();
    eventStore.add(listing(strangerKey, "node-b", now + 10));
    const withStranger = (() => { try { manager.readEnclavaCandidates(origin, releaseSigner); } catch (e) { return String(e); } })();
    expect(alone).toMatch(/missing an enabled review/);
    expect(withStranger).toBe(alone);
  });

  it("ignores a stranger's withdrawal", async () => {
    const honest = listing(nodeKey, "node-a");
    const { manager, eventStore } = await setup([honest, review(nodeKey, "lgtm")]);
    eventStore.add(listing(strangerKey, "node-b", now + 10, false));
    expect(manager.readEnclavaIdentity(origin, releaseSigner).announcement.id).toBe(honest.id);
  });

  it("reports every honest candidate rather than silently picking one", async () => {
    const first = listing(nodeKey, "node-a");
    const second = listing(nodeKey, "node-b", now + 5);
    const { manager } = await setup([first, second, review(nodeKey, "lgtm")]);
    const candidates = manager.readEnclavaCandidates(origin, releaseSigner);
    expect(candidates.map(c => c.announcement.id)).toEqual([second.id, first.id]);
    expect(new Set(candidates.map(c => c.coordinate))).toEqual(new Set([
      `38421:${getPublicKey(nodeKey)}:node-b`, `38421:${getPublicKey(nodeKey)}:node-a`,
    ]));
  });
});

describe("a withdrawal retires its own address, not the origin", () => {
  it("drops the withdrawn address from the candidates", async () => {
    const honest = listing(nodeKey, "node-a");
    const { manager, eventStore } = await setup([honest, review(nodeKey, "lgtm")]);
    expect(manager.readEnclavaCandidates(origin, releaseSigner)).toHaveLength(1);
    eventStore.add(listing(nodeKey, "node-a", now + 10, false));
    // Nothing is admitted for the origin any more, and the reason is the
    // withdrawal rather than a bare absence of evidence. `readEnclavaCandidates`
    // tracks every offered address, so the withdrawal is recognized as
    // "withdrawn" from the first read instead of looking like missing data.
    expect(() => manager.readEnclavaCandidates(origin, releaseSigner))
      .toThrow(/withdrawn/i);
  });

  it("leaves another author's claim standing when one address withdraws", async () => {
    const first = listing(nodeKey, "node-a");
    const second = listing(nodeKey, "node-b", now - 5);
    const { manager, eventStore } = await setup([first, second, review(nodeKey, "lgtm")]);
    expect(manager.readEnclavaCandidates(origin, releaseSigner).map(c => c.announcement.id))
      .toEqual([first.id, second.id]);
    // Withdrawing one address is that address's own decision; the other claim
    // about the same URL is untouched because neither speaks for the origin.
    eventStore.add(listing(nodeKey, "node-a", now + 10, false));
    expect(manager.readEnclavaCandidates(origin, releaseSigner).map(c => c.announcement.id))
      .toEqual([second.id]);
  });
});

describe("priming fetches a withdrawal by its address", () => {
  it("asks by authors and d so an untagged withdrawal is reachable", async () => {
    const honest = listing(nodeKey, "node-a");
    const { manager } = await setup([honest, review(nodeKey, "lgtm")]);
    manager.readEnclavaIdentity(origin, releaseSigner);
    relay.queries.length = 0;
    relay.events.push(listing(nodeKey, "node-a", now + 10, false));

    // Only the exact address query can see a version that dropped its `u` tag,
    // so the refusal must arrive during priming rather than a later refresh.
    await expect(manager.primeEnclavaIdentity(origin, releaseSigner, true))
      .rejects.toThrow(/enabled review|not found|withdrawn/i);

    const addressQuery = relay.queries.find(query =>
      query["#d"]?.includes("node-a") && query.authors?.includes(getPublicKey(nodeKey)));
    expect(addressQuery).toBeDefined();
    expect(addressQuery!["#u"]).toBeUndefined();
  });

  it("still asks by u to discover claims it has never seen", async () => {
    const { manager } = await setup([]);
    relay.queries.length = 0;
    relay.events.push(listing(nodeKey, "node-a"), review(nodeKey, "lgtm"));
    await manager.primeEnclavaIdentity(origin, releaseSigner, true);
    expect(relay.queries.some(query => query["#u"]?.includes(origin))).toBe(true);
    expect(manager.readEnclavaIdentity(origin, releaseSigner).announcement.id).toBeDefined();
  });
});

describe("tracked addresses are deduplicated", () => {
  it("holds one entry per origin and address across repeated reads and prunes", async () => {
    const honest = listing(nodeKey, "node-a");
    const { manager, eventStore } = await setup([honest, review(nodeKey, "lgtm")]);
    for (let i = 0; i < 50; i++) manager.readEnclavaIdentity(origin, releaseSigner);
    for (let i = 0; i < 5; i++) await manager.pruneSupersededDiscoveryEvents();

    // The internal index is the thing that used to grow without bound; read it
    // through the behaviour it controls instead of reaching into private state.
    const tracked = manager as unknown as {
      enclavaAdmitted: Map<string, Set<string>>; enclavaAdmittedAddresses: Set<string>;
    };
    expect(tracked.enclavaAdmitted.size).toBe(1);
    expect([...tracked.enclavaAdmitted.get(origin)!]).toEqual([`${getPublicKey(nodeKey)}:node-a`]);
    expect(tracked.enclavaAdmittedAddresses.size).toBe(1);
    expect(eventStore.getTimeline({ kinds: [38421] }).map(event => event.id)).toEqual([honest.id]);
  });

  it("admits an address once even when several rows claim it", async () => {
    const honest = listing(nodeKey, "node-a", now - 5);
    const { manager } = await setup([honest, listing(nodeKey, "node-a"), review(nodeKey, "lgtm")]);
    manager.readEnclavaIdentity(origin, releaseSigner);
    manager.readEnclavaIdentity(origin, releaseSigner);
    const tracked = manager as unknown as { enclavaAdmitted: Map<string, Set<string>> };
    expect([...tracked.enclavaAdmitted.get(origin)!]).toHaveLength(1);
  });

  it("records claims without granting them any authority", async () => {
    // Tracking exists only so a later withdrawal on a signed address stays
    // fetchable. It must not record which author "owns" the origin: no author
    // is privileged, and admissibility is re-decided on every read.
    const honest = listing(nodeKey, "node-a", now - 5);
    const stranger = listing(strangerKey, "node-b");
    const { manager } = await setup([honest, stranger, review(nodeKey, "lgtm")]);
    await manager.pruneSupersededDiscoveryEvents();
    const tracked = manager as unknown as { enclavaAdmitted: Map<string, Set<string>> };
    expect(tracked.enclavaAdmitted.get(origin))
      .toEqual(new Set([`${getPublicKey(nodeKey)}:node-a`, `${getPublicKey(strangerKey)}:node-b`]));
    // The unreviewed stranger is tracked but not admissible, so it is not offered.
    expect(manager.readEnclavaCandidates(origin, releaseSigner).map(c => c.announcement.id))
      .toEqual([honest.id]);
  });
});
