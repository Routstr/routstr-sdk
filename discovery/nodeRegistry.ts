/**
 * Provider node registry: npub -> endpoints.
 *
 * The registry is the identity map the rest of the SDK resolves URLs through.
 * It is built from signed kind-38421 announcements (authoritative for a node's
 * endpoint set), the HTTP provider directory (`pubkey`), and `/v1/info`
 * (`npub`), and it is persisted so a warm start can resolve a node before any
 * relay answers.
 *
 * Domain changes are modelled as a *retirement*: when a node's newest
 * announcement no longer lists an endpoint, that endpoint moves to
 * `retiredUrls`. State keyed by the node's npub is unaffected; state that was
 * materialised under the old URL (disabled lists, api keys) can still be
 * mapped forward because the old URL stays associated with the node.
 */

import {
  isOnionUrl,
  normalizeProviderUrl,
} from "../utils/torUtils";
import { SDK_STORAGE_KEYS } from "../storage/keys";
import type { StorageDriver } from "../storage/types";
import {
  nodeIdentityKey,
  nodeNpubFromPubkey,
  nodePubkeyFromNpub,
  normalizeNodeNpub,
  urlIdentityKey,
  type NodeNpub,
  type NodePubkey,
  type ProviderIdentityKey,
} from "../core/nodeIdentity";

/** Persisted identity record for one Routstr node. */
export interface ProviderNodeRecord {
  /** Canonical identity: bech32 npub. */
  npub: NodeNpub;
  /** Same key in hex, for kind-38425 review lookups. */
  pubkey: NodePubkey;
  /** Endpoints the node currently advertises, in announcement order. */
  urls: string[];
  /**
   * Endpoints this node used before. Kept so state materialised under an old
   * URL (a disabled flag, an API key) can still be mapped to the node after a
   * domain change.
   */
  retiredUrls: string[];
  /** Display name from the announcement/directory, when published. */
  name?: string;
  /**
   * True when the record comes from the node's own signed kind-38421
   * announcement. A trusted record's endpoint set is never modified by
   * secondary evidence: an expired domain must not be able to resurrect
   * itself by relaying a stale directory entry.
   */
  trusted: boolean;
  /** Unix seconds of the newest announcement this record reflects. */
  updatedAt: number;
}

/** One registry write. */
export interface ProviderNodeUpdate {
  /** Accepts npub or hex. At least one of npub/pubkey is required. */
  npub?: string | null;
  pubkey?: string | null;
  urls?: string[];
  name?: string;
  /** Unix seconds; defaults to now. */
  updatedAt?: number;
  /**
   * Evidence source.
   *
   * - `announcement`: the node's signed kind-38421 event. Authoritative and
   *   trusted: `urls` replaces the endpoint set and dropped URLs retire.
   * - `directory`: the HTTP provider directory, which mirrors announcements
   *   over TLS. It can seed a node the SDK has not heard from and can move a
   *   directory-only node, but it never overrides a signed announcement.
   *
   * Unsigned per-node responses (`/v1/info`) are deliberately not a source: a
   * domain that lapses can be taken over, and an unsigned `npub` field there
   * would let the new owner claim the node's identity and receive its keys.
   */
  source?: "announcement" | "directory";
  /** @deprecated Use `source: "announcement"`. */
  authoritative?: boolean;
}

export interface ResolvedProviderIdentity {
  /** Node npub when the URL is unambiguously owned by one node. */
  npub: NodeNpub | null;
  /** Stable state key: `node:<npub>` or `url:<normalized base url>`. */
  key: ProviderIdentityKey;
  /** Normalised URL that was resolved. */
  baseUrl: string;
  /** Node's current endpoint usable in the requested transport, if any. */
  currentUrl?: string;
  /** Current endpoint, else the node's most recent retired one. */
  lastKnownUrl?: string;
  /**
   * True when more than one node claims the URL as a current endpoint. The
   * resolver then refuses to pick one: merging two operators' state would be
   * worse than treating the URL as its own identity.
   */
  ambiguous: boolean;
}

/**
 * Registry keys must match the endpoints discovery hands to the HTTP layer:
 * the shared normaliser adds a scheme (http for onion, https otherwise) and a
 * trailing slash.
 */
const normalizeEndpoint = (url: string): string =>
  normalizeProviderUrl(url, isOnionUrl(url)) ?? "";

