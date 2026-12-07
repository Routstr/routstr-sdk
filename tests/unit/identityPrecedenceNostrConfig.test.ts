import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventStore } from "applesauce-core";
import { finalizeEvent, getPublicKey } from "applesauce-core/helpers";
import type { NostrEvent } from "applesauce-core/helpers";
import { of } from "rxjs";
import { ModelManager } from "../../discovery/ModelManager";
import { modelPathPolicyFor } from "../../core/modelPathWhitelist";
import {
  createDiscoveryAdapterFromStore,
  createMemoryDriver,
  createSdkStore,
  createShardedDiscoveryAdapter,
} from "../../storage";

/**
 * Identity precedence: an operator's own signed config events must outrank the
 * configured discovery author's, without becoming a way for an unknown author
 * to inject policy.
 */

const secret = (n: number) => Uint8Array.from({ length: 32 }, (_, i) => i === 31 ? n : 0);
const external = secret(1);
const identity = secret(2);
const stranger = secret(3);
const externalPubkey = getPublicKey(external);
const identityPubkey = getPublicKey(identity);
const now = () => Math.floor(Date.now() / 1000);

const relay = vi.hoisted(() => ({
  events: [] as NostrEvent[],
  filters: [] as any[],
  published: [] as NostrEvent[],
}));
vi.mock("applesauce-relay", () => ({
  RelayPool: class {
    request(_urls: unknown, filter: any) {
      relay.filters.push(filter);
      return of(...relay.events.filter(e => filter.kinds.includes(e.kind)));
    }
    publish(_urls: unknown, event: NostrEvent) {
      relay.published.push(event);
      return Promise.resolve();
    }
  },
}));

const quiet = { log() {}, warn() {}, error() {}, debug() {}, child() { return this; } };

const policy = (url: string) => ({ routes: [{ url }] });
const whitelistEvent = (models: unknown, sk = external, created_at = now()) =>
  finalizeEvent({
    kind: 38427,
    created_at,
    tags: [["d", "model-path-whitelist"]],
    content: JSON.stringify({ version: 1, models }),
  }, sk);

async function open(options: {
  identityPubkey?: string;
  sharded?: boolean;
  saved?: NostrEvent[];
  driver?: ReturnType<typeof createMemoryDriver>;
  identitySigner?: (template: { kind: number; created_at: number; tags: string[][]; content: string }) => NostrEvent;
} = {}) {
  const driver = options.driver ?? createMemoryDriver();
  const adapter = options.sharded ? await createShardedDiscoveryAdapter({ driver }) : await (async () => {
    const { store, hydrate } = createSdkStore({ driver });
    await hydrate;
    return createDiscoveryAdapterFromStore(store);
  })();
  const eventStore = new EventStore();
  for (const row of options.saved ?? []) eventStore.add(row);
  const manager = new ModelManager(adapter, {
    eventStore,
    routstrModelsPubkey: externalPubkey,
    identityPubkey: options.identityPubkey,
    identitySigner: options.identitySigner,
    logger: quiet,
  });
  return { adapter, driver, eventStore, manager };
}

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

/** Mirrors how routstrd wires the signer: finalizeEvent over the operator's key. */
const signer = (sk: Uint8Array) => (template: {
  kind: number; created_at: number; tags: string[][]; content: string;
}) => finalizeEvent(template as any, sk);

const externalPolicy = { "model-a": policy("https://external.example/v1") };
const identityPolicy = { "model-a": policy("https://mine.example/v1") };

