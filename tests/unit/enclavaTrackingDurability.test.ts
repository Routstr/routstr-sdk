import { afterEach, describe, expect, it, vi } from "vitest";
import { EventStore } from "applesauce-core";
import { finalizeEvent, getPublicKey, type NostrEvent } from "applesauce-core/helpers";
import { noopLogger } from "../../core/types";
import { ModelManager } from "../../discovery/ModelManager";
import {
  SDK_STORAGE_KEYS,
  createDiscoveryAdapterFromStore,
  createMemoryDriver,
  createSdkStore,
  createShardedDiscoveryAdapter,
} from "../../storage";
import type { StorageDriver } from "../../storage/types";
import { enclavaReleaseContent, nodeTag } from "../fixtures/enclavaAppraisal";

/**
 * A withdrawal can only be attributed to an origin if the client remembers
 * which signed address that origin was following. Losing that memory is worse
 * than useless: pruning then deletes the untagged row that proved the
 * retirement, and a lagging relay can resurrect the version it superseded.
 *
 * Both shipped adapters are therefore exercised over a real backing driver:
 * a successful write must survive a fresh adapter, and a write that fails must
 * be reported so pruning refuses to delete anything it cannot later attribute.
 */

const key = (n: number) => Uint8Array.from({ length: 32 }, (_, i) => i === 31 ? n : 0);
const nodeKey = key(1), reviewerKey = key(2);
const now = Math.floor(Date.now() / 1000);
const origin = "https://enclave.invalid";
const digest = `sha256:${"e".repeat(64)}`;
const releaseSigner = getPublicKey(reviewerKey);
const address = `${getPublicKey(nodeKey)}:node-a`;

const release = () => finalizeEvent({
  kind: 8428, created_at: now, tags: [],
  content: enclavaReleaseContent(`ghcr.io/routstr/core@${digest}`, digest),
}, reviewerKey);

/** A claiming listing and, later, the untagged withdrawal that supersedes it. */
const listing = (created_at: number, advertise: boolean) => finalizeEvent({
  kind: 38421, created_at, content: "",
  tags: [["d", "node-a"], ...(advertise
    ? [["u", origin], nodeTag(origin), ["attestation", "enclava-tee", origin]]
    : [])],
}, nodeKey);

const review = () => finalizeEvent({
  kind: 38425, created_at: now, content: "",
  tags: [["d", getPublicKey(nodeKey)], ["node", getPublicKey(nodeKey)], ["t", "lgtm"]],
}, reviewerKey);

/**
 * Add rows while keeping superseded versions of a replaceable address.
 *
 * The store normally collapses them at add time, but pruning exists precisely
 * to clean up history a real database does retain, so the tests need both the
 * claim and its withdrawal present at once.
 */
function seed(eventStore: EventStore, events: readonly NostrEvent[]): void {
  const keeping = eventStore.keepOldVersions;
  eventStore.keepOldVersions = true;
  try {
    for (const event of events) eventStore.add(event);
  } finally {
    eventStore.keepOldVersions = keeping;
  }
}

type Kind = "store" | "sharded";

/** A driver whose Enclava tracking write can be made to fail. */
function controllableDriver() {
  const driver = createMemoryDriver();
  const state = { failTracking: false };
  return {
    state,
    driver: {
      getItem: driver.getItem.bind(driver),
      removeItem: driver.removeItem.bind(driver),
      async setItem<T>(storageKey: string, value: T): Promise<void> {
        if (state.failTracking && storageKey === SDK_STORAGE_KEYS.ENCLAVA_TRACKED_ADDRESSES) {
          throw new Error("quota exceeded");
        }
        return driver.setItem(storageKey, value);
      },
    } as StorageDriver,
  };
}

/**
 * A fresh adapter over an existing driver — the state a restarted process
 * begins from. Nothing in-memory carries over, so only a real write is visible.
 */
async function openAdapter(kind: Kind, driver: StorageDriver) {
  if (kind === "sharded") {
    return createShardedDiscoveryAdapter({ driver });
  }
  const { store, hydrate } = createSdkStore({ driver });
  await hydrate;
  return createDiscoveryAdapterFromStore(store);
}