const normalizeUrls = (urls: Iterable<string> | undefined): string[] => {
  const seen = new Set<string>();
  for (const raw of urls ?? []) {
    if (typeof raw !== "string") continue;
    const normalized = normalizeEndpoint(raw);
    if (!normalized) continue;
    seen.add(normalized);
  }
  return [...seen];
};

const transportMatches = (url: string, torMode: boolean): boolean =>
  torMode ? isOnionUrl(url) : !isOnionUrl(url);

/** Keep the retired list bounded; only recent moves can still hold state. */
const MAX_RETIRED_URLS = 10;

const sortRecords = (
  records: Iterable<ProviderNodeRecord>
): ProviderNodeRecord[] =>
  [...records].sort((a, b) => a.npub.localeCompare(b.npub));

/**
 * In-memory view over a set of node records. Pure: no storage, no clock other
 * than what callers pass in. The persisted registry and ModelManager both use
 * this so resolution rules live in one place.
 */
export class ProviderNodeIndex {
  private readonly records = new Map<NodeNpub, ProviderNodeRecord>();

  constructor(records?: Iterable<ProviderNodeRecord> | Record<string, ProviderNodeRecord>) {
    const list = Array.isArray(records)
      ? records
      : Object.values(records ?? {});
    for (const record of list) {
      const normalized = sanitizeProviderNodeRecord(record);
      if (normalized) this.records.set(normalized.npub, normalized);
    }
  }

  has(npub: string): boolean {
    const normalized = normalizeNodeNpub(npub);
    return !!normalized && this.records.has(normalized);
  }

  get(npub: string): ProviderNodeRecord | undefined {
    const normalized = normalizeNodeNpub(npub);
    return normalized ? this.records.get(normalized) : undefined;
  }

  all(): ProviderNodeRecord[] {
    return sortRecords(this.records.values());
  }

  snapshot(): Record<NodeNpub, ProviderNodeRecord> {
    return Object.fromEntries(
      this.all().map((record) => [record.npub, cloneRecord(record)])
    );
  }

  /**
   * Apply one update. Returns true when the stored record changed.
   *
   * A signed announcement replaces the endpoint set and retires what dropped
   * out. The directory can seed or move a node only the directory knows, but
   * never overrides a signed record. An update with no usable URLs is ignored:
   * an announcement without endpoints is not evidence that the node is gone.
   */
  upsert(update: ProviderNodeUpdate): boolean {
    const npub =
      normalizeNodeNpub(update.npub) ??
      normalizeNodeNpub(update.pubkey);
    if (!npub) return false;
    const pubkey = nodePubkeyFromNpub(npub);
    if (!pubkey) return false;

    const incomingUrls = normalizeUrls(update.urls);
    if (incomingUrls.length === 0) return false;

    const existing = this.records.get(npub);
    const updatedAt =
      update.updatedAt ?? Math.floor(Date.now() / 1000);

    if (!existing) {
      const source =
        update.source ?? (update.authoritative ? "announcement" : "directory");
      this.records.set(npub, {
        npub,
        pubkey,
        urls: incomingUrls,
        retiredUrls: [],
        ...(update.name ? { name: update.name } : {}),
        trusted: source === "announcement",
        updatedAt,
      });
      return true;
    }

    const incoming = new Set(incomingUrls);
    const source =
      update.source ?? (update.authoritative ? "announcement" : "directory");
    // Out-of-order announcements must never roll a node back to a domain it
    // has already left. Compare like with like: a directory record's
    // timestamp is a fetch time, not an announcement time, so an old signed
    // announcement still outranks it.
    const stale =
      source === "announcement" &&
      existing.trusted &&
      updatedAt < existing.updatedAt;
    // A signed announcement always wins; the directory may move a node that
    // only the directory knows about.
    const replacesEndpoints =
      !stale && (source === "announcement" || !existing.trusted);
    const nextUrls = replacesEndpoints ? incomingUrls : existing.urls;
    const nextRetired = new Set(existing.retiredUrls);

    if (replacesEndpoints) {
      for (const url of existing.urls) {
        if (!incoming.has(url)) nextRetired.add(url);
      }
    }
    // A URL that is advertised again is current, not retired.
    for (const url of nextUrls) nextRetired.delete(url);

    const next: ProviderNodeRecord = {
      npub,
      pubkey,
      urls: nextUrls,
      retiredUrls: [...nextRetired].slice(-MAX_RETIRED_URLS),
      ...(update.name ?? existing.name ? { name: update.name ?? existing.name } : {}),
      trusted: existing.trusted || (source === "announcement" && !stale),
      updatedAt: Math.max(existing.updatedAt, updatedAt),
    };

    const unchanged =
      sameList(existing.urls, next.urls) &&
      sameList(existing.retiredUrls, next.retiredUrls) &&
      existing.name === next.name &&
      existing.trusted === next.trusted &&
      existing.updatedAt === next.updatedAt;
    if (unchanged) return false;

    this.records.set(npub, next);
    return true;
  }