describe("identity-preferred Nostr config", () => {
  beforeEach(() => { relay.events = []; relay.filters = []; relay.published = []; });
  afterEach(() => { relay.events = []; relay.filters = []; relay.published = []; vi.restoreAllMocks(); });

  it("prefers the configured identity over the external author", async () => {
    const { manager } = await open({ identityPubkey, saved: [whitelistEvent(identityPolicy, identity, now() - 20)] });
    relay.events = [whitelistEvent(externalPolicy, external, now() - 10)];
    expect(await manager.fetchModelPathWhitelist(true)).toEqual(identityPolicy);
  });

  it("does not let an external publication newer than ours win", async () => {
    // The whole point of configuring an identity: our explicit choice is not
    // undone by the advertiser publishing afterwards.
    const { manager } = await open({ identityPubkey, saved: [whitelistEvent(identityPolicy, identity, now() - 100)] });
    relay.events = [whitelistEvent(externalPolicy, external, now() - 5)];
    expect(await manager.fetchModelPathWhitelist(true)).toEqual(identityPolicy);
  });

  it("still reads the external author when no identity event exists", async () => {
    const { manager } = await open({ identityPubkey });
    relay.events = [whitelistEvent(externalPolicy, external, now() - 10)];
    expect(await manager.fetchModelPathWhitelist(true)).toEqual(externalPolicy);
  });

  it("rejects an unknown author even when newer", async () => {
    const { manager } = await open({ identityPubkey });
    relay.events = [
      whitelistEvent(externalPolicy, external, now() - 10),
      whitelistEvent({ "model-a": policy("https://evil.example/v1") }, stranger, now()),
    ];
    expect(await manager.fetchModelPathWhitelist(true)).toEqual(externalPolicy);
  });

  it("ignores identity events entirely when no identity is configured", async () => {
    const { manager } = await open();
    relay.events = [
      whitelistEvent(identityPolicy, identity, now()),
      whitelistEvent(externalPolicy, external, now() - 10),
    ];
    expect(await manager.fetchModelPathWhitelist(true)).toEqual(externalPolicy);
  });

  it("never asks relays for the identity's author", async () => {
    // A local preference must not depend on relay availability, and asking for
    // our own pubkey would publish the operator's routing preferences.
    const { manager } = await open({ identityPubkey });
    relay.events = [whitelistEvent(identityPolicy, identity, now())];
    // The mock can deliver unsolicited relay events; that must not make them local.
    expect(await manager.fetchModelPathWhitelist(true)).toEqual({});
    expect(manager.getLocalModelPathWhitelist()).toEqual({});
    const whitelistFilters = relay.filters.filter(f => f.kinds.includes(38427));
    expect(whitelistFilters.length).toBeGreaterThan(0);
    for (const filter of whitelistFilters) {
      expect(filter.authors).toEqual([externalPubkey]);
    }
  });

  it("restores the identity policy on boot from the persisted signed event", async () => {
    const mine = whitelistEvent(identityPolicy, identity, now() - 30);
    const first = await open({ identityPubkey });
    first.adapter.setModelPathWhitelistEvent(mine);
    await flush();
    // A fresh adapter over the same driver is the restart: the constructor must
    // accept a saved event that the configured author did not sign.
    const restarted = await open({ identityPubkey, driver: first.driver });
    expect(restarted.adapter.getModelPathWhitelist()).toEqual(identityPolicy);
  });

  it("keeps the identity policy across a restart whose relays only serve the external author", async () => {
    const mine = whitelistEvent(identityPolicy, identity, now() - 30);
    const first = await open({ identityPubkey });
    first.adapter.setModelPathWhitelistEvent(mine);
    await flush();
    const restarted = await open({ identityPubkey, driver: first.driver });
    relay.events = [whitelistEvent(externalPolicy, external, now() - 1)];
    expect(await restarted.manager.fetchModelPathWhitelist(true)).toEqual(identityPolicy);
  });
});