async function openManager(
  kind: Kind, driver: StorageDriver, events: NostrEvent[] = [], eventStore = new EventStore(),
) {
  const adapter = await openAdapter(kind, driver);
  seed(eventStore, events);
  const manager = new ModelManager(adapter, {
    eventStore, routstrPubkey: releaseSigner, logger: noopLogger,
  });
  manager.trackEnclavaOrigin(origin);
  return { adapter, eventStore, manager };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(["store", "sharded"] as const)("followed addresses persist through the %s adapter", (kind) => {
  it("survives a fresh adapter over the same driver", async () => {
    const { driver } = controllableDriver();
    const { manager } = await openManager(kind, driver, [listing(now - 100, true), review(), release()]);
    manager.readEnclavaIdentity(origin, releaseSigner);
    await manager.flushEnclavaTrackedAddresses();

    // A new adapter over the same driver: only the write is visible, never the
    // previous instance's memory.
    const reopened = await openAdapter(kind, driver);
    expect(reopened.getEnclavaTrackedAddresses?.()).toEqual({ [origin]: [address] });
  });

  it("keeps the withdrawal attributable after a restart", async () => {
    const { driver } = controllableDriver();
    const listingClaim = listing(now - 100, true);
    const withdrawal = listing(now + 10, false);
    const eventStore = new EventStore();
    const { manager } = await openManager(kind, driver, [listingClaim, review(), release()], eventStore);
    manager.readEnclavaIdentity(origin, releaseSigner);

    eventStore.add(withdrawal);
    await manager.pruneSupersededDiscoveryEvents();
    expect(eventStore.getTimeline({ kinds: [38421] }).map(event => event.id)).toEqual([withdrawal.id]);

    // Restart: the withdrawal row has no `u` tag, so only the persisted map can
    // say which origin it belonged to.
    const restarted = await openManager(kind, driver, [], eventStore);
    await restarted.manager.pruneSupersededDiscoveryEvents();
    expect(restarted.eventStore.getTimeline({ kinds: [38421] }).map(event => event.id))
      .toEqual([withdrawal.id]);

    // A lagging relay re-announces the retired version; it must not come back.
    restarted.eventStore.add(listingClaim);
    expect(() => restarted.manager.readEnclavaIdentity(origin, releaseSigner, "attested"))
      .toThrow(/withdrawn/i);
  });

  it("refuses to prune when a needed tracking write never lands", async () => {
    const { state, driver } = controllableDriver();
    const listingClaim = listing(now - 100, true);
    const withdrawal = listing(now + 10, false);
    const eventStore = new EventStore();
    const { manager } = await openManager(
      kind, driver, [listingClaim, review(), release()], eventStore,
    );
    manager.readEnclavaIdentity(origin, releaseSigner);

    // A second address starts being followed only now, and storage is failing:
    // the map can no longer be confirmed, so nothing may be deleted.
    seed(eventStore, [withdrawal]);
    expect(eventStore.getTimeline({ kinds: [38421] })).toHaveLength(2);
    state.failTracking = true;
    (manager as unknown as { enclavaAdmitted: Map<string, Set<string>> })
      .enclavaAdmitted.get(origin)!.add(`${getPublicKey(nodeKey)}:node-unconfirmed`);

    await expect(manager.pruneSupersededDiscoveryEvents()).resolves.toBe(0);

    // Nothing was deleted: the withdrawal survives, so a restart cannot be
    // handed an orphan no origin can be shown to have published.
    expect(eventStore.getTimeline({ kinds: [38421] }).map(event => event.id).sort())
      .toEqual([listingClaim.id, withdrawal.id].sort());

    // Recovery: once the write lands, pruning is safe again.
    state.failTracking = false;
    await manager.pruneSupersededDiscoveryEvents();
    expect(eventStore.getTimeline({ kinds: [38421] }).map(event => event.id)).toEqual([withdrawal.id]);
  });

  it("prunes normally when the client follows no addresses", async () => {
    const { state, driver } = controllableDriver();
    // Nothing tracked: a failed tracking write cannot have lost anything, so a
    // client that never uses Enclava must not lose ordinary pruning.
    state.failTracking = true;
    const providerA = finalizeEvent({
      kind: 38421, created_at: now - 100, content: "",
      tags: [["d", "plain"], ["u", "https://plain.example"]],
    }, nodeKey);
    const newer = finalizeEvent({
      kind: 38421, created_at: now, content: "",
      tags: [["d", "plain"], ["u", "https://moved.example"]],
    }, nodeKey);
    const { eventStore, manager } = await openManager(kind, driver);
    seed(eventStore, [providerA, newer]);
    expect(eventStore.getTimeline({ kinds: [38421] })).toHaveLength(2);
    await expect(manager.pruneSupersededDiscoveryEvents()).resolves.toBe(1);
    expect(eventStore.getTimeline({ kinds: [38421] }).map(event => event.id)).toEqual([newer.id]);
  });
});

describe("writes land in request order", () => {
  it("a delayed older write cannot overwrite newer durable state", async () => {
    // Two distinct snapshots, A then A+B. A is slow to land; A+B is not. If both
    // were fired at once, A could arrive last and roll storage back to a map the
    // client has already outgrown — while prune, having confirmed A+B, believes
    // the durable copy contains B.
    const base = await openAdapter("store", createMemoryDriver());
    const written: Record<string, string[]>[] = [];
    const gates: Array<() => void> = [];
    const slowFirst = {
      ...base,
      getEnclavaTrackedAddresses: () => base.getEnclavaTrackedAddresses?.() ?? {},
      setEnclavaTrackedAddresses: async (addresses: Record<string, string[]>) => {
        written.push(addresses);
        if (written.length === 1) {
          // Only the first write waits, so A is still in flight when A+B is
          // requested. Serialization must keep A+B behind it.
          await new Promise<void>(resolve => { gates.push(resolve); });
        }
        await base.setEnclavaTrackedAddresses?.(addresses);
      },
    };
    const eventStore = new EventStore();
    const manager = new ModelManager(slowFirst, {
      eventStore, routstrPubkey: releaseSigner, logger: noopLogger,
    });
    manager.trackEnclavaOrigin(origin);

    const admitted = (manager as unknown as { enclavaAdmitted: Map<string, Set<string>> }).enclavaAdmitted;
    admitted.set(origin, new Set([address])); // snapshot A
    const first = (manager as unknown as { persistEnclavaTrackedAddresses(): Promise<boolean> })
      .persistEnclavaTrackedAddresses();
    admitted.get(origin)!.add(`${getPublicKey(nodeKey)}:node-b`); // snapshot A+B
    const second = (manager as unknown as { persistEnclavaTrackedAddresses(): Promise<boolean> })
      .persistEnclavaTrackedAddresses();

    // A is in flight and A+B has not started, so storage still holds neither.
    await Promise.resolve();
    expect(written).toHaveLength(1);
    expect(written[0]![origin]).toEqual([address]);

    for (const open of gates) open();
    await Promise.all([first, second]);

    // The newer snapshot is the last one written, so it is what a restart sees.
    expect(written.at(-1)![origin]).toEqual([address, `${getPublicKey(nodeKey)}:node-b`]);
    expect(base.getEnclavaTrackedAddresses?.()[origin]).toEqual([address, `${getPublicKey(nodeKey)}:node-b`]);
  });
});

describe("a delayed tracking write is awaited, not assumed", () => {
  it("prunes only after the write has actually landed", async () => {
    let release!: () => void;
    const landing = new Promise<void>(resolve => { release = resolve; });
    const base = await openAdapter("store", createMemoryDriver());
    const persisted: Record<string, string[]>[] = [];
    const slow = {
      ...base,
      getEnclavaTrackedAddresses: () => base.getEnclavaTrackedAddresses?.() ?? {},
      setEnclavaTrackedAddresses: async (addresses: Record<string, string[]>) => {
        persisted.push(addresses);
        await landing;
        base.setEnclavaTrackedAddresses?.(addresses);
      },
    };
    const listingClaim = listing(now - 100, true);
    const withdrawal = listing(now + 10, false);
    const eventStore = new EventStore();
    seed(eventStore, [listingClaim, review()]);
    const manager = new ModelManager(slow, {
      eventStore, routstrPubkey: releaseSigner, logger: noopLogger,
    });
    manager.trackEnclavaOrigin(origin);
    manager.readEnclavaIdentity(origin, releaseSigner);
    seed(eventStore, [withdrawal]);

    const pruning = manager.pruneSupersededDiscoveryEvents();
    // The write is still in flight, so the deletion must not have happened yet.
    await Promise.resolve();
    await Promise.resolve();
    expect(eventStore.getTimeline({ kinds: [38421] })).toHaveLength(2);
    expect(persisted.length).toBeGreaterThan(0);

    release();
    await pruning;
    expect(eventStore.getTimeline({ kinds: [38421] }).map(event => event.id)).toEqual([withdrawal.id]);
  });
});