  /** Node npubs claiming `baseUrl` as a current endpoint. */
  nodesForCurrentUrl(baseUrl: string): NodeNpub[] {
    const normalized = normalizeEndpoint(baseUrl);
    const matches: NodeNpub[] = [];
    for (const record of this.records.values()) {
      if (record.urls.includes(normalized)) matches.push(record.npub);
    }
    return matches;
  }

  /** Node npubs that ever advertised `baseUrl` (current or retired). */
  nodesForUrl(baseUrl: string): NodeNpub[] {
    const normalized = normalizeEndpoint(baseUrl);
    const matches: NodeNpub[] = [];
    for (const record of this.records.values()) {
      if (
        record.urls.includes(normalized) ||
        record.retiredUrls.includes(normalized)
      ) {
        matches.push(record.npub);
      }
    }
    return matches;
  }

  /**
   * Node's endpoint for a transport. Returns undefined when the node has no
   * endpoint usable there: in Tor mode a clearnet-only node is not reachable,
   * and outside Tor an onion-only node is not either.
   */
  currentUrl(npub: string, torMode = false): string | undefined {
    const record = this.get(npub);
    if (!record) return undefined;
    return record.urls.find((url) => transportMatches(url, torMode));
  }

  /** Current endpoint, else the most recent retired endpoint for a transport. */
  lastKnownUrl(npub: string, torMode = false): string | undefined {
    const record = this.get(npub);
    if (!record) return undefined;
    return (
      record.urls.find((url) => transportMatches(url, torMode)) ??
      [...record.retiredUrls]
        .reverse()
        .find((url) => transportMatches(url, torMode))
    );
  }

  /**
   * Resolve a URL to the node that owns it.
   *
   * A URL claimed as *current* by exactly one node belongs to it. If several
   * nodes claim it, resolution refuses (`ambiguous`) rather than merging two
   * operators. A URL only present in one node's retired list still resolves to
   * that node, which is how state written before a domain change is adopted.
   */
  resolve(baseUrl: string, torMode = false): ResolvedProviderIdentity {
    const normalized = normalizeEndpoint(baseUrl);
    const current = this.nodesForCurrentUrl(normalized);
    const candidates =
      current.length > 0 ? current : this.nodesForUrl(normalized);
    // A signed announcement outranks a directory-only claim on the same URL.
    const trusted = candidates.filter((npub) => this.get(npub)?.trusted);
    const unique = [
      ...new Set(trusted.length > 0 ? trusted : candidates),
    ];

    if (unique.length !== 1) {
      return {
        npub: null,
        key: urlIdentityKey(normalized),
        baseUrl: normalized,
        ambiguous: unique.length > 1,
      };
    }

    const npub = unique[0];
    return {
      npub,
      key: nodeIdentityKey(npub),
      baseUrl: normalized,
      currentUrl: this.currentUrl(npub, torMode) ?? normalized,
      lastKnownUrl: this.lastKnownUrl(npub, torMode) ?? normalized,
      ambiguous: false,
    };
  }

  /**
   * The URL to use for a node's state that was written under `baseUrl`: the
   * node's current endpoint when known, otherwise the URL itself. Never
   * returns a retired URL while the node has a current one.
   */
  canonicalUrl(baseUrl: string, torMode = false): string {
    const resolved = this.resolve(baseUrl, torMode);
    return resolved.currentUrl ?? normalizeEndpoint(baseUrl);
  }
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);

const cloneRecord = (record: ProviderNodeRecord): ProviderNodeRecord => ({
  ...record,
  urls: [...record.urls],
  retiredUrls: [...record.retiredUrls],
});

/**
 * Validate a persisted/deserialised record. Returns null for anything that is
 * not a usable node identity; a corrupt record must never become a routing
 * target.
 */