describe("writing the local policy through the identity", () => {
  beforeEach(() => { relay.events = []; relay.filters = []; relay.published = []; });
  afterEach(() => { relay.events = []; relay.filters = []; relay.published = []; vi.restoreAllMocks(); });

  it("stores a signed local document that wins over the external author", async () => {
    const { manager } = await open({ identityPubkey, identitySigner: signer(identity) });
    relay.events = [whitelistEvent(externalPolicy, external, now())];
    const applied = await manager.setModelPathWhitelistFromIdentity(identityPolicy);
    expect(applied).toEqual(identityPolicy);
    // ...and it survives a fetch that re-reads the external author's newer event.
    expect(await manager.fetchModelPathWhitelist(true)).toEqual(identityPolicy);
  });

  it("keeps unrelated advertised keys when writing a local policy", async () => {
    const { manager } = await open({ identityPubkey, identitySigner: signer(identity) });
    const advertised = { "model-b": policy("https://external.example/v1") };
    relay.events = [whitelistEvent(advertised, external, now() - 10)];
    expect(await manager.fetchModelPathWhitelist(true)).toEqual(advertised);
    expect(await manager.setModelPathWhitelistFromIdentity(identityPolicy)).toEqual({
      ...advertised, ...identityPolicy,
    });
    expect(manager.getLocalModelPathWhitelist()).toEqual(identityPolicy);
  });

  it("clears the effective projection when no advertised document exists", async () => {
    const { manager } = await open({ identityPubkey, identitySigner: signer(identity) });
    expect(await manager.setModelPathWhitelistFromIdentity(identityPolicy)).toEqual(identityPolicy);
    expect(await manager.setModelPathWhitelistFromIdentity({})).toEqual({});
    expect(manager.getModelPathWhitelist()).toEqual({});
    expect(manager.getLocalModelPathWhitelist()).toEqual({});
  });

  it("shadows an advertised alias with the local policy for the same model", async () => {
    const { manager } = await open({ identityPubkey, identitySigner: signer(identity) });
    const mappings = finalizeEvent({ kind: 38426, created_at: now(),
      tags: [["d", "model-id-mappings"]], content: JSON.stringify({ mappings: { alias: "model-a" } }) }, external);
    const advertised = { alias: policy("https://external.example/v1"), "model-b": policy("https://external.example/v1") };
    relay.events = [mappings, whitelistEvent(advertised)];
    await manager.fetchModelPathWhitelist(true);
    const effective = await manager.setModelPathWhitelistFromIdentity(identityPolicy);
    expect(effective).toEqual({ ...identityPolicy, "model-b": advertised["model-b"] });
    expect(modelPathPolicyFor("alias", effective, manager.getModelIdMappings())).toEqual(identityPolicy["model-a"]);
    expect(await manager.setModelPathWhitelistFromIdentity({})).toEqual(advertised);
  });

  for (const sharded of [false, true]) {
    it(`reads both tiers and clears offline after hydration (${sharded})`, async () => {
      const options = { identityPubkey, identitySigner: signer(identity), sharded };
      const first = await open(options);
      const advertised = { ...externalPolicy, "model-b": policy("https://external.example/v1") };
      const advertisedEvent = whitelistEvent(advertised, external, now() - 5);
      relay.events = [advertisedEvent];
      await first.manager.setModelPathWhitelistFromIdentity(identityPolicy);
      await flush();
      relay.events = [whitelistEvent({ older: policy("https://older.example/v1") }, external, now() - 50)];
      const restarted = await open({ ...options, driver: first.driver });
      expect(restarted.manager.getModelPathWhitelist()).toEqual({ ...advertised, ...identityPolicy });
      expect(await restarted.manager.fetchModelPathWhitelist(true)).toEqual({ ...advertised, ...identityPolicy });
      relay.events = [];
      expect(await restarted.manager.setModelPathWhitelistFromIdentity({})).toEqual(advertised);
      expect(restarted.manager.getLocalModelPathWhitelist()).toEqual({});
      expect(restarted.adapter.getModelPathWhitelistEvent()?.id).toBe(advertisedEvent.id);
      await flush();
      const clearedRestart = await open({ ...options, driver: first.driver });
      expect(clearedRestart.manager.getModelPathWhitelist()).toEqual(advertised);
      expect(clearedRestart.manager.getLocalModelPathWhitelist()).toEqual({});
    });
  }

  it("applies a newer advertiser snapshot without deleting the local tier", async () => {
    const { manager, adapter } = await open({ identityPubkey, identitySigner: signer(identity) });
    const advertised = { "model-b": policy("https://external.example/v1") };
    relay.events = [whitelistEvent(advertised, external, now() - 10)];
    await manager.setModelPathWhitelistFromIdentity(identityPolicy);
    const kill = whitelistEvent({}, external, now());
    relay.events = [kill];
    expect(await manager.fetchModelPathWhitelist(true)).toEqual(identityPolicy);
    relay.events = [];
    expect(await manager.setModelPathWhitelistFromIdentity({})).toEqual({});
    expect(adapter.getModelPathWhitelistEvent()?.id).toBe(kill.id);
    expect(adapter.getModelPathWhitelist()).toEqual({});
  });

  it("keeps locally authored policy separate when the two configured keys match", async () => {
    const { manager } = await open({ identityPubkey: externalPubkey, identitySigner: signer(external) });
    const advertised = { "model-b": policy("https://external.example/v1") };
    relay.events = [whitelistEvent(advertised, external, now() - 10)];
    await manager.fetchModelPathWhitelist(true);
    expect(manager.getLocalModelPathWhitelist()).toEqual({});
    expect(await manager.setModelPathWhitelistFromIdentity(identityPolicy)).toEqual({
      ...advertised, ...identityPolicy,
    });
    expect(manager.getLocalModelPathWhitelist()).toEqual(identityPolicy);
    relay.events = [];
    expect(await manager.setModelPathWhitelistFromIdentity({})).toEqual(advertised);
  });

  it("clears the local document so the external author applies again", async () => {
    const { manager } = await open({ identityPubkey, identitySigner: signer(identity) });
    relay.events = [whitelistEvent(externalPolicy, external, now())];
    await manager.setModelPathWhitelistFromIdentity(identityPolicy);
    expect(await manager.setModelPathWhitelistFromIdentity({})).toEqual(externalPolicy);
  });

  it("refuses to write when no signer is configured", async () => {
    const { manager } = await open({ identityPubkey });
    await expect(manager.setModelPathWhitelistFromIdentity(identityPolicy))
      .rejects.toThrow(/identityPubkey and identitySigner/);
  });

  it("refuses a signer that returns an event signed by someone else", async () => {
    // Otherwise the store would reject the event on read and the override would
    // look like it was applied but never take effect.
    const { manager } = await open({
      identityPubkey,
      identitySigner: signer(external),
    });
    await expect(manager.setModelPathWhitelistFromIdentity(identityPolicy))
      .rejects.toThrow(/signed by identityPubkey/);
  });

  it("rejects an invalid document before it reaches the store", async () => {
    const { manager } = await open({ identityPubkey, identitySigner: signer(identity) });
    await expect(manager.setModelPathWhitelistFromIdentity({
      "model-a": { routes: [] },
    } as any)).rejects.toThrow(/invalid routes/);
  });

  for (const [author, key] of [[identityPubkey, identity], [externalPubkey, external]] as const) {
    it(`advances a same-second local edit past the stored document (${author === externalPubkey ? "same key" : "distinct keys"})`, async () => {
      const timestamp = Date.now();
      const second = Math.floor(timestamp / 1000);
      vi.spyOn(Date, "now").mockReturnValue(timestamp);
      const sign = vi.fn(signer(key));
      const { manager } = await open({ identityPubkey: author, identitySigner: sign });
      relay.events = [whitelistEvent({ "model-b": policy("https://external.example/v1") })];
      const replacement = { "model-a": policy("https://replacement.example/v1") };

      await manager.setModelPathWhitelistFromIdentity(identityPolicy);
      // Same wall-clock second: the edit must still supersede, so the SDK
      // signs one second later rather than failing the operator's write.
      const effective = await manager.setModelPathWhitelistFromIdentity(replacement);
      expect(effective["model-a"]).toEqual(replacement["model-a"]);
      expect(manager.getLocalModelPathWhitelist()).toEqual(replacement);
      expect(sign).toHaveBeenCalledTimes(2);
      expect(sign.mock.calls[1]![0].created_at).toBe(second + 1);
      await manager.publishModelPathWhitelist();
      expect(relay.published[0]?.created_at).toBe(second + 1);
      expect(JSON.parse(relay.published[0]!.content).models).toEqual(replacement);
    });
  }

  it("checks the local event store before the first policy refresh", async () => {
    const stamp = now();
    vi.spyOn(Date, "now").mockReturnValue(stamp * 1000);
    const sign = vi.fn(signer(identity));
    const { manager } = await open({ identityPubkey, identitySigner: sign,
      saved: [whitelistEvent(identityPolicy, identity, stamp)] });
    await manager.setModelPathWhitelistFromIdentity(externalPolicy);
    expect(manager.getLocalModelPathWhitelist()).toEqual(externalPolicy);
    expect(sign.mock.calls[0]![0].created_at).toBe(stamp + 1);
  });

  it("merges onto a stored document the adapter has not seen yet", async () => {
    // A cold start has the signed document only in the event store. Basing the
    // merge on the empty adapter tier would sign away the other model's entry.
    const { manager } = await open({ identityPubkey, identitySigner: signer(identity),
      saved: [whitelistEvent(identityPolicy, identity)] });
    await manager.setModelPathWhitelistFromIdentity({ "model-b": { unpinned: true } },
      { merge: true });
    expect(manager.getLocalModelPathDocument()).toEqual({
      "model-a": identityPolicy["model-a"],
      "model-b": { unpinned: true },
    });
    expect(manager.getModelPathPolicySource("model-a")).toBe("local");
  });

  it("refuses to sign outside the future-dated window instead of writing an unreadable event", async () => {
    // One stored write at the edge of the accepted window is enough: advancing
    // past it would produce an event this manager itself drops on read.
    const stamp = now();
    vi.spyOn(Date, "now").mockReturnValue(stamp * 1000);
    const sign = vi.fn(signer(identity));
    const { manager } = await open({ identityPubkey, identitySigner: sign,
      saved: [whitelistEvent(identityPolicy, identity, stamp + 900)] });
    await expect(manager.setModelPathWhitelistFromIdentity(externalPolicy))
      .rejects.toThrow(`Retry at Unix second ${stamp + 1} or later`);
    expect(sign).not.toHaveBeenCalled();
    expect(manager.getLocalModelPathWhitelist()).toEqual(identityPolicy);
  });

  it("does not broadcast when only writing locally", async () => {
    const { manager } = await open({ identityPubkey, identitySigner: signer(identity) });
    await manager.setModelPathWhitelistFromIdentity(identityPolicy);
    // Writing is a local preference; publishing it is a separate decision.
    expect(relay.published).toEqual([]);
  });

  it("broadcasts only when publishing is requested explicitly", async () => {
    const { manager } = await open({ identityPubkey, identitySigner: signer(identity) });
    const advertised = { "model-b": policy("https://external.example/v1") };
    relay.events = [whitelistEvent(advertised)];
    expect(await manager.setModelPathWhitelistFromIdentity(identityPolicy)).toEqual({ ...advertised, ...identityPolicy });
    relay.filters = [];
    await manager.publishModelPathWhitelist();
    expect(relay.filters).toEqual([]);
    expect(relay.published).toHaveLength(1);
    expect(relay.published[0]?.pubkey).toBe(identityPubkey);
    expect(JSON.parse(relay.published[0]!.content).models).toEqual(identityPolicy);
  });
});


