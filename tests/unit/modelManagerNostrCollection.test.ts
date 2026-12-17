/**
 * Unit tests: Nostr event collection in ModelManager
 *
 * Queries must finish as soon as every relay has sent EOSE (the stream
 * completes) instead of always waiting out the full timeout, keep the
 * timeout as a backstop for relays that never finish, unsubscribe when
 * done, dedupe events repeated across relays, and report live bootstrap
 * progress via BootstrapOptions.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { Observable, of, merge, NEVER, Subject } from "rxjs";
import { EventStore } from "applesauce-core";
import type { NostrEvent } from "applesauce-core/helpers";
import { ModelManager } from "../../discovery/ModelManager";
import type { DiscoveryAdapter } from "../../discovery/interfaces";
import type { Model, SdkLogger } from "../../core/types";

const PROVIDER_A_URL = "https://provider-a.example.com";
const PROVIDER_B_URL = "https://provider-b.example.com";
const NORMALIZED_A = `${PROVIDER_A_URL}/`;
const NORMALIZED_B = `${PROVIDER_B_URL}/`;

const { relayStream } = vi.hoisted(() => ({
  relayStream: {
    current: null as null | ((filter?: unknown) => unknown),
  },
}));

// These tests exercise collection mechanics (EOSE, timeout, dedupe) with
// synthetic pubkeys/signatures, so bypass cryptographic verification here.
// Trust-gate behavior with real signatures is covered by
// modelManagerEventTrust.test.ts.
vi.mock("applesauce-core/helpers", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("applesauce-core/helpers")>();
  return { ...actual, verifyEvent: () => true };
});

vi.mock("applesauce-relay", () => ({
  RelayPool: class {
    request(_relays: unknown, filter: unknown) {
      return relayStream.current!(filter);
    }
  },
}));

const silentLogger: SdkLogger = {
  log: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  child: () => silentLogger,
};

const makeProviderEvent = (
  id: string,
  pubkey: string,
  urls: string[]
): NostrEvent => ({
  id,
  pubkey,
  created_at: Math.floor(Date.now() / 1000),
  kind: 38421,
  tags: urls.map((url) => ["u", url]),
  content: "",
  sig: "mock-sig",
});

function makeAdapter(): DiscoveryAdapter {
  let cachedModels: Record<string, Model[]> = {};
  const lastUpdate = new Map<string, number>();
  let baseUrls: string[] = [];
  let mappings: import("../../core/modelMappings").ModelIdMappings | null = null;
  let mappingEvent: NostrEvent | null = null;
  return {
    getModelPathWhitelist: () => null,
    setModelPathWhitelist: () => {},
    getModelPathWhitelistEvent: () => null,
    setModelPathWhitelistEvent: () => {},
    getModelIdMappings: () => mappings,
    setModelIdMappings: value => { mappings = value; },
    getModelIdMappingsEvent: () => mappingEvent,
    setModelIdMappingsEvent: value => { mappingEvent = value; },
    getCachedModels: () => cachedModels,
    setCachedModels: (models) => {
      cachedModels = models;
    },
    getCachedMints: () => ({}),
    setCachedMints: () => {},
    getCachedProviderInfo: () => ({}),
    setCachedProviderInfo: () => {},
    getProviderLastUpdate: (baseUrl) => lastUpdate.get(baseUrl) ?? null,
    setProviderLastUpdate: (baseUrl, timestamp) => {
      lastUpdate.set(baseUrl, timestamp);
    },
    getLastUsedModel: () => null,
    setLastUsedModel: () => {},
    getDisabledProviders: () => [],
    setDisabledProviders: () => {},
    getManuallyDisabledProviders: () => [],
    setManuallyDisabledProviders: () => {},
    getBaseUrlsList: () => baseUrls,
    getBaseUrlsLastUpdate: () => null,
    setBaseUrlsList: (urls) => {
      baseUrls = urls;
    },
    setBaseUrlsLastUpdate: () => {},
    getRoutstr21Models: () => [],
    setRoutstr21Models: () => {},
    getRoutstr21ModelsLastUpdate: () => null,
    setRoutstr21ModelsLastUpdate: () => {},
  };
}

describe("ModelManager Nostr collection", () => {
  afterEach(() => {
    vi.useRealTimers();
    relayStream.current = null;
  });

  it("starts whitelist after mappings and applies review policy only after all queries", async () => {
    vi.useFakeTimers();
    const streams: Array<{
      filter: { kinds: number[]; "#d"?: string[] };
      stream: Subject<NostrEvent>;
    }> = [];
    relayStream.current = (filter: unknown) => {
      const stream = new Subject<NostrEvent>();
      streams.push({ filter: filter as { kinds: number[]; "#d"?: string[] }, stream });
      return stream;
    };
    const manager = new ModelManager(makeAdapter(), {
      logger: silentLogger, eventStore: new EventStore(),
    });
    const prune = vi.spyOn(manager, "pruneSupersededDiscoveryEvents").mockResolvedValue(0);
    const policy = vi.spyOn(manager, "syncReviewedProvidersFromNostr").mockResolvedValue([]);
    const refresh = manager.refreshNostrEvents();
    await vi.advanceTimersByTimeAsync(0);
    expect(streams.map(({ filter }) => filter.kinds[0]).sort()).toEqual([
      38421, 38423, 38423, 38425, 38426,
    ]);
    // Two distinct kind-38423 addresses: the chat catalogue and the image curation.
    expect(
      streams
        .filter(({ filter }) => filter.kinds[0] === 38423)
        .map(({ filter }) => filter["#d"]?.[0])
        .sort(),
    ).toEqual(["routstr-21-models", "routstr-image-models"]);
    expect(prune).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
    for (const { filter, stream } of streams) {
      if (filter.kinds[0] !== 38426) stream.complete();
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(policy).not.toHaveBeenCalled();
    streams.find(({ filter }) => filter.kinds[0] === 38426)!.stream.complete();
    await vi.advanceTimersByTimeAsync(0);
    const whitelist = streams.find(({ filter }) => filter.kinds[0] === 38427);
    expect(whitelist).toBeDefined();
    expect(policy).not.toHaveBeenCalled();
    whitelist!.stream.complete();
    await refresh;
    expect(prune).toHaveBeenCalledOnce();
    expect(policy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resolves as soon as every relay finishes, without waiting out the timeout", async () => {
    // Fake timers: if the code still needed its 5s timer the await would hang.
    vi.useFakeTimers();
    relayStream.current = () =>
      of(makeProviderEvent("evt-a", "pk-a", [PROVIDER_A_URL]));

    const manager = new ModelManager(makeAdapter(), { logger: silentLogger });
    const bases = await manager.bootstrapProviders(false, true);
    expect(bases).toEqual([NORMALIZED_A]);
  });

  it("falls back to the timeout and unsubscribes when a relay never finishes", async () => {
    vi.useFakeTimers();
    let teardowns = 0;
    relayStream.current = () =>
      new Observable((subscriber) => {
        merge(
          of(makeProviderEvent("evt-a", "pk-a", [PROVIDER_A_URL])),
          NEVER
        ).subscribe(subscriber);
        return () => {
          teardowns += 1;
        };
      });

    const manager = new ModelManager(makeAdapter(), { logger: silentLogger });
    const promise = manager.bootstrapProviders(false, true);
    // Mappings precede whitelist, so two timeout windows cover the dependency chain.
    await vi.advanceTimersByTimeAsync(10000);
    const bases = await promise;
    expect(bases).toEqual([NORMALIZED_A]);
    expect(teardowns).toBe(5);
  });

  it("does not announce onion providers the clearnet result drops", async () => {
    const mixed = makeProviderEvent("evt-mixed", "pk-a", [
      PROVIDER_A_URL,
      "http://provider.onion",
    ]);
    relayStream.current = () => of(mixed);

    const discovered: string[] = [];
    const manager = new ModelManager(makeAdapter(), { logger: silentLogger });
    const bases = await manager.bootstrapProviders(false, true, {
      onProvider: (baseUrl) => discovered.push(baseUrl),
    });

    expect(discovered).toEqual([NORMALIZED_A]);
    expect(bases).toEqual([NORMALIZED_A]);
  });

  it("does not announce clearnet content providers the Tor result drops", async () => {
    // A content-based event whose provider has no onion_url: Tor mode falls
    // back to the clearnet endpoint, which the final filter then drops.
    const contentEvent: NostrEvent = {
      id: "evt-content",
      pubkey: "pk-a",
      created_at: Math.floor(Date.now() / 1000),
      kind: 38421,
      tags: [],
      content: JSON.stringify([{ endpoint_url: PROVIDER_A_URL }]),
      sig: "mock-sig",
    };
    relayStream.current = () => of(contentEvent);

    const discovered: string[] = [];
    const manager = new ModelManager(makeAdapter(), { logger: silentLogger });
    const bases = await manager.bootstrapProviders(true, true, {
      onProvider: (baseUrl) => discovered.push(baseUrl),
    });

    expect(discovered).toEqual([]);
    expect(bases).toEqual([]);
  });

  it("keeps announced localhost and private-network URLs by default", async () => {
    // A node reachable only inside one home or LAN is a real provider there,
    // so the filter is opt-in and the default behaviour is unchanged.
    const local = [
      "http://localhost:8000",
      "http://127.0.0.1:8000",
      "http://192.168.1.20:8000",
      "http://umbrel:8000",
    ];
    const announced = makeProviderEvent("evt-local-default", "pk-a", [
      PROVIDER_A_URL,
      ...local,
    ]);
    relayStream.current = () => of(announced);

    const discovered: string[] = [];
    const manager = new ModelManager(makeAdapter(), { logger: silentLogger });
    const bases = await manager.bootstrapProviders(false, true, {
      onProvider: (baseUrl) => discovered.push(baseUrl),
    });

    expect(discovered).toEqual([
      NORMALIZED_A,
      "http://localhost:8000/",
      "http://127.0.0.1:8000/",
      "http://192.168.1.20:8000/",
      "http://umbrel:8000/",
    ]);
    expect(bases.sort()).toEqual([...discovered].sort());
  });

  it("drops announced localhost and private-network URLs when filtering is on", async () => {
    const local = [
      "http://localhost:8000",
      "http://127.0.0.1:8000",
      "http://0x7f.1:8000",
      "http://[::1]:8000",
      "http://[::ffff:127.0.0.1]:8000",
      "http://192.168.1.20:8000",
      "http://10.0.0.5",
      "http://172.20.0.2:8000",
      "http://169.254.169.254",
      "http://100.100.1.1",
      "http://[fd12::1]",
      "http://[fe80::1]",
      "http://node.local:8000",
      "http://api.localhost",
      "http://umbrel:8000",
      "http://host.docker.internal:8000",
      "http://router.lan",
      "http://nas.home.arpa",
    ];
    const announced = makeProviderEvent("evt-local", "pk-a", [
      PROVIDER_A_URL,
      ...local,
      "https://172.32.0.1",
    ]);
    relayStream.current = () => of(announced);

    const discovered: string[] = [];
    const manager = new ModelManager(makeAdapter(), {
      logger: silentLogger,
      filterLocalNetworkUrls: true,
      includeProviderUrls: ["http://127.0.0.1:8000"],
    });
    const bases = await manager.bootstrapProviders(false, true, {
      onProvider: (baseUrl) => discovered.push(baseUrl),
    });

    // 127.0.0.1:8000 stays only because the caller included it
    const kept = [NORMALIZED_A, "http://127.0.0.1:8000/", "https://172.32.0.1/"];
    expect(discovered).toEqual(kept);
    expect(bases.sort()).toEqual([...kept].sort());
  });

  it("discovers again instead of serving a saved list that holds a local URL", async () => {
    relayStream.current = () =>
      of(makeProviderEvent("evt-b", "pk-b", [PROVIDER_B_URL]));
    const adapter = makeAdapter();
    adapter.setBaseUrlsList([NORMALIZED_A, "http://127.0.0.1:8000/"]);
    adapter.getBaseUrlsLastUpdate = () => Date.now();

    const manager = new ModelManager(adapter, {
      logger: silentLogger,
      filterLocalNetworkUrls: true,
    });
    const bases = await manager.bootstrapProviders(false, false);

    expect(bases).toEqual([NORMALIZED_B]);
    expect(adapter.getBaseUrlsList()).toEqual([NORMALIZED_B]);
  });

  it("serves a saved list that holds a local URL while filtering is off", async () => {
    // The relays announce a different node; the cache wins, so B never shows up.
    relayStream.current = () =>
      of(makeProviderEvent("evt-b", "pk-b", [PROVIDER_B_URL]));
    const adapter = makeAdapter();
    adapter.setBaseUrlsList([NORMALIZED_A, "http://127.0.0.1:8000/"]);
    adapter.getBaseUrlsLastUpdate = () => Date.now();

    const manager = new ModelManager(adapter, { logger: silentLogger });
    const bases = await manager.bootstrapProviders(false, false);

    expect(bases).toEqual([NORMALIZED_A, "http://127.0.0.1:8000/"]);
    expect(adapter.getBaseUrlsList()).toEqual([
      NORMALIZED_A,
      "http://127.0.0.1:8000/",
    ]);
  });

  it("skips the review query when the adapter cannot store its result", async () => {
    vi.useFakeTimers();
    relayStream.current = (filter) => {
      const kinds = (filter as { kinds?: number[] })?.kinds ?? [];
      // The review query hangs; everything else completes immediately.
      if (kinds.includes(38425)) return merge(of(), NEVER);
      return of(makeProviderEvent("evt-a", "pk-a", [PROVIDER_A_URL]));
    };

    const adapter = makeAdapter();
    delete (adapter as { setDisabledProviders?: unknown }).setDisabledProviders;
    const manager = new ModelManager(adapter, { logger: silentLogger });
    // Resolves without advancing timers only if the review query is skipped.
    const bases = await manager.bootstrapProviders(false, true);
    expect(bases).toEqual([NORMALIZED_A]);
  });

  it("reports live progress and dedupes events repeated across relays", async () => {
    const eventA = makeProviderEvent("evt-a", "pk-a", [PROVIDER_A_URL]);
    const eventB = makeProviderEvent("evt-b", "pk-b", [PROVIDER_B_URL]);
    // The same event arriving from two relays must count once.
    relayStream.current = () => of(eventA, eventA, eventB);

    const counts: number[] = [];
    const discovered: string[] = [];
    const manager = new ModelManager(makeAdapter(), { logger: silentLogger });
    const bases = await manager.bootstrapProviders(false, true, {
      onEventsFound: (count) => counts.push(count),
      onProvider: (baseUrl) => discovered.push(baseUrl),
    });

    expect(counts).toEqual([1, 2]);
    expect(discovered).toEqual([NORMALIZED_A, NORMALIZED_B]);
    expect(bases.sort()).toEqual([NORMALIZED_A, NORMALIZED_B]);
  });
});