export const sanitizeProviderNodeRecord = (
  value: unknown
): ProviderNodeRecord | null => {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<ProviderNodeRecord>;
  const npub = normalizeNodeNpub(raw.npub) ?? nodeNpubFromPubkey(raw.pubkey);
  const pubkey = nodePubkeyFromNpub(npub);
  if (!npub || !pubkey) return null;

  const urls = normalizeUrls(raw.urls);
  const retiredUrls = normalizeUrls(raw.retiredUrls).filter(
    (url) => !urls.includes(url)
  );
  if (urls.length === 0 && retiredUrls.length === 0) return null;

  return {
    npub,
    pubkey,
    urls,
    retiredUrls,
    ...(typeof raw.name === "string" && raw.name ? { name: raw.name } : {}),
    trusted: raw.trusted === true,
    updatedAt:
      typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
        ? raw.updatedAt
        : 0,
  };
};

/**
 * Driver-backed registry shared by everything that needs identity resolution
 * synchronously (the store's API-key methods, the discovery adapters).
 *
 * One instance per `StorageDriver`, so a store and a sharded discovery adapter
 * over the same driver see the same identity map without either owning it.
 */
export class ProviderNodeRegistry {
  private index = new ProviderNodeIndex();
  /** Resolves once the persisted records are loaded. */
  readonly ready: Promise<void>;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly driver: StorageDriver) {
    this.ready = this.load();
  }

  /**
   * Subscribe to registry changes (a learned npub, a retired endpoint).
   * Listeners run synchronously after the in-memory index is updated, so a
   * subscriber can re-key its own state before the next read.
   */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emitChange(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (error) {
        console.warn("[sdk] provider node registry listener failed:", error);
      }
    }
  }

  private async load(): Promise<void> {
    try {
      const raw = await this.driver.getItem<
        Record<string, ProviderNodeRecord>
      >(SDK_STORAGE_KEYS.PROVIDER_NODES, {});
      this.index = new ProviderNodeIndex(raw);
    } catch {
      // A corrupt or unavailable registry must not block startup; the next
      // bootstrap rebuilds it from Nostr.
      this.index = new ProviderNodeIndex();
    }
  }

  getProviderNodes(): Record<NodeNpub, ProviderNodeRecord> {
    return this.index.snapshot();
  }

  /** Replace the whole registry (ModelManager writes its rebuilt view). */
  setProviderNodes(
    records:
      | Record<string, ProviderNodeRecord>
      | ProviderNodeRecord[]
  ): void {
    this.index = new ProviderNodeIndex(records);
    this.persist();
    this.emitChange();
  }

  /** Merge updates into the registry, retiring URLs of authoritative ones. */
  updateProviderNodes(updates: ProviderNodeUpdate[]): boolean {
    let changed = false;
    for (const update of updates) {
      if (this.index.upsert(update)) changed = true;
    }
    if (changed) {
      this.persist();
      this.emitChange();
    }
    return changed;
  }

  resolve(baseUrl: string, torMode = false): ResolvedProviderIdentity {
    return this.index.resolve(baseUrl, torMode);
  }

  currentUrl(npub: string, torMode = false): string | undefined {
    return this.index.currentUrl(npub, torMode);
  }

  lastKnownUrl(npub: string, torMode = false): string | undefined {
    return this.index.lastKnownUrl(npub, torMode);
  }

  canonicalUrl(baseUrl: string, torMode = false): string {
    return this.index.canonicalUrl(baseUrl, torMode);
  }

  /** Wait for queued writes to reach storage. */
  async flush(): Promise<void> {
    await this.writeChain;
  }

  private persist(): void {
    const snapshot = this.index.snapshot();
    this.writeChain = this.writeChain
      .catch(() => {})
      .then(() =>
        this.driver
          .setItem(SDK_STORAGE_KEYS.PROVIDER_NODES, snapshot)
          .catch((error) => {
            console.warn(
              "[sdk] failed to persist provider node registry:",
              error
            );
          })
      );
  }
}

const registries = new WeakMap<StorageDriver, ProviderNodeRegistry>();

/** Shared registry for a driver. Call `ready` before relying on loaded data. */
export const getProviderNodeRegistry = (
  driver: StorageDriver
): ProviderNodeRegistry => {
  let registry = registries.get(driver);
  if (!registry) {
    registry = new ProviderNodeRegistry(driver);
    registries.set(driver, registry);
  }
  return registry;
};