describe("kind 38423 curated models are not identity-widened", () => {
  beforeEach(() => { relay.events = []; relay.filters = []; relay.published = []; });
  afterEach(() => { relay.events = []; relay.filters = []; relay.published = []; vi.restoreAllMocks(); });

  const modelsEvent = (models: string[], sk = external, created_at = now()) =>
    finalizeEvent({
      kind: 38423,
      created_at,
      tags: [["d", "routstr-21-models"]],
      content: JSON.stringify({ models }),
    }, sk);

  /**
   * No public API writes a kind 38423 event, so a local curated list is not a
   * reachable state. These tests pin that: the advertised tier must keep working
   * for every caller, and a stray identity-authored 38423 must not be merged in.
   */
  it("returns the advertised catalog on a cold store", async () => {
    relay.events = [modelsEvent(["ext-1", "ext-2"])];
    const { manager } = await open();
    expect(await manager.fetchRoutstr21Models(true)).toEqual(["ext-1", "ext-2"]);
  });

  it("returns the advertised catalog when an identity is configured", async () => {
    relay.events = [modelsEvent(["ext-1", "ext-2"])];
    const { manager } = await open({ identityPubkey });
    expect(await manager.fetchRoutstr21Models(true)).toEqual(["ext-1", "ext-2"]);
  });

  it("does not merge an identity-authored 38423 into the advertised list", async () => {
    relay.events = [modelsEvent(["ext-1"])];
    const { manager } = await open({ identityPubkey });
    const mine = modelsEvent(["mine-1"], identity, now() - 100);
    (await manager.getEventStore())?.add(mine);
    expect(await manager.fetchRoutstr21Models(true)).toEqual(["ext-1"]);
  });

  it("never asks relays for the identity's author", async () => {
    relay.events = [modelsEvent(["ext-1"])];
    const { manager } = await open({ identityPubkey });
    await manager.fetchRoutstr21Models(true);
    const filters = relay.filters.filter(f => f.kinds.includes(38423));
    expect(filters.length).toBeGreaterThan(0);
    for (const filter of filters) expect(filter.authors).toEqual([externalPubkey]);
  });

  it("keeps the newest advertised version when two compete", async () => {
    relay.events = [
      modelsEvent(["old"], external, now() - 100),
      modelsEvent(["new"], external, now() - 10),
    ];
    const { manager } = await open({ identityPubkey });
    expect(await manager.fetchRoutstr21Models(true)).toEqual(["new"]);
  });
});

