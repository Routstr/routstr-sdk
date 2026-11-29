/**
 * Node identity: a Routstr node is its npub, not its domain.
 *
 * These tests pin the behaviour a domain change depends on: the node keeps
 * one identity record with the new endpoint, stored wallet keys and
 * enable/disable intent follow the node, and a node that announces two
 * transports is still one node.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { EventStore } from "applesauce-core";
import { finalizeEvent, getPublicKey, npubEncode } from "applesauce-core/helpers";
import type { NostrEvent } from "applesauce-core/helpers";
import { of } from "rxjs";
import { ModelManager } from "../../discovery/ModelManager";
import { ProviderManager } from "../../client/ProviderManager";
import { resolveRequestContext } from "../../client/resolveRequestContext";
import {
  ProviderNodeIndex,
  ProviderNodeRegistry,
  sanitizeProviderNodeRecord,
} from "../../discovery/nodeRegistry";
import {
  createMemoryDriver,
  createSdkStore,
  createDiscoveryAdapterFromStore,
  createStorageAdapterFromStore,
} from "../../storage";
import { nodeIdentityKey } from "../../core/nodeIdentity";

const relay = vi.hoisted(() => ({ events: [] as NostrEvent[] }));
vi.mock("applesauce-relay", () => ({
  RelayPool: class {
    request(_urls: string[], filter: { kinds: number[] }) {
      return of(...relay.events.filter((e) => filter.kinds.includes(e.kind)));
    }
  },
}));

const key = (n: number) =>
  Uint8Array.from({ length: 32 }, (_, i) => (i === 31 ? n : 0));

const reviewer = key(1);
const providerSk = key(2);
const otherProviderSk = key(3);

const providerPubkey = getPublicKey(providerSk);
const providerNpub = npubEncode(providerPubkey);
const otherPubkey = getPublicKey(otherProviderSk);
const otherNpub = npubEncode(otherPubkey);

const OLD_URL = "https://old.example/";
const NEW_URL = "https://new.example/";
const ONION_URL = "http://abcdef.onion/";
const SHARED_URL = "https://shared.example/";

const quiet = {
  log() {},
  warn() {},
  error() {},
  debug() {},
  child() {
    return quiet;
  },
};

const now = () => Math.floor(Date.now() / 1000);

const announcement = (
  urls: string[],
  {
    sk = providerSk,
    createdAt = now(),
  }: { sk?: Uint8Array; createdAt?: number } = {}
): NostrEvent =>
  finalizeEvent(
    {
      kind: 38421,
      created_at: createdAt,
      tags: urls.map((url) => ["u", url]),
      content: "",
    },
    sk
  );

const review = (nodePubkey: string, label = "lgtm"): NostrEvent =>
  finalizeEvent(
    {
      kind: 38425,
      created_at: now(),
      tags: [
        ["d", nodePubkey],
        ["node", nodePubkey],
        ["t", label],
      ],
      content: "",
    },
    reviewer
  );

async function open(driver = createMemoryDriver()) {
  const { store, hydrate } = createSdkStore({ driver });
  await hydrate;
  const adapter = createDiscoveryAdapterFromStore(store);
  const storage = createStorageAdapterFromStore(store);
  const manager = new ModelManager(adapter, {
    eventStore: new EventStore(),
    routstrPubkey: getPublicKey(reviewer),
    logger: quiet as any,
  });
  const providers = new ProviderManager(adapter, store, quiet as any);
  return { driver, store, adapter, storage, manager, providers };
}

afterEach(() => {
  relay.events = [];
});

describe("ProviderNodeIndex", () => {
  it("retires a dropped endpoint when the newest announcement moves the node", () => {
    const index = new ProviderNodeIndex();
    index.upsert({ pubkey: providerPubkey, urls: [OLD_URL], source: "announcement", updatedAt: 1 });
    index.upsert({ pubkey: providerPubkey, urls: [NEW_URL], source: "announcement", updatedAt: 2 });

    const record = index.get(providerNpub)!;
    expect(record.urls).toEqual([NEW_URL]);
    expect(record.retiredUrls).toEqual([OLD_URL]);

    expect(index.currentUrl(providerNpub)).toBe(NEW_URL);
    // The old URL still resolves to the node, which is how state written
    // before the move is adopted instead of orphaned.
    expect(index.resolve(OLD_URL).npub).toBe(providerNpub);
    expect(index.canonicalUrl(OLD_URL)).toBe(NEW_URL);
  });

  it("never lets the directory override a signed announcement", () => {
    const index = new ProviderNodeIndex();
    index.upsert({ pubkey: providerPubkey, urls: [NEW_URL], source: "announcement" });
    // A stale directory entry still listing the old domain must not resurrect
    // it: the signed announcement is authoritative.
    index.upsert({ pubkey: providerPubkey, urls: [OLD_URL], source: "directory" });

    expect(index.get(providerNpub)!.urls).toEqual([NEW_URL]);
    expect(index.get(providerNpub)!.trusted).toBe(true);
    expect(index.currentUrl(providerNpub)).toBe(NEW_URL);
  });

  it("lets the directory seed and move a node only the directory knows", () => {
    const index = new ProviderNodeIndex();
    index.upsert({ pubkey: providerPubkey, urls: [OLD_URL], source: "directory" });
    expect(index.get(providerNpub)!.trusted).toBe(false);
    expect(index.currentUrl(providerNpub)).toBe(OLD_URL);

    index.upsert({ pubkey: providerPubkey, urls: [NEW_URL], source: "directory", updatedAt: now() + 10 });
    expect(index.get(providerNpub)!.urls).toEqual([NEW_URL]);
    expect(index.get(providerNpub)!.retiredUrls).toEqual([OLD_URL]);
  });

  it("lets a signed announcement replace a newer directory record", () => {
    const index = new ProviderNodeIndex();
    // Directory fetch time is "now", the announcement is a week old; the
    // signed event still wins.
    index.upsert({ pubkey: providerPubkey, urls: [OLD_URL], source: "directory", updatedAt: now() });
    index.upsert({
      pubkey: providerPubkey,
      urls: [NEW_URL],
      source: "announcement",
      updatedAt: now() - 7 * 24 * 60 * 60,
    });

    expect(index.get(providerNpub)!.urls).toEqual([NEW_URL]);
    expect(index.get(providerNpub)!.trusted).toBe(true);
  });

  it("ignores an older announcement after a newer one", () => {
    const index = new ProviderNodeIndex();
    index.upsert({ pubkey: providerPubkey, urls: [NEW_URL], source: "announcement", updatedAt: 200 });
    index.upsert({ pubkey: providerPubkey, urls: [OLD_URL], source: "announcement", updatedAt: 100 });

    expect(index.get(providerNpub)!.urls).toEqual([NEW_URL]);
    expect(index.get(providerNpub)!.retiredUrls).toEqual([]);
  });

  it("keeps one identity for a node that advertises both transports", () => {
    const index = new ProviderNodeIndex();
    index.upsert({
      pubkey: providerPubkey,
      urls: [NEW_URL, ONION_URL],
      authoritative: true,
    });

    expect(index.currentUrl(providerNpub, false)).toBe(NEW_URL);
    expect(index.currentUrl(providerNpub, true)).toBe(ONION_URL);
    expect(index.currentUrl(providerNpub, true)).not.toBe(NEW_URL);
  });

  it("refuses to pick a node when two claim the same current URL", () => {
    const index = new ProviderNodeIndex();
    index.upsert({ pubkey: providerPubkey, urls: [SHARED_URL], source: "announcement" });
    index.upsert({ pubkey: otherPubkey, urls: [SHARED_URL], source: "announcement" });

    const resolved = index.resolve(SHARED_URL);
    expect(resolved.ambiguous).toBe(true);
    expect(resolved.npub).toBeNull();
    expect(resolved.key).toBe("url:https://shared.example/");
  });

  it("drops corrupt persisted records instead of routing to them", () => {
    expect(sanitizeProviderNodeRecord(null)).toBeNull();
    expect(sanitizeProviderNodeRecord({ npub: "npub1bad" })).toBeNull();
    expect(
      sanitizeProviderNodeRecord({
        pubkey: providerPubkey,
        urls: [],
        retiredUrls: [],
      })
    ).toBeNull();
    expect(
      sanitizeProviderNodeRecord({
        pubkey: providerPubkey,
        urls: [OLD_URL, OLD_URL],
      })!.urls
    ).toEqual([OLD_URL]);
  });
});

describe("provider node identity persistence", () => {
  it("reloads records from the driver", async () => {
    const driver = createMemoryDriver();
    const first = new ProviderNodeRegistry(driver);
    await first.ready;
    first.updateProviderNodes([
      { pubkey: providerPubkey, urls: [NEW_URL], source: "announcement" },
    ]);
    await first.flush();

    const reloaded = new ProviderNodeRegistry(driver);
    await reloaded.ready;
    expect(reloaded.resolve(NEW_URL).npub).toBe(providerNpub);
    expect(reloaded.currentUrl(providerNpub)).toBe(NEW_URL);
  });
});

describe("domain change", () => {
  it("moves the node's API key and balance to the new domain", async () => {
    relay.events = [
      announcement([OLD_URL], { createdAt: now() - 60 }),
      review(providerPubkey),
    ];
    const { adapter, storage, manager } = await open();
    await manager.bootstrapProviders(false, true);

    expect(adapter.resolveProviderIdentity!(OLD_URL).npub).toBe(providerNpub);

    storage.setApiKey(OLD_URL, "sk-node-wallet");
    storage.updateApiKeyBalance(OLD_URL, 42, 5);
    expect(storage.getApiKey(OLD_URL)).toMatchObject({
      baseUrl: OLD_URL,
      key: "sk-node-wallet",
      npub: providerNpub,
    });

    // The node re-announces itself on a new domain.
    relay.events = [
      announcement([NEW_URL], { createdAt: now() }),
      review(providerPubkey),
    ];
    await manager.bootstrapProviders(false, true);

    const moved = storage.getApiKey(NEW_URL);
    expect(moved).toMatchObject({
      baseUrl: NEW_URL,
      key: "sk-node-wallet",
      balance: 42,
      reserved: 5,
      npub: providerNpub,
    });
    // Asking by the retired URL resolves to the same node and reports the
    // current transport, so a stale caller cannot send traffic to a dead host.
    expect(storage.getApiKey(OLD_URL)?.baseUrl).toBe(NEW_URL);
    expect(storage.getAllApiKeys()).toHaveLength(1);
    expect(storage.getAllApiKeys()[0].baseUrl).toBe(NEW_URL);
  });

  it("keeps a user's disable decision across the move", async () => {
    relay.events = [
      announcement([OLD_URL], { createdAt: now() - 60 }),
      review(providerPubkey),
    ];
    const { adapter, manager } = await open();
    await manager.bootstrapProviders(false, true);

    adapter.setManuallyDisabledProviders!([OLD_URL]);
    expect(adapter.isProviderDisabled!(OLD_URL)).toBe(true);

    relay.events = [
      announcement([NEW_URL], { createdAt: now() }),
      review(providerPubkey),
    ];
    await manager.bootstrapProviders(false, true);

    expect(adapter.isProviderDisabled!(NEW_URL)).toBe(true);
    expect(adapter.getDisabledProviders()).toContain(NEW_URL);
    expect(adapter.getDisabledProviders()).not.toContain(OLD_URL);
  });

  it("keeps a user's enable override across the move", async () => {
    relay.events = [
      announcement([OLD_URL], { createdAt: now() - 60 }),
      review(providerPubkey),
    ];
    const { adapter, manager } = await open();
    await manager.bootstrapProviders(false, true);
    adapter.setManuallyEnabledProviders!([OLD_URL]);

    relay.events = [
      announcement([NEW_URL], { createdAt: now() }),
      review(providerPubkey),
    ];
    await manager.bootstrapProviders(false, true);

    expect(adapter.isProviderManuallyEnabled!(NEW_URL)).toBe(true);
  });

  it("does not rank the retired endpoint and ranks the new one", async () => {
    relay.events = [
      announcement([OLD_URL], { createdAt: now() - 60 }),
      review(providerPubkey),
    ];
    const { adapter, manager, providers } = await open();
    await manager.bootstrapProviders(false, true);

    const model = {
      id: "model",
      name: "model",
      sats_pricing: { prompt: 1, completion: 1 },
    } as any;
    adapter.setCachedModels({ [OLD_URL]: [model], [NEW_URL]: [model] });

    relay.events = [
      announcement([NEW_URL], { createdAt: now() }),
      review(providerPubkey),
    ];
    await manager.bootstrapProviders(false, true);

    // The retired endpoint's cache is dropped, so the dead domain is never
    // ranked; the node's new endpoint still is.
    expect(adapter.getCachedModels()[OLD_URL]).toBeUndefined();
    const ranking = providers.getProviderPriceRankingForModel("model");
    expect(ranking.map((entry) => entry.baseUrl)).toEqual([NEW_URL]);
  });

  it("follows the node when a caller forces the retired domain", async () => {
    relay.events = [
      announcement([OLD_URL], { createdAt: now() - 60 }),
      review(providerPubkey),
    ];
    const { adapter, manager, providers, storage } = await open();
    await manager.bootstrapProviders(false, true);

    relay.events = [
      announcement([NEW_URL], { createdAt: now() }),
      review(providerPubkey),
    ];
    await manager.bootstrapProviders(false, true);

    const model = {
      id: "model",
      name: "model",
      sats_pricing: { prompt: 1, completion: 1 },
    } as any;
    adapter.setCachedModels({ [NEW_URL]: [model] });

    const route = await resolveRequestContext({
      modelId: "model",
      forcedProvider: OLD_URL,
      modelManager: manager,
      providerManager: providers,
      discoveryAdapter: adapter,
      storageAdapter: storage,
      logger: quiet as any,
      walletAdapter: {
        getBalances: async () => ({}),
        getMintUnits: () => ({}),
        getActiveMintUrl: () => "https://mint.example",
        sendToken: async () => {
          throw new Error("must not spend");
        },
        receiveToken: async () => {
          throw new Error("must not receive");
        },
      },
    });

    expect(route.baseUrl).toBe(NEW_URL);
    expect(route.selectedModel.id).toBe("model");
  });

  it("moves an explicitly configured retired URL to the current endpoint", async () => {
    relay.events = [
      announcement([OLD_URL], { createdAt: now() - 60 }),
      review(providerPubkey),
    ];
    const { adapter, manager } = await open();
    await manager.bootstrapProviders(false, true);

    relay.events = [
      announcement([NEW_URL], { createdAt: now() }),
      review(providerPubkey),
    ];
    await manager.bootstrapProviders(false, true);

    const configured = new ModelManager(adapter, {
      eventStore: new EventStore(),
      includeProviderUrls: [OLD_URL],
      routstrPubkey: getPublicKey(reviewer),
      logger: quiet as any,
    });
    const urls = await configured.bootstrapProviders(false, true);
    expect(urls).toEqual([NEW_URL]);
    expect(urls).not.toContain(OLD_URL);
  });

  it("keeps the requested transport when reporting a node's endpoint", async () => {
    relay.events = [
      announcement([OLD_URL, ONION_URL], { createdAt: now() - 60 }),
      review(providerPubkey),
    ];
    const { adapter, storage, manager } = await open();
    await manager.bootstrapProviders(false, true);

    // The wallet key belongs to the node, not to one transport.
    storage.setApiKey(OLD_URL, "sk-node-wallet");
    expect(storage.getApiKey(ONION_URL)?.baseUrl).toBe(ONION_URL);
    expect(storage.getApiKey(OLD_URL)?.baseUrl).toBe(OLD_URL);

    // Both transports move to a new pair of endpoints.
    const NEW_ONION = "http://newabcdef.onion/";
    relay.events = [
      announcement([NEW_URL, NEW_ONION], { createdAt: now() }),
      review(providerPubkey),
    ];
    await manager.bootstrapProviders(false, true);

    expect(storage.getApiKey(NEW_URL)?.baseUrl).toBe(NEW_URL);
    expect(storage.getApiKey(NEW_ONION)?.baseUrl).toBe(NEW_ONION);
    expect(storage.getApiKey(OLD_URL)?.baseUrl).toBe(NEW_URL);
    expect(storage.getApiKey(ONION_URL)?.baseUrl).toBe(NEW_ONION);
    expect(adapter.getProviderNodes!()[providerNpub].retiredUrls.sort()).toEqual(
      [OLD_URL, ONION_URL].sort()
    );
  });

  it("exposes the node record and current endpoints", async () => {
    relay.events = [announcement([NEW_URL, ONION_URL]), review(providerPubkey)];
    const { manager } = await open();
    await manager.bootstrapProviders(false, true);

    const nodes = manager.getProviderNodes();
    expect(nodes[providerNpub].urls.sort()).toEqual([NEW_URL, ONION_URL].sort());
    expect(manager.resolveProviderIdentity(NEW_URL).npub).toBe(providerNpub);
    expect(manager.getNodeUrl(providerNpub)).toBe(NEW_URL);
    expect(manager.getNodeUrl(providerNpub, { torMode: true })).toBe(ONION_URL);
  });
});

describe("identity adoption without an announcement", () => {
  it("adopts a directory-seeded node's URL-configured key", async () => {
    const { adapter, storage } = await open();
    const url = "https://manual.example/";
    storage.setApiKey(url, "sk-manual");
    expect(storage.getApiKey(url)?.npub).toBeUndefined();

    // The provider directory mirrors the node's signed announcement over TLS.
    adapter.updateProviderNodes!([
      { pubkey: providerPubkey, urls: [url], source: "directory" },
    ]);

    expect(storage.getApiKey(url)).toMatchObject({
      npub: providerNpub,
      key: "sk-manual",
    });

    // A later directory refresh that moves the node carries the key along.
    adapter.updateProviderNodes!([
      {
        pubkey: providerPubkey,
        urls: [NEW_URL],
        source: "directory",
        updatedAt: now() + 10,
      },
    ]);
    expect(storage.getApiKey(NEW_URL)?.key).toBe("sk-manual");
    expect(storage.getApiKey(NEW_URL)?.baseUrl).toBe(NEW_URL);
  });

  it("does not trust an unsigned /v1/info npub claim", async () => {
    // A lapsed domain can be taken over; its unsigned /v1/info must not be
    // able to claim the node's identity (and with it the node's API key).
    const { adapter, storage } = await open();
    const url = "https://squatted.example/";
    storage.setApiKey(url, "sk-legit");

    expect(adapter.resolveProviderIdentity!(url).npub).toBeNull();
    expect(storage.getApiKey(url)?.npub).toBeUndefined();
  });

  it("falls back to URL identity for adapters without a registry", async () => {
    const { adapter } = await open();
    const url = "https://unknown.example/";
    const resolved = adapter.resolveProviderIdentity!(url);
    expect(resolved.npub).toBeNull();
    expect(resolved.key).toBe("url:https://unknown.example/");
  });
});

describe("ModelManager review sync uses the registry", () => {
  it("enables a node at its new domain because reviews are keyed by npub", async () => {
    relay.events = [
      announcement([OLD_URL], { createdAt: now() - 60 }),
      review(providerPubkey),
    ];
    const { adapter, manager } = await open();
    await manager.bootstrapProviders(false, true);
    expect(adapter.getDisabledProviders()).toEqual([]);

    relay.events = [
      announcement([NEW_URL], { createdAt: now() }),
      review(providerPubkey),
    ];
    await manager.bootstrapProviders(false, true);
    expect(adapter.getDisabledProviders()).toEqual([]);
    expect(adapter.resolveProviderIdentity!(NEW_URL).npub).toBe(providerNpub);
  });

  it("keeps two nodes distinct when their reviews differ", async () => {
    relay.events = [
      announcement([OLD_URL], { sk: providerSk }),
      announcement([SHARED_URL], { sk: otherProviderSk }),
      review(providerPubkey, "lgtm"),
      review(otherPubkey, "avoid"),
    ];
    const { adapter, manager } = await open();
    await manager.bootstrapProviders(false, true);

    expect(adapter.resolveProviderIdentity!(OLD_URL).npub).toBe(providerNpub);
    expect(adapter.resolveProviderIdentity!(SHARED_URL).npub).toBe(otherNpub);
    expect(adapter.getDisabledProviders()).toContain(SHARED_URL);
    expect(adapter.getDisabledProviders()).not.toContain(OLD_URL);
  });
});
