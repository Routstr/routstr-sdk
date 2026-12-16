import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventStore } from "applesauce-core";
import { finalizeEvent, getPublicKey } from "applesauce-core/helpers";
import type { NostrEvent } from "applesauce-core/helpers";
import { of } from "rxjs";
import { ModelManager } from "../../discovery/ModelManager";
import {
  createDiscoveryAdapterFromStore,
  createMemoryDriver,
  createSdkStore,
  createShardedDiscoveryAdapter,
} from "../../storage";

/**
 * Curated image-model recommendations (kind 38423, `d` = `routstr-image-models`).
 *
 * The document ranks image models for a client's UI; it must come from its
 * configured author, keep the published order, and degrade to the last good
 * snapshot (or an empty list) rather than failing a catalogue read.
 */

const secret = (n: number) => Uint8Array.from({ length: 32 }, (_, i) => i === 31 ? n : 0);
const imageAuthor = secret(1);
const imageAuthorPubkey = getPublicKey(imageAuthor);
const stranger = secret(2);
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

const curationEvent = (
  content: unknown,
  options: { sk?: Uint8Array; created_at?: number; d?: string } = {},
) =>
  finalizeEvent({
    kind: 38423,
    created_at: options.created_at ?? now() - 10,
    tags: [["d", options.d ?? "routstr-image-models"]],
    content: typeof content === "string" ? content : JSON.stringify(content),
  }, options.sk ?? imageAuthor);

async function open(options: {
  sharded?: boolean;
  driver?: ReturnType<typeof createMemoryDriver>;
  saved?: NostrEvent[];
  pubkey?: string;
} = {}) {
  const driver = options.driver ?? createMemoryDriver();
  const adapter = options.sharded
    ? await createShardedDiscoveryAdapter({ driver })
    : await (async () => {
        const { store, hydrate } = createSdkStore({ driver });
        await hydrate;
        return createDiscoveryAdapterFromStore(store);
      })();
  const eventStore = new EventStore();
  for (const row of options.saved ?? []) eventStore.add(row);
  const manager = new ModelManager(adapter, {
    eventStore,
    routstrImageModelsPubkey: options.pubkey ?? imageAuthorPubkey,
    logger: quiet,
  });
  return { adapter, driver, eventStore, manager };
}

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

const curation = {
  models: ["best-1", "best-2", "value-1"],
  groups: [
    { name: "Best", models: ["best-1", "best-2"] },
    { name: "Best value", models: ["value-1"] },
  ],
};

describe("kind 38423 image-model curation", () => {
  beforeEach(() => { relay.events = []; relay.filters = []; relay.published = []; });
  afterEach(() => { relay.events = []; relay.filters = []; relay.published = []; vi.restoreAllMocks(); });

  it("queries its own author and d tag and keeps the published order", async () => {
    relay.events = [curationEvent(curation)];
    const { manager } = await open();
    expect(await manager.fetchImageModelCuration(true)).toEqual(curation);

    const filters = relay.filters.filter(f => f.kinds.includes(38423));
    expect(filters).toEqual([
      { kinds: [38423], "#d": ["routstr-image-models"], authors: [imageAuthorPubkey] },
    ]);
  });

  it("keeps the newest revision when several compete", async () => {
    relay.events = [
      curationEvent({ models: ["old"], groups: [] }, { created_at: now() - 200 }),
      curationEvent({ models: ["new"], groups: [] }, { created_at: now() - 10 }),
    ];
    const { manager } = await open();
    expect(await manager.fetchImageModelCuration(true)).toEqual({ models: ["new"], groups: [] });
  });

  it("ignores another author and the routstr-21 address", async () => {
    relay.events = [
      curationEvent({ models: ["evil"], groups: [] }, { sk: stranger, created_at: now() - 5 }),
      curationEvent({ models: ["chat"], groups: [] }, { d: "routstr-21-models" }),
    ];
    const { manager } = await open();
    expect(await manager.fetchImageModelCuration(true)).toEqual({ models: [], groups: [] });
  });

  it("rejects malformed content instead of partially trusting it", async () => {
    relay.events = [
      curationEvent({ models: "best", groups: [] }),
      curationEvent({ models: ["ok", 7], groups: [] }),
      curationEvent({ models: ["ok"], groups: [{ name: "", models: ["ok"] }] }),
    ];
    const { manager } = await open();
    expect(await manager.fetchImageModelCuration(true)).toEqual({ models: [], groups: [] });
  });

  it("keeps the last accepted snapshot when a newer document is unusable", async () => {
    const { manager } = await open();
    relay.events = [curationEvent(curation)];
    expect(await manager.fetchImageModelCuration(true)).toEqual(curation);

    relay.events = [curationEvent("{not json", { created_at: now() - 1 })];
    expect(await manager.fetchImageModelCuration(true)).toEqual(curation);
  });

  it("normalizes ids: trims, drops duplicates, keeps order", async () => {
    relay.events = [
      curationEvent({
        models: [" a ", "b", "a", "c"],
        groups: [{ name: " Best ", models: ["b", "b"] }],
      }),
    ];
    const { manager } = await open();
    expect(await manager.fetchImageModelCuration(true)).toEqual({
      models: ["a", "b", "c"],
      groups: [{ name: "Best", models: ["b"] }],
    });
  });

  it("returns the cached snapshot without querying relays again", async () => {
    relay.events = [curationEvent(curation)];
    const { manager } = await open();
    expect(await manager.fetchImageModelCuration(true)).toEqual(curation);

    const before = relay.filters.length;
    expect(await manager.fetchImageModelCuration(false)).toEqual(curation);
    expect(relay.filters.length).toBe(before);
  });

  it("persists the snapshot across a sharded-adapter restart", async () => {
    relay.events = [curationEvent(curation)];
    const driver = createMemoryDriver();
    const first = await open({ sharded: true, driver });
    expect(await first.manager.fetchImageModelCuration(true)).toEqual(curation);
    await flush();

    const second = await open({ sharded: true, driver });
    relay.filters = [];
    expect(await second.manager.fetchImageModelCuration(false)).toEqual(curation);
    expect(relay.filters.filter(f => f.kinds.includes(38423))).toEqual([]);
  });

  it("refreshNostrEvents fetches the image curation filter", async () => {
    relay.events = [curationEvent(curation)];
    const { manager } = await open();
    await manager.refreshNostrEvents();
    const filters = relay.filters.filter(f => (f["#d"] ?? []).includes("routstr-image-models"));
    expect(filters).toEqual([
      { kinds: [38423], "#d": ["routstr-image-models"], authors: [imageAuthorPubkey] },
    ]);
    // Stored by the refresh pass, so a forced read finds it without another query.
    const before = relay.filters.length;
    expect(await manager.fetchImageModelCuration(false)).toEqual(curation);
    expect(relay.filters.length).toBe(before);
  });
});