describe("config version comparator", () => {
  beforeEach(() => { relay.events = []; relay.filters = []; relay.published = []; });
  afterEach(() => { relay.events = []; relay.filters = []; relay.published = []; vi.restoreAllMocks(); });

  it("publishes the version a same-second reader selects", async () => {
    // Two local versions sharing created_at, so only the id tie-break separates
    // them. The tie survives the store's own collapse only with
    // keepOldVersions, which is what the whitelist path sets internally.
    const first = await open({ identityPubkey, identitySigner: signer(identity) });
    const eventStore = await first.manager.getEventStore();
    expect(eventStore).not.toBeNull();

    const stamp = now();
    const [a, b] = [
      whitelistEvent({ "model-a": policy("https://a.example/v1") }, identity, stamp),
      whitelistEvent({ "model-a": policy("https://b.example/v1") }, identity, stamp),
    ];
    eventStore!.keepOldVersions = true;
    try {
      eventStore!.add(a);
      eventStore!.add(b);
    } finally {
      eventStore!.keepOldVersions = false;
    }

    // Both versions survive at an identical timestamp with distinct ids.
    const versions = eventStore!.getTimeline({
      kinds: [38427], authors: [identityPubkey], "#d": ["model-path-whitelist"],
    });
    expect(versions).toHaveLength(2);
    expect(versions[0]!.created_at).toBe(versions[1]!.created_at);
    expect(versions[0]!.id).not.toBe(versions[1]!.id);

    // The adapter's copy joins the candidates separately, which is what makes a
    // same-timestamp tie reachable in the reader.
    first.adapter.setModelPathWhitelistEvent(b);

    const selected = await first.manager.fetchModelPathWhitelist(true);
    await first.manager.publishModelPathWhitelist();
    const published = relay.published.at(-1);
    expect(published).toBeDefined();
    // What gets broadcast must be the document the reader selected.
    expect(JSON.parse(published!.content).models).toEqual(selected);
  });
});

