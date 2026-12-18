/**
 * What a relay query actually established.
 *
 * Relays are independent sources: one of them answering is an answer, even
 * while a slower one is still open. The merged stream, by contrast, only
 * resolves on the slowest relay, so keying evidence off "did the stream
 * settle" let a single hung relay turn received events into a timeout. These
 * tests pin the three outcomes apart:
 *
 *   live-evidence  a matching event arrived, whatever the rest of the relays did
 *   live-empty     the fetch finished with nothing (not proof of absence)
 *   failed         nothing arrived and the fetch never finished (no answer)
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Observable, of } from "rxjs";
import { EventStore } from "applesauce-core";
import { finalizeEvent, getPublicKey, type NostrEvent } from "applesauce-core/helpers";
import { ModelManager, type EnclavaQueryEvidence } from "../../discovery/ModelManager";
import {
  createDiscoveryAdapterFromStore,
  createMemoryDriver,
  createSdkStore,
} from "../../storage";
import { noopLogger } from "../../core/types";

const relay = vi.hoisted(() => ({
  stream: null as null | (() => Observable<NostrEvent>),
}));

vi.mock("applesauce-relay", () => ({
  RelayPool: class {
    request() {
      return relay.stream!();
    }
  },
}));

const key = (n: number) => Uint8Array.from({ length: 32 }, (_, i) => (i === 31 ? n : 0));
const nodeKey = key(1);
const now = Math.floor(Date.now() / 1000);
const origin = "https://enclave.invalid";

const listing = () => finalizeEvent({
  kind: 38421,
  created_at: now - 100,
  content: "",
  tags: [["d", "node-a"], ["u", origin], ["attestation", "enclava-tee", origin]],
}, nodeKey);

const filter = { kinds: [38421], authors: [getPublicKey(nodeKey)] };

async function openManager() {
  const { store, hydrate } = createSdkStore({ driver: createMemoryDriver() });
  await hydrate;
  const discovery = createDiscoveryAdapterFromStore(store);
  discovery.setBaseUrlsList([`${origin}/`]);
  // No persistent event store: the query cache and the events live in memory,
  // so each test starts from a cold, empty view without touching disk.
  const manager = new ModelManager(discovery, {
    eventStore: new EventStore(),
    nostrRelays: ["wss://one.invalid"],
    logger: noopLogger,
  });
  return manager;
}

async function collect(manager: ModelManager, evidence: EnclavaQueryEvidence[]) {
  const pending = manager.getNostrEvents(
    filter, true, undefined, undefined, [], undefined,
    (value) => { evidence.push(value); },
  );
  // The query budget is five seconds; a stream that never completes only ends
  // when that timer fires, so drive it instead of waiting for it.
  await vi.advanceTimersByTimeAsync(5000);
  return pending;
}

beforeEach(() => {
  // Every case drives the query budget rather than waiting it out.
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  relay.stream = null;
});

describe("relay query evidence", () => {
  it("counts an event one relay returned as evidence while another relay is mute", async () => {
    const event = listing();
    // Two relays: one answers immediately, one never finishes. The merged
    // stream therefore never completes inside the budget.
    relay.stream = () => new Observable(subscriber => { subscriber.next(event); });

    const manager = await openManager();
    const evidence: EnclavaQueryEvidence[] = [];
    const events = await collect(manager, evidence);

    expect(evidence).toEqual(["live-evidence"]);
    expect(events.map(e => e.id)).toEqual([event.id]);
  });

  it("reports failure only when nothing arrived and the fetch never finished", async () => {
    relay.stream = () => new Observable(() => {});

    const manager = await openManager();
    const evidence: EnclavaQueryEvidence[] = [];
    const events = await collect(manager, evidence);

    expect(evidence).toEqual(["failed"]);
    expect(events).toEqual([]);
  });

  it("reports an empty answer when the fetch finished with nothing", async () => {
    relay.stream = () => of();

    const manager = await openManager();
    const evidence: EnclavaQueryEvidence[] = [];
    const events = await collect(manager, evidence);

    expect(evidence).toEqual(["live-empty"]);
    expect(events).toEqual([]);
  });

  it("does not renew the query cache for a fetch that answered with nothing", async () => {
    relay.stream = () => of();

    const manager = await openManager();
    await collect(manager, []);
    const queries = vi.fn(relay.stream!);
    relay.stream = queries;

    // An empty answer is not evidence of absence, so the next read goes live
    // again rather than reporting `cache-valid` for a query nobody answered.
    await collect(manager, []);
    expect(queries).toHaveBeenCalled();
  });

  it("reports a fresh cache entry without touching the relay", async () => {
    const event = listing();
    relay.stream = () => of(event);

    const manager = await openManager();
    const first: EnclavaQueryEvidence[] = [];
    await collect(manager, first);
    expect(first).toEqual(["live-evidence"]);

    const queries = vi.fn(relay.stream!);
    relay.stream = queries;
    const second: EnclavaQueryEvidence[] = [];
    const events = await manager.getNostrEvents(
      filter, false, undefined, undefined, [], undefined,
      (value) => { second.push(value); },
    );

    expect(second).toEqual(["cache-valid"]);
    expect(events.map(e => e.id)).toEqual([event.id]);
    expect(queries).not.toHaveBeenCalled();
  });
});