describe("kind 38426 mappings are not identity-widened", () => {
  beforeEach(() => { relay.events = []; relay.filters = []; relay.published = []; });
  afterEach(() => { relay.events = []; relay.filters = []; relay.published = []; vi.restoreAllMocks(); });

  const mappingsEvent = (mappings: Record<string, string>, sk = external, created_at = now()) =>
    finalizeEvent({
      kind: 38426,
      created_at,
      tags: [["d", "model-id-mappings"]],
      content: JSON.stringify({ mappings }),
    }, sk);

  /**
   * `identitySigner` is only used for kind 38427, so a local 38426 event cannot
   * be written through the public API. Widening would also let a hand-written
   * one pin the table against every later advertiser update, because identity
   * precedence outranks newness.
   */
  it("keeps the advertised mappings when an identity is configured", async () => {
    relay.events = [mappingsEvent({ "variant-a": "canonical-a" })];
    const { manager } = await open({ identityPubkey });
    expect(await manager.fetchModelIdMappings(true)).toEqual({ "variant-a": "canonical-a" });
  });

  it("does not let an identity-authored mapping outrank the advertiser", async () => {
    relay.events = [mappingsEvent({ "variant-a": "canonical-a" }, external, now())];
    const { manager } = await open({ identityPubkey });
    // Newest by the advertiser; a stale local document must not win.
    (await manager.getEventStore())?.add(
      mappingsEvent({ "variant-a": "canonical-local" }, identity, now() - 100)
    );
    expect(await manager.fetchModelIdMappings(true)).toEqual({ "variant-a": "canonical-a" });
  });
});

/**
 * A local document overrides the advertiser per model. That makes "omit the
 * key" mean "the advertiser decides", so turning the advertiser's curation off
 * for one model needs its own spelling: `{ unpinned: true }`.
 */
describe("per-model opt-out", () => {
  const unpinned = { unpinned: true } as const;
  const advertised = {
    "model-a": policy("https://external-a.example/v1"),
    "model-b": policy("https://external-b.example/v1"),
    "model-c": policy("https://external-c.example/v1"),
  };

  // The SDK advances `created_at` past the stored document on its own, so a
  // second write in the same wall-clock second still supersedes. Tests that
  // need the wall clock to move call `tick()`.
  let clockStart = 0;
  let clockOffset = 0;
  beforeEach(() => {
    relay.events = []; relay.filters = []; relay.published = [];
    clockStart = Date.now();
    clockOffset = 0;
    vi.spyOn(Date, "now").mockImplementation(() => clockStart + clockOffset);
  });
  afterEach(() => {
    relay.events = []; relay.filters = []; relay.published = [];
    vi.restoreAllMocks();
  });
  const tick = () => { clockOffset += 1000; };

  async function withAdvertiser() {
    const opened = await open({ identityPubkey, identitySigner: signer(identity) });
    relay.events = [whitelistEvent(advertised)];
    await opened.manager.fetchModelPathWhitelist(true);
    return opened;
  }

  it("keeps the advertiser's policy for models the local document does not name", async () => {
    const { manager } = await withAdvertiser();
    const effective = await manager.setModelPathWhitelistFromIdentity({
      "model-a": policy("https://mine.example/v1"),
    });
    expect(modelPathPolicyFor("model-a", effective)?.routes[0]?.url).toBe("https://mine.example/v1");
    expect(modelPathPolicyFor("model-b", effective)?.routes[0]?.url).toBe("https://external-b.example/v1");
  });

  it("drops the advertiser's entry for an opted-out model and routes it unpinned", async () => {
    const { manager } = await withAdvertiser();
    const effective = await manager.setModelPathWhitelistFromIdentity({ "model-b": unpinned });
    expect(effective["model-b"]).toBeUndefined();
    expect(modelPathPolicyFor("model-b", effective)).toBeUndefined();
    // The opt-out is local state, not an effective policy with no routes.
    expect(manager.getLocalModelPathDocument()["model-b"]).toEqual({ unpinned: true });
    expect(manager.getLocalModelPathWhitelist()["model-b"]).toBeUndefined();
  });

  it("reports which tier supplied each model", async () => {
    const { manager } = await withAdvertiser();
    await manager.setModelPathWhitelistFromIdentity({
      "model-a": policy("https://mine.example/v1"),
      "model-b": unpinned,
    });
    expect(manager.getModelPathPolicySource("model-a")).toBe("local");
    expect(manager.getModelPathPolicySource("model-b")).toBe("unpinned");
    expect(manager.getModelPathPolicySource("model-c")).toBe("nostr");
    expect(manager.getModelPathPolicySource("model-d")).toBe("none");
  });

  it("rejects an opt-out that carries routes or a non-true flag", async () => {
    const { manager } = await withAdvertiser();
    for (const entry of [
      { unpinned: true, routes: [{ url: "https://mine.example/v1" }] },
      { unpinned: false },
      { unpinned: "yes" },
    ]) {
      await expect(
        manager.setModelPathWhitelistFromIdentity({ "model-a": entry } as any),
      ).rejects.toThrow(/invalid unpinned entry/);
    }
  });

  it("merges edits without dropping another model's opt-out", async () => {
    const { manager } = await withAdvertiser();
    await manager.setModelPathWhitelistFromIdentity({ "model-b": unpinned });
    tick();
    const effective = await manager.setModelPathWhitelistFromIdentity(
      { "model-a": policy("https://mine.example/v1") },
      { merge: true },
    );
    expect(modelPathPolicyFor("model-a", effective)?.routes[0]?.url).toBe("https://mine.example/v1");
    expect(modelPathPolicyFor("model-b", effective)).toBeUndefined();
    expect(manager.getLocalModelPathDocument()["model-b"]).toEqual({ unpinned: true });
  });

  it("removes one model without touching the rest", async () => {
    const { manager } = await withAdvertiser();
    await manager.setModelPathWhitelistFromIdentity({
      "model-a": policy("https://mine-a.example/v1"),
      "model-b": unpinned,
    });
    tick();
    const effective = await manager.setModelPathWhitelistFromIdentity(
      {},
      { merge: true, remove: ["model-b"] },
    );
    expect(modelPathPolicyFor("model-a", effective)?.routes[0]?.url).toBe("https://mine-a.example/v1");
    expect(modelPathPolicyFor("model-b", effective)?.routes[0]?.url).toBe("https://external-b.example/v1");
    expect(manager.getLocalModelPathDocument()["model-b"]).toBeUndefined();
  });

  it("refuses remove without merge instead of clearing the whole document", async () => {
    // A replace (POST in the daemon) that names a removal has no meaning: the
    // call would sign an empty document and drop model-a too, while the caller
    // is told only model-b was removed.
    const { manager } = await withAdvertiser();
    await manager.setModelPathWhitelistFromIdentity({
      "model-a": policy("https://mine-a.example/v1"),
      "model-b": unpinned,
    });
    tick();
    await expect(manager.setModelPathWhitelistFromIdentity({}, { remove: ["model-b"] }))
      .rejects.toThrow(/`remove` requires `merge: true`/);
    // The refusal precedes the write: neither entry is signed away.
    expect(manager.getLocalModelPathDocument()["model-a"])
      .toEqual(policy("https://mine-a.example/v1"));
    expect(manager.getLocalModelPathDocument()["model-b"]).toEqual({ unpinned: true });
  });

  it("still replaces the document when remove is empty", async () => {
    // An empty remove names nothing, so the replace is unambiguous.
    const { manager } = await withAdvertiser();
    await manager.setModelPathWhitelistFromIdentity({
      "model-a": policy("https://mine-a.example/v1"),
      "model-b": unpinned,
    });
    tick();
    await manager.setModelPathWhitelistFromIdentity(
      { "model-b": policy("https://mine-b.example/v1") },
      { remove: [] },
    );
    expect(manager.getLocalModelPathDocument()["model-a"]).toBeUndefined();
    expect(manager.getLocalModelPathDocument()["model-b"])
      .toEqual(policy("https://mine-b.example/v1"));
  });

  it("keeps the opt-out across a restart", async () => {
    const first = await withAdvertiser();
    await first.manager.setModelPathWhitelistFromIdentity({ "model-b": unpinned });
    // Same adapter state, fresh event store: the signed local document is the
    // only copy of the opt-out.
    const restarted = await open({ identityPubkey, identitySigner: signer(identity), driver: first.driver });
    const effective = await restarted.manager.fetchModelPathWhitelist(true);
    expect(effective["model-b"]).toBeUndefined();
    expect(restarted.manager.getModelPathPolicySource("model-b")).toBe("unpinned");
  });

  it("clears the local document when the last entry is removed", async () => {
    const { manager } = await withAdvertiser();
    await manager.setModelPathWhitelistFromIdentity({ "model-b": unpinned });
    tick();
    const effective = await manager.setModelPathWhitelistFromIdentity(
      {},
      { merge: true, remove: ["model-b"] },
    );
    expect(manager.getLocalModelPathDocument()).toEqual({});
    expect(manager.getModelPathPolicySource("model-b")).toBe("nostr");
    expect(modelPathPolicyFor("model-b", effective)?.routes[0]?.url).toBe("https://external-b.example/v1");
  });

  it("keeps attribution and routing in agreement when a mapping merges two spellings", async () => {
    // A mapping change can make a pin and an opt-out name one model. Reporting
    // the opt-out while still routing the pin would be a lie the operator
    // cannot see; the opt-out wins for both.
    const { manager, adapter } = await withAdvertiser();
    await manager.setModelPathWhitelistFromIdentity({
      "model-a": policy("https://mine.example/v1"),
      "model-b": unpinned,
    });
    adapter.setModelIdMappings({ "model-a": "model-b" });
    adapter.setModelIdMappingsLastUpdate?.(Date.now());
    const effective = await manager.fetchModelPathWhitelist();
    expect(manager.getModelPathPolicySource("model-b")).toBe("unpinned");
    expect(modelPathPolicyFor("model-b", effective, manager.getModelIdMappings())).toBeUndefined();
  });

  it("resolves an advertised opt-out and its colliding spelling the same way", async () => {
    const { manager, adapter } = await open({ identityPubkey });
    relay.events = [whitelistEvent({
      "model-a": policy("https://external-a.example/v1"),
      "model-b": unpinned,
    })];
    await manager.fetchModelPathWhitelist(true);
    expect(manager.getModelPathPolicySource("model-a")).toBe("nostr");
    adapter.setModelIdMappings({ "model-a": "model-b" });
    adapter.setModelIdMappingsLastUpdate?.(Date.now());
    const effective = await manager.fetchModelPathWhitelist();
    expect(manager.getModelPathPolicySource("model-b")).toBe("none");
    expect(modelPathPolicyFor("model-b", effective, manager.getModelIdMappings())).toBeUndefined();
  });
});
