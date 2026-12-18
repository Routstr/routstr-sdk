/**
 * ModelManager class for discovering, fetching, and managing models from providers
 * Core responsibility: fetching models from providers, caching them, and selecting the best option
 * (lowest cost) across multiple providers
 */

import type { Model, SdkLogger } from "../core/types";
import { consoleLogger } from "../core/types";
import { markError, matchesError } from "../core/errorBrand";
import { canonicalIdForModel, MODEL_ID_MAPPINGS, type ModelIdMappings } from "../core/modelMappings";
import {
  canonicalizeModelPathKey,
  isUnpinnedEntry,
  parseModelPathDocument,
  type ModelPathDocument,
  type ModelPathDocumentEntry,
  type ModelPathPolicySource,
  type ModelPathWhitelist,
} from "../core/modelPathWhitelist";
import type { DiscoveryAdapter, ImageModelCuration, ModelPathWhitelistEvents, ProviderInfo } from "./interfaces";
import { withProviderDeadline } from "./providerDeadline";
import { assertCanonicalOrigin, enclavaCoordinateOf, enclavaListingClaims, enclavaStorageAddressOf, ENCLAVA_RELEASE_KIND, verifyEnclavaListing, verifyEnclavaRelease } from "../client/EnclavaRelease";
import {
  classifyProviderFailure,
  diffProviderOutage,
  type ProviderFailure,
  type ProviderOutcome,
} from "./providerOutageReport";
import {
  NoProvidersAvailableError,
  ProviderBootstrapError,
} from "../core/errors";
import { isLocalNetworkUrl } from "../utils/torUtils";
import { RelayPool } from "applesauce-relay";
import { count, lastValueFrom, take, tap, timeout } from "rxjs";
import { EventStore } from "applesauce-core";
import type { IEventDatabase } from "applesauce-core";
import {
  getReplaceableIdentifier,
  isReplaceable,
  verifyEvent,
} from "applesauce-core/helpers";
import type { Filter, NostrEvent } from "applesauce-core/helpers";

type SqliteStatement = {
  run?: (...params: any[]) => unknown;
  get?: (...params: any[]) => any;
};

export type PersistentEventDatabase = IEventDatabase & {
  db?: {
    exec: (sql: string) => void;
    prepare: (sql: string) => SqliteStatement;
  };
  close?: () => void;
};

export type PersistentEventDatabaseFactory = (
  dbPath: string
) => Promise<PersistentEventDatabase> | PersistentEventDatabase;

export const DEFAULT_NOSTR_RELAYS = [
  "wss://relay.damus.io",
  "wss://nos.lol",
  "wss://relay.routstr.com",
];

/**
 * Kind 38425 review labels that enable a provider node by default.
 *
 * `sandbox` and other experimental labels are deliberately NOT in this list:
 * they are opt-in only (see `getUserEnabledReviewLabels`), so a
 * sandbox-labelled node stays disabled until the user explicitly enables that
 * label. Review labels are matched case-insensitively.
 */
export const DEFAULT_ENABLED_REVIEW_LABELS = [
  "trusted",
  "verified",
  "lgtm",
  "lgtm2",
] as const;

/**
 * How an Enclava listing earns admission to the candidate set.
 *
 * - `attested`: a valid signed claim is enough; the live appraisal decides.
 *   The enclave transport (`auto` and `required` modes) always reads this
 *   policy: a missing review label never refuses an origin that publishes a
 *   claim.
 * - `reviewed`: a positive review label (or an explicit manual enable) is also
 *   required. This stays the default of the manager's read methods for callers
 *   that want the review-gated view; the transport does not use it.
 */
export type EnclavaAdmissionPolicy = "attested" | "reviewed";

/** Kind 38425 review labels that mark a provider node as unsafe to route to. */
const NEGATIVE_REVIEW_LABELS = new Set([
  "suspicious",
  "avoid",
  "blacklisted",
  "removed",
]);

/** Review labels are compared case-insensitively and trimmed. */
const normalizeReviewLabel = (label: string): string =>
  label.trim().toLowerCase();

/** Normalise, drop empties, and de-duplicate a review label list. */
const normalizeReviewLabels = (labels: string[]): string[] => [
  ...new Set(labels.map(normalizeReviewLabel).filter(Boolean)),
];

/**
 * Latest label per reviewed node, mirroring the review sync: the newest
 * `created_at` wins, tie-broken by event id, and a label applies to every
 * `node` tag on its event. Several review events can cover one node (e.g. an
 * `lgtm` later reversed to `avoid`), so the newest is authoritative.
 */
function latestReviewLabelsByNode(
  events: NostrEvent[]
): Map<string, string> {
  const latestByNode = new Map<string, NostrEvent>();

  for (const event of events) {
    const label = event.tags
      .find((tag) => tag[0] === "t" && typeof tag[1] === "string" && tag[1])
      ?.[1]?.toLowerCase();
    if (!label) continue;

    for (const tag of event.tags) {
      if (tag[0] !== "node" || typeof tag[1] !== "string" || !tag[1]) continue;
      const node = tag[1];
      const previous = latestByNode.get(node);
      if (
        !previous ||
        event.created_at > previous.created_at ||
        (event.created_at === previous.created_at && event.id > previous.id)
      ) {
        latestByNode.set(node, event);
      }
    }
  }

  const labels = new Map<string, string>();
  for (const [node, event] of latestByNode) {
    const label = event.tags
      .find((tag) => tag[0] === "t" && typeof tag[1] === "string" && tag[1])
      ?.[1]?.toLowerCase();
    if (label) labels.set(node, label);
  }
  return labels;
}

// A hanging provider must not hold a fetch pass open indefinitely.
const PROVIDER_FETCH_TIMEOUT_MS = 10_000;

// Backstop for relays that never send EOSE; queries normally finish earlier.
const NOSTR_QUERY_TIMEOUT_MS = 5000;

// Per relay and prime: never skip a saturated timestamp to reach older rows.
const RELEASE_PAGE_SIZE = 50;
const RELEASE_MAX_TIED_PAGE_SIZE = 400;
const RELEASE_MAX_PAGES = 24;
const RELEASE_SCAN_BUDGET_MS = 10_000;

// Drop events with a forged far-future created_at so they can't win "latest".
const MAX_EVENT_FUTURE_DRIFT_SECONDS = 15 * 60;

/** Kinds whose persisted events are discovery evidence. */
const DISCOVERY_KINDS = [38421, 38423, 38425, 38426, 38427];

/**
 * Kinds where the operator's own identity may outrank the configured author.
 *
 * These are the discovery kinds whose content is *client policy* — the
 * whitelist of routes, the id-mapping table — so a local operator can
 * legitimately want a different answer than the advertiser's.
 *
 * Kind 38425 (reviews) is deliberately absent: provider enable/disable already
 * has a first-class local-override mechanism in `manuallyEnabledProviders` /
 * `manuallyDisabledProviders`, which the router unions into the effective
 * disabled set. Folding identity precedence in here would give that one
 * decision two competing sources of truth.
 *
 * Kind 38421 is absent because it is multi-author by construction: every
 * provider signs its own announcement, so "ours versus the configured one"
 * does not exist.
 *
 * Kind 38423 (curated models) and kind 38426 (id mappings) are absent because
 * nothing can write a local version of them: `identitySigner` is only ever used
 * to sign kind 38427, and `setModelPathWhitelistFromIdentity` is the only
 * setter. Until writers exist, listing them here would describe a precedence
 * that no code path could exercise — and a hand-written local 38426 event would
 * pin the variant->canonical table against every later advertiser update,
 * because identity precedence outranks newness.
 */
const IDENTITY_PRECEDENCE_KINDS: ReadonlySet<number> = new Set([38427]);

/** Address of the authoritative replaceable model mapping snapshot. */
const MODEL_ID_MAPPINGS_D_TAG = "model-id-mappings";

/**
 * Address of the curated image-model recommendation document (kind 38423).
 *
 * The chat catalogue (`routstr-21-models`) and the image curation are separate
 * addressable events: they have different authors and are replaced on their
 * own schedules, so neither can supersede the other.
 */
const IMAGE_MODEL_CURATION_D_TAG = "routstr-image-models";

/**
 * Default author of the image-model curation document.
 *
 * Distinct from the routstr-21 list author: the image catalogue is curated
 * separately. Override with `routstrImageModelsPubkey`.
 */
const DEFAULT_ROUTSTR_IMAGE_MODELS_PUBKEY =
  "5a5fde9dce4ca6aade1703c473acd73b952502a666d3cf19e204f4664c30b8b8";

/** What a client should assume before the curation document is read. */
const EMPTY_IMAGE_MODEL_CURATION: ImageModelCuration = Object.freeze({
  models: [],
  groups: [],
}) as ImageModelCuration;

/**
 * Query-cache keys for the reads widened by `identityPubkey`.
 *
 * The cache is keyed by the relay filter, which stays author-scoped for these
 * kinds so identity config is never pulled back from relays. These stable keys
 * keep that entry distinct from the widened store read instead of reusing the
 * relay filter's key for both.
 */
const MAPPINGS_QUERY_KEY = "identity-precedence:38426:model-id-mappings";

// Deletes are chunked so one pruning pass never builds an unbounded SQL
// statement; the store read itself is never limited.
const PRUNE_CHUNK_SIZE = 500;

/**
 * Per prime, how many exact `authors` + `#d` listing queries may run at once,
 * and how many addresses one prime will chase at all.
 *
 * Only addresses that have actually been admitted are remembered, so this is a
 * bound on honest work rather than on relay output: a client that has followed
 * a hundred nodes still fetches a hundred withdrawals in bounded batches, and a
 * prime that runs out of budget reports the rest as unrefreshed instead of
 * treating stale evidence as verified.
 */
const ENCLAVA_ADDRESS_QUERY_CONCURRENCY = 4;
const ENCLAVA_ADDRESS_QUERY_LIMIT = 32;

/**
 * What a query actually established about an address's current version.
 *
 * "No event came back" is only evidence when the answer was *verified*, and
 * this type keeps the two things that are not evidence apart from it:
 *
 * - a completed-but-empty stream can mean the relays failed to connect, which
 *   `collectNostrEvents` documents, so it cannot prove a listing was withdrawn;
 * - a query that returned nothing and never finished did not answer at all.
 *
 * What a relay *did* return is evidence on its own: relays are independent
 * sources, so one of them answering is an answer even while a slower one is
 * still open. Only silence from every relay is a non-answer.
 *
 * Only `cache-valid` and `live-evidence` may be treated as current.
 */
export type EnclavaQueryEvidence =
  /** A TTL-fresh cache entry: verified recently, so no I/O is required. */
  | "cache-valid"
  /** A live fetch returned at least one matching event, whatever the rest did. */
  | "live-evidence"
  /** The live fetch finished with nothing: every answer was empty. Not proof of absence. */
  | "live-empty"
  /** Nothing matched *and* the fetch did not finish: no answer either way. */
  | "failed";

/** Whether this evidence may be treated as the address's current version. */
const isCurrentEvidence = (evidence: EnclavaQueryEvidence): boolean =>
  evidence === "cache-valid" || evidence === "live-evidence";

/**
 * Why an identity read produced no listing.
 *
 * These are different answers, not one failure: `unconfirmed` means the relays
 * were not readable and the next attempt may succeed, while `withdrawn`,
 * `unreviewed` and `not-found` are statements about the node or the store that
 * a retry will not change. Collapsing them into a single "identity is not
 * ready" is what made a single hung relay look like a withdrawn deployment.
 */
export type EnclavaIdentityErrorCode =
  | "ENCLAVA_IDENTITY_NOT_FOUND"
  | "ENCLAVA_IDENTITY_UNCONFIRMED"
  | "ENCLAVA_IDENTITY_WITHDRAWN"
  | "ENCLAVA_IDENTITY_UNREVIEWED";

export class EnclavaIdentityError extends Error {
  constructor(
    readonly code: EnclavaIdentityErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    markError(this, "EnclavaIdentityError");
    this.name = "EnclavaIdentityError";
  }
}

/** True when an identity read was refused because the relays were not readable. */
export const isEnclavaIdentityUnconfirmed = (error: unknown): boolean =>
  matchesError(error, "EnclavaIdentityError") &&
  (error as EnclavaIdentityError).code === "ENCLAVA_IDENTITY_UNCONFIRMED";

/**
 * Configuration for ModelManager
 */
export interface ModelManagerConfig {
  /** Existing event store. Its database must be hydrated before discovery starts. */
  eventStore?: EventStore;
  /** URL to fetch provider directory from */
  providerDirectoryUrl?: string;
  /** Additional provider base URLs to include. Also the only way a localhost or
   * private-network provider survives `filterLocalNetworkUrls`. */
  includeProviderUrls?: string[];
  /** Skip announced provider URLs that point at localhost or a private network.
   * Off by default: a node reachable only inside one home or LAN is a real
   * provider for the people on that network. Turn it on for public web apps,
   * where fetching such a URL makes every visitor's browser ask for local
   * network access and the fetch fails anyway. */
  filterLocalNetworkUrls?: boolean;
  /** Provider base URLs to exclude */
  excludeProviderUrls?: string[];
  /** Cache TTL in milliseconds (default: 21 minutes) */
  cacheTTL?: number;
  /** Nostr pubkey for routstr review/audit events (kind 38425). Defaults to routstr's key. */
  routstrPubkey?: string;
  /** Nostr pubkey for routstr-21 models (38423) and model ID mappings (38426). Falls back to routstrPubkey. */
  routstrModelsPubkey?: string;
  /**
   * Nostr pubkey for the curated image-model recommendation list (kind 38423,
   * `d` = `routstr-image-models`). Defaults to routstr's image curation key;
   * does not fall back to `routstrModelsPubkey` because it is a different
   * document with its own author.
   */
  routstrImageModelsPubkey?: string;
  /** Nostr relay URLs for provider/model discovery.
   * When set, these relays are used for all Nostr queries (kinds 38421, 38423, 38425, 38426, 38427).
   * When unset, DEFAULT_NOSTR_RELAYS is used for all Nostr queries. */
  nostrRelays?: string[];
  /**
   * This client's own pubkey. Its locally stored kind-38427 policy takes
   * precedence per model. Leave unset to use only the configured advertiser.
   *
   * This is an explicit trust root, not a heuristic: a pubkey only wins here
   * because the operator named it. Events from it must still carry a valid
   * signature; a different author cannot impersonate that identity.
   */
  identityPubkey?: string;
  /**
   * Signs an event template as `identityPubkey`. Required for
   * `setModelPathWhitelistFromIdentity`; inference-only clients can omit it.
   *
   * The returned event must be really signed by `identityPubkey`: the event
   * store verifies on read, so a mismatch makes a local override look like it
   * was never written. `publishModelPathWhitelist` asserts the relation.
   */
  identitySigner?: (template: {
    kind: number;
    created_at: number;
    tags: string[][];
    content: string;
  }) => NostrEvent;
  /** Optional injectable logger */
  logger?: SdkLogger;
  /** Path to database for persistent Nostr event storage.
   * If provided, events fetched by ModelManager from relays (kinds 38421,
   * 38423, 38425, 38426) are persisted and survive process restarts. The underlying
   * EventStore can also be accessed for advanced/manual event management.
   *
   * Runtime-specific SQLite implementations are intentionally not imported by
   * the browser-safe default SDK entrypoint. Use @routstr/sdk/node or
   * @routstr/sdk/bun to get a ModelManager preconfigured with a SQLite-backed
   * persistentEventDatabaseFactory, or inject your own factory here. */
  eventStoreDbPath?: string;
  /** Factory used with eventStoreDbPath to create the persistent event DB. */
  persistentEventDatabaseFactory?: PersistentEventDatabaseFactory;
}

/**
 * Progress callbacks for bootstrapProviders. Nostr discovery only: the
 * cached, HTTP-fallback, and includeProviderUrls paths do not report.
 */
export interface BootstrapOptions {
  /** Fires with the cumulative count of provider events as they arrive. */
  onEventsFound?: (count: number) => void;
  /** Fires as each new provider base URL is discovered. */
  onProvider?: (baseUrl: string) => void;
}

/**
 * Trusted provider/review index over the persisted discovery evidence:
 * which node pubkeys advertise each provider URL, the stored kind-38425
 * review events, and each node's latest review label.
 */
export interface ProviderReviewIndex {
  /** Provider base URL -> set of kind-38421 node pubkeys advertising it. */
  providerNodes: Map<string, Set<string>>;
  /** Trusted kind-38425 review events from the store (one per reviewed
   * address; kind 38425 is addressable and keyed by its `d` tag). */
  reviewEvents: NostrEvent[];
  /** Reviewed node pubkey -> latest review label (lowercased). */
  latestLabelByNode: Map<string, string>;
}

/**
 * Options for {@link ModelManager.syncReviewedProvidersFromNostr}.
 */
export interface ReviewSyncOptions {
  /**
   * Whether a base URL that the trusted kind-38421 index does not know may
   * trigger a live relay fetch to resolve its node identity. Defaults to
   * `true`, which is what recovers a node whose announcement is missing from
   * the persistent cache.
   *
   * Set this to `false` on paths that must not wait on relays — an interactive
   * enable/disable, a UI toggle, or a read served from cache. An unresolved URL
   * is evaluated as unreviewed, which fails closed exactly as the refresh would
   * for a URL relays do not know either; the only thing skipped is the
   * round-trip, which repeats on every call while the announcement stays
   * missing. `forceRefresh` still refreshes unconditionally.
   */
  allowNetworkRefresh?: boolean;
}

/** Result of resolving review labels to provider base URLs. */
export interface ReviewLabelMatch {
  /** Provider base URLs whose latest review label matched a request. */
  matchedUrls: string[];
  /** Requested labels that matched at least one provider. */
  matchedLabels: string[];
  /** Requested labels that matched no provider. */
  unmatchedLabels: string[];
}

/**
 * ModelManager handles all model discovery and caching logic
 * Abstracts away storage details via DiscoveryAdapter
 */
export class ModelManager {
  private readonly cacheTTL: number;
  private readonly providerDirectoryUrl: string;
  private readonly includeProviderUrls: string[];
  private readonly excludeProviderUrls: string[];
  private readonly filterLocalNetworkUrls: boolean;
  private readonly routstrPubkey: string;
  private readonly routstrModelsPubkey: string;
  private readonly routstrImageModelsPubkey: string;
  private readonly nostrRelays: string[] | undefined;
  /** Undefined unless the operator named an identity; see ModelManagerConfig. */
  private readonly identityPubkey: string | undefined;
  private readonly identitySigner: ModelManagerConfig["identitySigner"];
  private readonly logger: SdkLogger;
  private providerNodePubkeysByUrl = new Map<string, Set<string>>();
  /** One pool for all queries, so repeated bootstraps reuse relay sockets. */
  private relayPool: RelayPool | null = null;
  /** Persistent event store for relay-fetched events (null if not configured/initialized) */
  private eventStore: EventStore | null = null;
  private readonly memoryEventStore = new EventStore({ verifyEvent });
  private readonly queryLastUpdate = new Map<string, number>();
  private readonly enclavaOrigins = new Set<string>();
  /**
   * Listing addresses (`<author>:<d>`) admitted for each tracked origin.
   * Keyed by value and deduplicated: a read used to append a fresh tuple even
   * for an address it had already seen, so every request and every pruning
   * pass cost more than the last.
   */
  private readonly enclavaAdmitted = new Map<string, Set<string>>();
  /** Every admitted address, for the cheap "is this listing ours?" test. */
  private readonly enclavaAdmittedAddresses = new Set<string>();
  /**
   * Tracked addresses whose durability is confirmed. Kept separate from the
   * last-requested snapshot below: a write can be in flight while the map has
   * already moved on, and "we asked" is not "it landed".
   */
  private enclavaTrackedConfirmed: string | undefined;
  /**
   * Serialized, coalescing write-through list. The head may be in flight; at
   * most one further job waits behind it, because a request that arrives while
   * a write is pending replaces that waiting job instead of appending. This is
   * what keeps an older snapshot from landing after a newer one: writes reach
   * the adapter in the order they were requested, and redundant intermediates
   * are dropped before they start rather than raced against each other.
   */
  private enclavaTrackedQueue: Array<{
    tracked: Record<string, string[]>;
    snapshot: string;
    started: boolean;
    promise: Promise<boolean>;
    settle: (durable: boolean) => void;
  }> = [];
  /** Serializes drains, so two callers cannot interleave their writes. */
  private enclavaTrackedDrain: Promise<void> = Promise.resolve();
  private enclavaTrackedRestored = false;
  /**
   * Claim addresses this client was unable to confirm at the relays. A skipped
   * or timed-out address keeps its stored version, but nothing here may treat
   * that version as current: dispatch must not route to it until a later prime
   * actually reads it.
   */
  private readonly enclavaUnrefreshed = new Map<string, Set<string>>();
  /** Rotating start offset per origin, so the per-prime budget is fair. */
  private readonly enclavaBudgetCursor = new Map<string, number>();
  private readonly releaseScans = new Map<string, Promise<void>>();
  private readonly releaseScanTimes = new Map<string, number>();
  private eventStoreDb: PersistentEventDatabase | null = null;
  private eventStoreInitPromise: Promise<EventStore | null> | null = null;
  private readonly eventStoreDbPath?: string;
  private readonly persistentEventDatabaseFactory?: PersistentEventDatabaseFactory;
  /**
   * Provider failures from the previous fetch pass, keyed by base URL.
   * A refresh runs on a fixed cadence against a provider set where the same
   * nodes are down for days at a time, so "still down" is not news: only a
   * transition (newly failed, reason changed, recovered) earns a raw line, and
   * the steady state collapses into one summary per pass.
   *
   * Best-effort under concurrency: two overlapping passes on one instance can
   * both read the pre-pass state, which re-reports the current outage set once
   * and reports no false recovery. Only log volume is affected, so this is not
   * worth locking for.
   */
  private providerFailures = new Map<string, ProviderFailure>();
  private providerModelRequests = new Map<string, Promise<Model[]>>();
  private modelPassSequence = 0;
  private activeModelPasses = new Map<number, Set<string>>();
  private latestModelPassUrls = new Set<string>();

  constructor(
    private adapter: DiscoveryAdapter,
    config: ModelManagerConfig = {}
  ) {
    this.providerDirectoryUrl =
      config.providerDirectoryUrl || "https://api.routstr.com/v1/providers/";
    this.cacheTTL = config.cacheTTL || 21 * 60 * 1000; // 21 minutes
    this.includeProviderUrls = config.includeProviderUrls || [];
    this.excludeProviderUrls = config.excludeProviderUrls || [];
    this.filterLocalNetworkUrls = config.filterLocalNetworkUrls ?? false;
    this.routstrPubkey =
      config.routstrPubkey ||
      "4ad6fa2d16e2a9b576c863b4cf7404a70d4dc320c0c447d10ad6ff58993eacc8";
    this.routstrModelsPubkey =
      config.routstrModelsPubkey ||
      config.routstrPubkey ||
      "4ad6fa2d16e2a9b576c863b4cf7404a70d4dc320c0c447d10ad6ff58993eacc8";
    // A blank value is "not configured", never an author: the default is the
    // curation key, not an empty string that would match nothing.
    this.routstrImageModelsPubkey =
      config.routstrImageModelsPubkey?.trim() || DEFAULT_ROUTSTR_IMAGE_MODELS_PUBKEY;
    this.nostrRelays = config.nostrRelays;
    // A blank or whitespace-only value is "not configured", never an author id:
    // the precedence comparisons test equality, so an empty string would only
    // ever add a permanently unmatched author.
    this.identityPubkey = config.identityPubkey?.trim() || undefined;
    this.identitySigner = config.identitySigner;
    this.logger = (config.logger ?? consoleLogger).child("ModelManager");

    this.eventStoreDbPath = config.eventStoreDbPath;
    this.persistentEventDatabaseFactory = config.persistentEventDatabaseFactory;
    this.eventStore = config.eventStore ?? null;

    for (const method of ["getModelIdMappings", "setModelIdMappings",
      "getModelIdMappingsEvent", "setModelIdMappingsEvent"] as const) {
      if (typeof adapter[method] !== "function") {
        throw new Error(`DiscoveryAdapter must implement ${method} for Nostr model mappings`);
      }
    }
    // The signed event is the source of truth. Discard legacy/unscoped
    // projections and rebuild only from evidence for the configured author.
    const saved = adapter.getModelIdMappingsEvent();
    adapter.setModelIdMappings(saved && this.isModelIdMappingEvent(saved)
      ? this.parseModelIdMappings(saved) : null);

    for (const method of ["getModelPathWhitelist", "setModelPathWhitelist",
      "getModelPathWhitelistEvent", "setModelPathWhitelistEvent"] as const) {
      if (typeof adapter[method] !== "function") {
        throw new Error(`DiscoveryAdapter must implement ${method} for the Nostr model-path whitelist`);
      }
    }
    this.applyModelPathWhitelistEvents(this.getModelIdMappings(), []);
    // Restore before snapshotting: what the adapter just handed back is the
    // durable state, so a restarted manager that changes nothing must not
    // report its (identical) map as unconfirmed and wedge pruning forever.
    this.restoreEnclavaTrackedAddresses();
    if (typeof adapter.setEnclavaTrackedAddresses === "function") {
      // The adapter just handed this back, so it is already durable: record it
      // as confirmed with no write. A restarted manager that changes nothing
      // must not report its own map as unconfirmed and wedge pruning forever.
      this.enclavaTrackedConfirmed = JSON.stringify(this.collectEnclavaTracked());
    }
  }

  /**
   * Get the list of bootstrapped provider base URLs
   * @returns Array of provider base URLs
   */
  getBaseUrls(): string[] {
    return this.adapter.getBaseUrlsList();
  }

  /**
   * Lazily initialize the persistent event store.
   * Returns null if neither eventStore nor eventStoreDbPath was provided.
   */
  private async ensureEventStore(): Promise<EventStore | null> {
    if (this.eventStore) return this.eventStore;
    if (!this.eventStoreDbPath) return null;

    if (!this.eventStoreInitPromise) {
      this.eventStoreInitPromise = (async () => {
        try {
          const db = await this.createPersistentEventDatabase();
          this.eventStoreDb = db;
          this.eventStore = new EventStore({ database: db });
          this.logger.log(
            `Persistent event store initialized at ${this.eventStoreDbPath}`
          );
          return this.eventStore;
        } catch (error) {
          this.eventStoreInitPromise = null;
          throw new Error(
            `Persistent Nostr event storage requires a runtime-specific database factory. Use @routstr/sdk/node, @routstr/sdk/bun, inject persistentEventDatabaseFactory, or omit eventStoreDbPath. (${error})`
          );
        }
      })();
    }

    return this.eventStoreInitPromise;
  }

  /**
   * Get the persistent event store, initializing it if configured.
   * Returns null if neither eventStore nor eventStoreDbPath was provided.
   */
  async getEventStore(): Promise<EventStore | null> {
    return this.ensureEventStore();
  }

  private async createPersistentEventDatabase(): Promise<PersistentEventDatabase> {
    if (!this.eventStoreDbPath) {
      throw new Error("eventStoreDbPath is required");
    }
    if (!this.persistentEventDatabaseFactory) {
      throw new Error(
        "persistentEventDatabaseFactory is required. Import ModelManager from @routstr/sdk/node or @routstr/sdk/bun for SQLite-backed persistent event storage."
      );
    }
    return this.persistentEventDatabaseFactory(this.eventStoreDbPath);
  }

  /** Close the persistent event store database handle, if configured. */
  closeEventStore(): void {
    this.eventStoreDb?.close?.();
    this.eventStore = null;
    this.eventStoreDb = null;
    this.eventStoreInitPromise = null;
  }

  /**
   * True when a kind-38421 event can yield routstr provider URLs, i.e. it
   * carries a `u` endpoint tag or directory-style JSON content.
   *
   * Kind 38421 is not exclusive to routstr — unrelated projects publish their
   * own addressable events on it (e.g. `lnproxy-v1` advertisement updates,
   * which have neither field). Without this gate those events are stored,
   * verified, and counted as discovery evidence.
   */
  private isProviderAnnouncement(event: NostrEvent): boolean {
    for (const tag of event.tags) {
      if (tag[0] === "u" && typeof tag[1] === "string" && tag[1]) return true;
    }
    // Directory-style announcements hold the URLs in JSON content instead.
    // Check the raw string first so rejected events are never JSON-parsed.
    const content = event.content;
    if (!content.includes("endpoint_url") && !content.includes("providers")) {
      return false;
    }
    try {
      const parsed = JSON.parse(content);
      const providers = Array.isArray(parsed)
        ? parsed
        : parsed?.providers ?? [];
      return Array.isArray(providers) && providers.length > 0;
    } catch {
      return false;
    }
  }

  /** Keep signed updates to tracked listings even when they no longer advertise a URL. */
  private isProviderListingEvidence(event: NostrEvent): boolean {
    if (this.isProviderAnnouncement(event)) return true;
    if (event.kind !== 38421) return false;
    // An admitted address is followed across updates, including a version that
    // withdraws its tags: otherwise pruning would resurrect the older listing
    // and we would keep trusting an address its operator has retired.
    if (this.enclavaAdmittedAddresses.has(enclavaStorageAddressOf(event))) return true;
    return [...this.enclavaOrigins].some(origin => this.isEnclavaListingFor(event, origin));
  }

  /**
   * Remember the addresses of stored listings that claim a tracked origin, so
   * later versions of those addresses stay visible. Reads the local store only.
   *
   * A row that only *withdraws* (no `u`, no claim) is not evidence of a claim,
   * but it does prove an address was ours to follow. Keeping it past a restart
   * is what stops a lagging relay from resurrecting the version it superseded.
   */
  private trackEnclavaAddresses(rows: readonly NostrEvent[]): void {
    if (this.enclavaOrigins.size === 0) return;
    for (const event of rows) {
      if (event.kind !== 38421) continue;
      const address = enclavaStorageAddressOf(event);
      for (const origin of this.enclavaOrigins) {
        // Retention is per origin, never by global membership. The row-level
        // `enclavaAdmittedAddresses` set only decides whether an event is kept
        // at all; using it here would attach an address to every tracked origin
        // just because some *other* origin follows it, so one origin's listing
        // would be fetched (and its withdrawal honoured) for unrelated origins.
        // An already-followed address stays followed across its own withdrawal.
        const followed = this.enclavaAdmitted.get(origin)?.has(address) ?? false;
        if (followed || this.isEnclavaListingFor(event, origin)) {
          this.trackEnclavaAddress(origin, address);
        }
      }
    }
  }

  /**
   * Remember that an address claims a tracked origin, so later versions of it —
   * including one that withdraws — stay visible instead of being pruned.
   * Deliberately does *not* bind an author: a claim is not an admission, and
   * this runs over every stored claiming row.
   */
  private trackEnclavaAddress(origin: string, address: string): void {
    const addresses = this.enclavaAdmitted.get(origin) ?? new Set<string>();
    if (addresses.has(address)) return;
    addresses.add(address);
    this.enclavaAdmitted.set(origin, addresses);
    this.enclavaAdmittedAddresses.add(address);
    void this.persistEnclavaTrackedAddresses();
  }

  /**
   * Write the followed-address map through to the adapter when it supports it.
   *
   * This is what makes a withdrawal survive a restart: pruning has to know an
   * untagged row belongs to a listing it was following, and after a restart the
   * in-memory set is empty. What is persisted is *tracking*, never admission —
   * every read re-derives admissibility from signed events, so a restored entry
   * can only make the client look for a newer version, not trust one.
   *
   * Resolves `true` only when the current map is known to have landed. Callers
   * that are about to delete evidence only this map can attribute must consult
   * the result: an adapter that discards its write (or fails it) reports
   * `false`, and losing the map would make a withdrawal unattributable after a
   * restart.
   */
  private persistEnclavaTrackedAddresses(): Promise<boolean> {
    const tracked = this.collectEnclavaTracked();
    const snapshot = JSON.stringify(tracked);
    const inFlight = this.enclavaTrackedQueue[0];
    const queued = this.enclavaTrackedQueue[1];

    // Already durable: nothing to write, and the answer is known.
    if (snapshot === this.enclavaTrackedConfirmed && !queued) return Promise.resolve(true);
    // This exact snapshot is already the one being written, or the one waiting.
    // Sharing the promise keeps a burst of callers to a single write.
    for (const job of this.enclavaTrackedQueue) {
      if (job.snapshot === snapshot) return job.promise;
    }
    const setter = this.adapter.setEnclavaTrackedAddresses;
    if (typeof setter !== "function") {
      // No durable home for this map at all. Report unconfirmed rather than
      // pretending, so pruning keeps what only this map could attribute.
      return Promise.resolve(false);
    }

    let settle!: (durable: boolean) => void;
    const promise = new Promise<boolean>(resolve => { settle = resolve; });
    const job = { tracked, snapshot, started: false, promise, settle };

    if (inFlight?.started) {
      // Something is landing right now. Keep at most one successor: it replaces
      // any not-yet-started job, whose snapshot this one already subsumes. That
      // is what makes coalescing safe — the dropped write was older than this
      // one and will never reach the adapter at all, so it cannot land late.
      if (queued && !queued.started) {
        queued.settle(false);
        this.enclavaTrackedQueue[1] = job;
      } else {
        this.enclavaTrackedQueue.push(job);
      }
    } else {
      this.enclavaTrackedQueue.push(job);
    }
    void this.drainEnclavaTrackedWrites();
    return promise;
  }

  /**
   * Land queued writes strictly in request order, one at a time.
   *
   * Ordering is the point. Two snapshots A then A+B must reach storage in that
   * order: if both were fired at once, a slow write of A could land after A+B
   * and roll durable state back to something the client has already outgrown —
   * and pruning, having confirmed A+B, would then be relying on a map that no
   * longer exists on disk. Serializing makes the last write the newest one by
   * construction.
   */
  private async drainEnclavaTrackedWrites(): Promise<void> {
    if (this.enclavaTrackedQueue[0]?.started) return;
    const previous = this.enclavaTrackedDrain;
    let release!: () => void;
    this.enclavaTrackedDrain = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try {
      for (;;) {
        const job = this.enclavaTrackedQueue[0];
        if (!job) break;
        job.started = true;
        try {
          await this.adapter.setEnclavaTrackedAddresses!(job.tracked);
          this.enclavaTrackedConfirmed = job.snapshot;
          job.settle(true);
        } catch (error) {
          // Do not record this snapshot as durable, and drop any waiting job
          // that was relying on it being current: the next caller re-attempts
          // from whatever the map says then.
          this.enclavaTrackedConfirmed = undefined;
          this.logger.warn("persistEnclavaTrackedAddresses failed:", error);
          job.settle(false);
          for (const waiting of this.enclavaTrackedQueue.slice(1)) waiting.settle(false);
          this.enclavaTrackedQueue = [];
          break;
        }
        this.enclavaTrackedQueue.shift();
      }
    } finally {
      release();
    }
  }

  /** True when some origin follows an address, i.e. pruning depends on the map. */
  private hasTrackedEnclavaAddresses(): boolean {
    for (const addresses of this.enclavaAdmitted.values()) if (addresses.size > 0) return true;
    return false;
  }

  /**
   * Resolve once no tracking write is in flight or waiting.
   *
   * Writes are queued rather than fired inline, so a caller that needs to
   * observe the durable state (or a test asserting on it) has to wait for the
   * queue to drain. Returns whether the current map ended up confirmed.
   */
  async flushEnclavaTrackedAddresses(): Promise<boolean> {
    // Draining can enqueue nothing new, but a write in flight may still have a
    // successor waiting behind it; loop until the queue is empty and no drain
    // is running.
    while (this.enclavaTrackedQueue.length > 0) {
      await this.drainEnclavaTrackedWrites();
      await Promise.all(this.enclavaTrackedQueue.map(job => job.promise));
    }
    return this.enclavaTrackedConfirmed === JSON.stringify(this.collectEnclavaTracked());
  }

  /** Followed addresses in a stable shape, for persistence and comparison. */
  private collectEnclavaTracked(): Record<string, string[]> {
    const tracked: Record<string, string[]> = {};
    for (const [origin, addresses] of [...this.enclavaAdmitted].sort(([a], [b]) => a.localeCompare(b))) {
      tracked[origin] = [...addresses].sort();
    }
    return tracked;
  }

  /**
   * Restore followed addresses saved by a previous process. Idempotent and
   * read-only; a malformed entry is ignored rather than trusted.
   */
  private restoreEnclavaTrackedAddresses(): void {
    if (this.enclavaTrackedRestored) return;
    this.enclavaTrackedRestored = true;
    const saved = this.adapter.getEnclavaTrackedAddresses?.();
    if (!saved || typeof saved !== "object") return;
    for (const [origin, addresses] of Object.entries(saved)) {
      if (!Array.isArray(addresses)) continue;
      const tracked = this.enclavaAdmitted.get(origin) ?? new Set<string>();
      for (const address of addresses) {
        if (typeof address !== "string" || !address.includes(":")) continue;
        tracked.add(address);
        this.enclavaAdmittedAddresses.add(address);
      }
      if (tracked.size > 0) this.enclavaAdmitted.set(origin, tracked);
    }
  }

  /**
   * Record that an address is currently admitted for this origin, so priming
   * keeps following its later versions. Idempotent, and deliberately carries no
   * authority: admission is re-decided on every read, so a claim can be dropped
   * again the moment its review or its newest version stops supporting it.
   */
  private admitEnclavaAddress(origin: string, address: string): void {
    this.trackEnclavaAddress(origin, address);
  }

  /**
   * Read discovery evidence from the event store.
   *
   * `filter` belongs to the relay subscription and may carry a `limit`; that
   * limit must not reach the store read. The store is the accumulated history
   * and applying a row limit to it truncates the evidence to the newest N
   * rows — which a high-volume unrelated publisher on the same kind can
   * monopolize, silently evicting providers (and reviews) from discovery.
   * Superseded versions are collapsed instead, so the newest event per
   * address is what costs a signature verification.
   */
  private readStoredEvents(
    eventStore: EventStore,
    filter: Filter,
    accept?: (event: NostrEvent) => boolean
  ): NostrEvent[] {
    const { limit: _relayOnlyLimit, ...storeFilter } = filter;
    return this.newestTrustworthyPerAddress(
      this.groupByAddress(
        eventStore
          .getTimeline(storeFilter)
          .filter((event) => !accept || accept(event))
      )
    );
  }

  /**
   * Group stored rows by replaceable address, newest first.
   */
  private groupByAddress(rows: NostrEvent[]): NostrEvent[][] {
    const byAddress = new Map<string, NostrEvent[]>();

    for (const event of rows) {
      // Regular events have no history to collapse.
      const address = isReplaceable(event.kind)
        ? `${event.kind}:${event.pubkey}:${getReplaceableIdentifier(event)}`
        : `event:${event.id}`;
      const group = byAddress.get(address);
      if (group) group.push(event);
      else byAddress.set(address, [event]);
    }

    return Array.from(byAddress.values(), (group) =>
      group.sort(
        (a, b) =>
          b.created_at - a.created_at ||
          (a.kind === 38421 || a.kind === 38427 ? a.id.localeCompare(b.id) :
            (a.id === b.id ? 0 : a.id < b.id ? 1 : -1))
      )
    );
  }

  /**
   * Collapse the persisted versions of every address to the newest
   * trustworthy one, verifying candidates newest-first so a forged newer
   * version cannot evict a genuine older one and honest addresses pay one
   * verification.
   */
  private newestTrustworthyPerAddress(groups: NostrEvent[][]): NostrEvent[] {
    const latest: NostrEvent[] = [];
    for (const group of groups) {
      const winner = group.find((candidate) =>
        this.isNostrEventTrustworthy(candidate)
      );
      if (winner) latest.push(winner);
    }
    return latest;
  }

  private storeDiscoveryEvent(store: EventStore, event: NostrEvent): NostrEvent | null {
    const keepOldVersions = store.keepOldVersions;
    if (event.kind === 38421 && !keepOldVersions) {
      const stored = store.add(event);
      // Applesauce normally returns the first arrival on timestamp ties. Keep
      // competing signed listings for NIP-01 lowest-ID selection and pruning,
      // without retaining every superseded listing in memory between refreshes.
      if (!stored || stored.created_at !== event.created_at || stored.id === event.id) return stored;
    } else if (event.kind !== 38427) {
      return store.add(event);
    }
    store.keepOldVersions = true;
    try { return store.add(event); }
    finally { store.keepOldVersions = keepOldVersions; }
  }

  /**
   * True for an event from the configured discovery author, or from the
   * operator's own identity on a kind where local policy may outrank it.
   *
   * Callers must still apply {@link isNostrEventTrustworthy}; this answers only
   * "is this event from an author we are willing to read policy from?", which
   * is what the previous `event.pubkey === <configured>` checks were really
   * asking.
   */
  private isTrustedPolicyAuthor(event: NostrEvent, expected: string): boolean {
    if (event.pubkey === expected) return true;
    return this.identityPubkey !== undefined &&
      event.pubkey === this.identityPubkey &&
      IDENTITY_PRECEDENCE_KINDS.has(event.kind);
  }

  /**
   * Rank authors for one replaceable address: the operator's own identity
   * first, then the configured/other authors. Stable and content-independent,
   * so it never changes which event wins within a tier.
   */
  private authorRank(pubkey: string): number {
    return this.identityPubkey !== undefined && pubkey === this.identityPubkey ? 0 : 1;
  }

  /**
   * Pick the winner among several signed versions of one config document.
   *
   * Identity precedence means an explicit local choice ("these are the routes
   * I want") is not undone by a newer external publication; that is the entire
   * point of configuring an identity. Within a tier the existing newness rule
   * still applies, so a stale local document does not shadow a newer local one.
   *
   * Trade-off, accepted: because a local document wins regardless of age, an
   * external author can no longer shadow it merely by publishing later. That is
   * intended, and `reset` is the way back to the external document.
   *
   * Sort ascending and take `[0]`. Kind 38427 now selects within each author
   * tier separately, so only the time/ID ordering applies to each comparison.
   * This agrees with the kind 38427 tie-break used in `groupByAddress`.
   */
  private compareConfigVersions(a: NostrEvent, b: NostrEvent): number {
    return this.authorRank(a.pubkey) - this.authorRank(b.pubkey) ||
      b.created_at - a.created_at ||
      a.id.localeCompare(b.id);
  }

  /**
   * Query Nostr events for a filter from the event store (persistent or
   * memory fallback), live-fetching from relays only when forced, the store is
   * empty for the filter, or the last successful fetch for the filter is
   * older than cacheTTL. Every returned event passes the trust gate exactly
   * once per call; `onEvent` fires once per returned event. `accept` scopes a
   * query to the events it can actually use, so unrelated publishers sharing
   * the kind are never stored, verified, or counted as evidence.
   *
   * `extraAuthors` widens only the *store* read. Identity-authored config is
   * local by definition, so it must never be pulled back from relays: doing so
   * would both depend on relay availability for a local setting and publish the
   * operator's own preferences to anyone serving the query. `queryKey` names
   * that distinction in the query cache, so the widened read cannot share a
   * cache entry with the relay-scoped query.
   */
  private async getNostrEvents(
    filter: Filter,
    forceRefresh: boolean = false,
    onEvent?: (event: NostrEvent) => void,
    accept?: (event: NostrEvent) => boolean,
    extraAuthors: readonly string[] = [],
    queryKey?: string,
    /**
     * Told what this call actually established. A TTL hit reports
     * `cache-valid` without any network work. A live fetch reports
     * `live-evidence` as soon as it produced a matching event — one relay
     * answering is an answer, and the merged stream only resolves on the
     * slowest relay — and `failed` only when nothing matched *and* the fetch
     * never settled, so a stalled relay cannot turn received events into a
     * timeout.
     *
     * `live-empty` is deliberately not proof of absence: the relay stream can
     * complete because every connection failed, so a caller that must not treat
     * stale evidence as current has to reject it.
     */
    onEvidence?: (evidence: EnclavaQueryEvidence) => void,
  ): Promise<NostrEvent[]> {
    const eventStore = (await this.ensureEventStore()) ?? this.memoryEventStore;
    const storeFilter: Filter = extraAuthors.length > 0
      ? { ...filter, authors: [...new Set([...(filter.authors ?? []), ...extraAuthors])] }
      : filter;
    const query = queryKey ?? JSON.stringify(filter);
    const lastUpdate = this.queryLastUpdate.get(query) ??
      this.adapter.getNostrQueryLastUpdate?.()?.[query];
    const now = Date.now();
    const cacheValid = typeof lastUpdate === "number" &&
      lastUpdate <= now && now - lastUpdate <= this.cacheTTL;
    const received = new Set<string>();

    // forceRefresh decides the fetch branch on its own; the verified store
    // read would be discarded, so skip it entirely.
    const cached = forceRefresh
      ? []
      : this.readStoredEvents(eventStore, storeFilter, accept);

    if (forceRefresh || cached.length === 0 || !cacheValid) {
      const { settled } = await this.collectNostrEvents(
        filter, this.getNostrRelays(), NOSTR_QUERY_TIMEOUT_MS,
        (event) => {
          // Relay noise that this query cannot use is not evidence, so it is
          // not persisted and does not renew the query cache.
          if (accept && !accept(event)) return;
          const stored = this.storeDiscoveryEvent(eventStore, event);
          if (!stored || stored.id !== event.id) return;
          received.add(event.id);
          onEvent?.(event);
        }
      );

      // Relay errors can complete an empty stream. Only returned evidence renews the query cache.
      if (received.size > 0) {
        this.queryLastUpdate.set(query, Date.now());
        this.adapter.setNostrQueryLastUpdate?.({
          ...this.adapter.getNostrQueryLastUpdate?.(),
          ...Object.fromEntries(this.queryLastUpdate),
        });
      }
      // Evidence is what arrived, not whether the slowest relay finished.
      // Ordering this the other way made a listing that two healthy relays had
      // just returned indistinguishable from a query that read nothing at all.
      onEvidence?.(received.size > 0 ? "live-evidence" : settled ? "live-empty" : "failed");

      // Refresh timing does not expire saved announcements or reviews; the
      // re-read picks up both newly stored and previously saved events.
      const events = this.readStoredEvents(eventStore, storeFilter, accept);
      for (const event of events) {
        if (!received.has(event.id)) onEvent?.(event);
      }
      return events;
    }

    // Cache hit: `cached` was verified moments ago and nothing has touched
    // the store since, so reuse it instead of re-reading the timeline. No
    // fetch ran, so `received` is empty and every event fires exactly once.
    //
    // A TTL-fresh cache entry is current evidence in its own right: requiring a
    // live fetch here would make a second non-forced prime report "failed" for
    // a perfectly healthy listing.
    onEvidence?.("cache-valid");
    for (const event of cached) {
      onEvent?.(event);
    }
    return cached;
  }

  /**
   * Drop persisted discovery events that can never win a read: superseded
   * versions of replaceable events, and kind-38421 events that are not
   * provider announcements. Discovery evidence is append-only, so without
   * this the store grows forever and a single unrelated publisher on the
   * same kind slows every read (and every bootstrap) down.
   *
   * In-memory query caches still point at events removed here only when they
   * were superseded, so reads are unaffected. Best effort: never throws.
   *
   * @returns Number of events removed
   */
  async pruneSupersededDiscoveryEvents(): Promise<number> {
    const eventStore = await this.ensureEventStore();
    if (!eventStore) return 0;

    let removed = 0;
    try {
      for (const kind of DISCOVERY_KINDS) {
        const rows = eventStore.getTimeline({ kinds: [kind] });
        if (kind === 38421) {
          this.trackEnclavaAddresses(rows);
          // Deleting here is only safe while the followed-address map is known
          // to be durable: an untagged withdrawal is attributed to an origin
          // by that map alone, and after a restart the in-memory copy is gone.
          // If it cannot be confirmed, keep this kind untouched — a stale row
          // costs a re-read, a lost withdrawal costs the guarantee. A client
          // that follows nothing loses nothing, so it still prunes normally.
          if (this.hasTrackedEnclavaAddresses() &&
              !(await this.persistEnclavaTrackedAddresses())) {
            this.logger.warn(
              "pruneSupersededDiscoveryEvents: followed Enclava addresses are not durable; keeping kind 38421 rows",
            );
            continue;
          }
        }
        const accept = kind === 38421
          ? (event: NostrEvent) => this.isProviderListingEvidence(event)
          : undefined;
        // Rows the read dropped are either superseded versions or events the
        // query rejects outright; neither can ever be returned again. An
        // address with no trustworthy version keeps its newest row, so a
        // future-dated event is not destroyed while the clock catches up.
        const keep = new Set<string>();
        for (const group of this.groupByAddress(
          rows.filter((event) => !accept || accept(event))
        )) {
          const winner = group.find((candidate) =>
            this.isNostrEventTrustworthy(candidate)
          );
          keep.add((winner ?? group[0]!).id);
        }
        const staleIds = rows
          .filter((event) => !keep.has(event.id))
          .map((event) => event.id);

        for (let i = 0; i < staleIds.length; i += PRUNE_CHUNK_SIZE) {
          removed += eventStore.removeByFilters({
            ids: staleIds.slice(i, i + PRUNE_CHUNK_SIZE),
          });
        }
      }
    } catch (error) {
      this.logger.warn("pruneSupersededDiscoveryEvents failed:", error);
    }

    return removed;
  }

  /**
   * Fetch current events from live Nostr relays for all tracked kinds
   * (38421 providers, 38425 reviews, 38423 routstr21 models, 38426 mappings, 38427 path policy) and persist them
   * into the event store. Existing events are not replaced — new events are
   * merged in. Call this periodically (e.g. every 21 min) to discover new
   * providers, reviews, model lists, and mappings published since the last fetch.
   */
  async refreshNostrEvents(): Promise<void> {
    const eventStore = await this.ensureEventStore();
    if (!eventStore) {
      this.logger.warn("refreshNostrEvents: no event store configured, skipping");
      return;
    }

    // Independent relay filters share one timeout window. Policy application
    // and pruning must wait for every query (including mappings) to finish.
    await Promise.all([
      this.getNostrEvents(
        { kinds: [38421], limit: 100 }, true, undefined,
        (event) => this.isProviderListingEvidence(event)
      ),
      // Fetch all review labels, including approval -> avoid reversals.
      this.getNostrEvents(
        { kinds: [38425], limit: 500, authors: [this.routstrPubkey] }, true
      ),
      this.getNostrEvents(
        { kinds: [38423], "#d": ["routstr-21-models"], authors: [this.routstrModelsPubkey] }, true
      ),
      this.getNostrEvents(
        { kinds: [38423], "#d": [IMAGE_MODEL_CURATION_D_TAG], authors: [this.routstrImageModelsPubkey] },
        true, undefined, (event) => this.isImageModelCurationEvent(event)
      ),
      this.fetchModelPathWhitelist(true),
    ]);

    // Per-scheduled-pass chatter: the caller reports the pass outcome, so the
    // phase markers stay at `debug` rather than re-printing every 21 minutes.
    this.logger.debug("refreshNostrEvents: live fetch complete");

    const pruned = await this.pruneSupersededDiscoveryEvents();
    if (pruned > 0) {
      this.logger.debug(
        `refreshNostrEvents: pruned ${pruned} superseded discovery event(s)`
      );
    }

    // Re-apply review-based provider disables against the freshly-updated
    // store. A newly published `avoid` review (or an lgtm→avoid reversal) must
    // take effect now, not on the next bootstrap/manual refresh.
    await this.syncReviewedProvidersFromNostr();
  }

  static async init(
    adapter: DiscoveryAdapter,
    config: ModelManagerConfig = {},
    options: { torMode?: boolean; forceRefresh?: boolean } = {}
  ): Promise<ModelManager> {
    const manager = new ModelManager(adapter, config);
    const torMode = options.torMode ?? false;
    const forceRefresh = options.forceRefresh ?? false;
    const providers = await manager.bootstrapProviders(torMode, forceRefresh);
    await manager.fetchModels(providers, forceRefresh);
    return manager;
  }

  /**
   * Bootstrap provider list from the provider directory
   * First tries to fetch from Nostr (kind 30421), falls back to HTTP
   * @param torMode Whether running in Tor context
   * @param forceRefresh Ignore provider cache and refresh provider sources
   * @returns Array of provider base URLs
   * @throws ProviderBootstrapError if all providers fail to fetch
   */
  async bootstrapProviders(
    torMode: boolean = false,
    forceRefresh: boolean = false,
    options: BootstrapOptions = {}
  ): Promise<string[]> {
    // First try cache
    if (!forceRefresh) {
      const cachedUrls = this.adapter.getBaseUrlsList();
      if (cachedUrls.length > 0) {
        const lastUpdate = this.adapter.getBaseUrlsLastUpdate();
        const cacheValid =
          lastUpdate && Date.now() - lastUpdate <= this.cacheTTL;
        // Only when filtering: a saved list that still holds a local URL is out
        // of date, so discovery runs again and stores a clean one.
        const cachedUrlsUsable =
          !this.filterLocalNetworkUrls ||
          cachedUrls.every((url) => this.reachable(url));
        if (cacheValid && cachedUrlsUsable) {
          const filteredCachedUrls = this.filterBaseUrlsForTor(
            cachedUrls,
            torMode
          );
          await Promise.all([
            this.fetchRoutstr21Models(forceRefresh),
            this.fetchModelPathWhitelist(forceRefresh),
            this.syncReviewedProvidersFromNostr(filteredCachedUrls),
          ]);
          return filteredCachedUrls;
        }
      }
    }

    // Try Nostr first (kind 38421)
    try {
      // Independent discovery queries run concurrently; the policy prefetch
      // itself sequences mappings before whitelist validation. Prefetch failures fall back
      // to empty; a broken event store still surfaces via the 38421 query.
      const routstr21Prefetch = this.fetchRoutstr21Models(forceRefresh).catch(
        () => [] as string[]
      );
      const policyPrefetch = this.fetchModelPathWhitelist(forceRefresh).catch(
        () => this.getModelPathWhitelist()
      );
      // Skip the review query when the adapter cannot store its result,
      // matching the wrapper's early return instead of waiting it out.
      const reviewPrefetch = this.adapter.setDisabledProviders
        ? this.fetchReviewLabels(forceRefresh).catch(
            () => new Map<string, string>()
          )
        : Promise.resolve(new Map<string, string>());
      const nostrProviders = await this.bootstrapFromNostr(
        38421,
        torMode,
        forceRefresh,
        options
      );
      if (nostrProviders.length > 0) {
        const filtered = this.filterBaseUrlsForTor(nostrProviders, torMode);
        this.adapter.setBaseUrlsList(filtered);
        this.adapter.setBaseUrlsLastUpdate(Date.now());
        await Promise.all([routstr21Prefetch, policyPrefetch]);
        this.applyReviewDisables(
          filtered,
          this.providerNodePubkeysByUrl,
          await reviewPrefetch
        );
        return filtered;
      }
    } catch (e) {
      this.logger.warn("Nostr bootstrap failed, falling back to HTTP:", e);
    }

    // Fall back to HTTP
    return this.bootstrapFromHttp(torMode, forceRefresh);
  }

  /**
   * Resolve Nostr relay URLs.
   * Returns user-configured relays if set, otherwise the shared defaults.
   */
  private getNostrRelays(): string[] {
    return this.nostrRelays && this.nostrRelays.length > 0
      ? this.nostrRelays
      : DEFAULT_NOSTR_RELAYS;
  }

  /** True when the event's created_at is beyond a sane future-drift window. */
  private isFutureDated(event: NostrEvent): boolean {
    const max = Math.floor(Date.now() / 1000) + MAX_EVENT_FUTURE_DRIFT_SECONDS;
    return event.created_at > max;
  }

  // getTimeline does not verify hydrated records; use the same trust gate for reads and relay events.
  private isNostrEventTrustworthy(event: NostrEvent): boolean {
    let valid = false;
    try {
      valid = verifyEvent(event);
    } catch {
      valid = false;
    }
    if (!valid) {
      this.logger.warn(
        `Nostr: dropping kind ${event.kind} event ${event.id}: invalid signature`
      );
      return false;
    }
    if (this.isFutureDated(event)) {
      this.logger.warn(
        `Nostr: dropping kind ${event.kind} event ${event.id}: created_at ${event.created_at} is too far in the future`
      );
      return false;
    }
    return true;
  }

  /**
   * Collect events for a one-shot query. Resolves once every relay has sent
   * EOSE (connection failures count as EOSE) or after timeoutMs, whichever
   * comes first. Events are deduplicated by id across relays.
   *
   * @returns `settled: true` when the subscription completed on its own (so an
   * empty answer really is empty), and `false` when the timeout fired first —
   * in which case absence of an event proves nothing. Callers that must not
   * treat stale evidence as current need that distinction.
   */
  private async collectNostrEvents(
    filter: Filter,
    relays: string[],
    timeoutMs: number,
    onEvent: (event: NostrEvent) => void
  ): Promise<{ settled: boolean }> {
    if (!this.relayPool) this.relayPool = new RelayPool();
    const pool = this.relayPool;
    const seen = new Set<string>();

    return new Promise<{ settled: boolean }>((resolve) => {
      let done = false;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let subscription: { unsubscribe(): void } | undefined;
      // The stream can complete synchronously (all relays cached/failed), so
      // finish must tolerate timer and subscription not being assigned yet.
      const finish = (completed: boolean) => () => {
        if (done) return;
        done = true;
        settled = completed;
        if (timer !== undefined) clearTimeout(timer);
        subscription?.unsubscribe();
        resolve({ settled });
      };

      subscription = pool.request(relays, filter).subscribe({
        next: (event) => {
          if (seen.has(event.id)) return;
          seen.add(event.id);
          if (!this.isNostrEventTrustworthy(event)) return;
          onEvent(event);
        },
        error: finish(false),
        complete: finish(true),
      });

      if (!done) timer = setTimeout(finish(false), timeoutMs);
    });
  }

  /**
   * Bootstrap providers from Nostr network (kind 38421)
   * @param kind The Nostr kind to fetch
   * @param torMode Whether running in Tor context
   * @returns Array of provider base URLs
   */
  private async bootstrapFromNostr(
    kind: number,
    torMode: boolean,
    forceRefresh: boolean = false,
    options: BootstrapOptions = {}
  ): Promise<string[]> {
    const bases = new Set<string>();
    this.providerNodePubkeysByUrl = new Map();
    const excluded = new Set(
      this.excludeProviderUrls.map((url) => this.normalizeUrl(url))
    );
    let eventsFound = 0;

    const addBase = (url: string, pubkey?: string) => {
      if (!this.reachable(url)) return;
      const isNew = !bases.has(url);
      bases.add(url);
      this.addProviderNode(this.providerNodePubkeysByUrl, url, pubkey);
      // Announce only URLs that survive the caller's final Tor filter, so
      // the callback set matches the returned list by construction.
      if (
        isNew &&
        !excluded.has(url) &&
        this.filterBaseUrlsForTor([url], torMode).length > 0
      ) {
        options.onProvider?.(url);
      }
    };

    // Events are parsed as they arrive so callers can show live progress.
    const collectFromEvent = (event: NostrEvent) => {
      if (event.kind === 38421 && !this.isProviderAnnouncement(event)) return;
      eventsFound += 1;
      options.onEventsFound?.(eventsFound);

      const eventUrls: string[] = [];

      for (const tag of event.tags) {
        if (tag[0] === "u" && typeof tag[1] === "string") {
          eventUrls.push(tag[1]);
        }
      }

      if (eventUrls.length > 0) {
        for (const url of eventUrls) {
          const normalized = this.normalizeUrl(url);
          if (!torMode || normalized.includes(".onion")) {
            addBase(normalized, event.pubkey);
          }
        }
        return;
      }

      try {
        const content = JSON.parse(event.content);
        const providers = Array.isArray(content)
          ? content
          : content.providers || [];

        for (const p of providers) {
          const endpoints = this.getProviderEndpoints(p, torMode);
          for (const endpoint of endpoints) {
            addBase(endpoint, event.pubkey);
          }
        }
      } catch {
        try {
          const providers = JSON.parse(event.content);
          if (Array.isArray(providers)) {
            for (const p of providers) {
              const endpoints = this.getProviderEndpoints(p, torMode);
              for (const endpoint of endpoints) {
                addBase(endpoint, event.pubkey);
              }
            }
          }
        } catch {
          this.logger.warn(
            "NostrBootstrap: failed to parse event content:",
            event.id
          );
        }
      }
    };

    await this.getNostrEvents(
      { kinds: [kind], limit: 100 },
      forceRefresh,
      collectFromEvent,
      kind === 38421
        ? (event) => this.isProviderListingEvidence(event)
        : undefined
    );

    // Add additional configured providers
    for (const url of this.includeProviderUrls) {
      const normalized = this.normalizeUrl(url);
      if (!torMode || normalized.includes(".onion")) {
        bases.add(normalized);
      }
    }

    const result = Array.from(bases).filter((base) => !excluded.has(base));

    return result;
  }

  /**
   * Bootstrap providers from HTTP endpoint
   * @param torMode Whether running in Tor context
   * @param forceRefresh Ignore routstr21 cache and fetch fresh data
   * @returns Array of provider base URLs
   */
  private async bootstrapFromHttp(
    torMode: boolean,
    forceRefresh: boolean = false
  ): Promise<string[]> {
    try {
      const res = await fetch(this.providerDirectoryUrl);
      if (!res.ok) {
        throw new Error(`Failed to fetch providers: ${res.status}`);
      }

      const data = await res.json();
      const providers = Array.isArray(data?.providers) ? data.providers : [];

      const bases = new Set<string>();
      this.providerNodePubkeysByUrl = new Map();
      for (const p of providers) {
        const endpoints = this.getProviderEndpoints(p, torMode);
        for (const endpoint of endpoints) {
          if (!this.reachable(endpoint)) continue;
          bases.add(endpoint);
          this.addProviderNode(this.providerNodePubkeysByUrl, endpoint, p?.pubkey);
        }
      }

      for (const url of this.includeProviderUrls) {
        const normalized = this.normalizeUrl(url);
        if (!torMode || normalized.includes(".onion")) {
          bases.add(normalized);
        }
      }

      const excluded = new Set(
        this.excludeProviderUrls.map((url) => this.normalizeUrl(url))
      );

      const list = Array.from(bases).filter((base) => !excluded.has(base));

      if (list.length > 0) {
        this.adapter.setBaseUrlsList(list);
        this.adapter.setBaseUrlsLastUpdate(Date.now());
        await Promise.all([
          this.fetchRoutstr21Models(forceRefresh),
          this.fetchModelPathWhitelist(forceRefresh),
          this.syncReviewedProvidersFromNostr(
            list,
            this.providerNodePubkeysByUrl,
            forceRefresh
          ),
        ]);
      }

      return list;
    } catch (e) {
      this.logger.error("Failed to bootstrap providers", e);
      throw new ProviderBootstrapError([], `Provider bootstrap failed: ${e}`);
    }
  }

  /**
   * Fetch Routstr review events from Nostr (kind 38425) and disable providers
   * whose 38421 node pubkey does not have a positive review (`lgtm` and friends)
   * or whose latest review is negative (`avoid` and friends).
   *
   * Review events are expected to have:
   * - `node`: the reviewed 38421 provider event pubkey
   * - `t`: review label, where `lgtm`/`lgtm2`/`trusted`/`verified` mean the node
   *   looks good and `avoid`/`suspicious`/`blacklisted`/`removed` mean it is unsafe
   *
   * Kind 38425 is not replaceable, so several review events can exist for one
   * node; the newest event (by `created_at`) is authoritative.
   *
   * Fails CLOSED: when reviews (or 38421 node metadata) are unavailable,
   * providers are treated as unreviewed and disabled, not left enabled.
   * Manually re-enabled providers are exempt.
   *
   * @param baseUrls Current provider base URLs to evaluate
   * @param providerNodes Pre-built index; rebuilt from the store when omitted
   * @param forceRefresh Re-query relays for the index and the review events
   * @param options See {@link ReviewSyncOptions}
   * @returns Array of provider base URLs disabled by the review set
   */
  async syncReviewedProvidersFromNostr(
    baseUrls: string[] = this.adapter.getBaseUrlsList(),
    providerNodes?: Map<string, Set<string>>,
    forceRefresh: boolean = false,
    options: ReviewSyncOptions = {}
  ): Promise<string[] | null> {
    if (baseUrls.length === 0) return null;

    if (!this.adapter.setDisabledProviders) {
      this.logger.warn(
        "NostrReviews: adapter does not support setDisabledProviders; skipping provider disable sync"
      );
      return null;
    }

    if (!providerNodes || providerNodes.size === 0) {
      providerNodes = await this.rebuildProviderNodesFromStore(forceRefresh);
      const unknown =
        providerNodes.size > 0
          ? baseUrls.filter((url) => !providerNodes!.has(this.normalizeUrl(url)))
          : [];
      if (!forceRefresh && unknown.length > 0) {
        if (options.allowNetworkRefresh === false) {
          // A policy read must not become a relay round-trip. The verdict is
          // unchanged: an announcement the store has never seen is one the
          // refresh would not resolve either when relays do not have it, and an
          // unresolved provider fails closed below.
          this.logger.debug(
            `NostrReviews: ${unknown.length} base URL(s) have no stored kind-38421 announcement; ` +
              `evaluating them as unreviewed without a relay refresh (${unknown
                .slice(0, 3)
                .join(", ")}${unknown.length > 3 ? ", ..." : ""})`
          );
        } else {
          providerNodes = await this.rebuildProviderNodesFromStore(true);
        }
      }
      this.providerNodePubkeysByUrl = providerNodes;
    }

    const reviewLabels = await this.fetchReviewLabels(forceRefresh);
    return this.applyReviewDisables(baseUrls, providerNodes, reviewLabels);
  }

  /**
   * Review labels that enable a node by default (`lgtm` and friends).
   * Exposed so callers never hardcode the default set.
   */
  getDefaultEnabledReviewLabels(): string[] {
    return [...DEFAULT_ENABLED_REVIEW_LABELS];
  }

  /**
   * Review labels the user opted into on top of the defaults (e.g. `sandbox`).
   * Empty until configured: these labels do NOT enable a node by themselves.
   */
  getUserEnabledReviewLabels(): string[] {
    return normalizeReviewLabels(
      this.adapter.getUserEnabledReviewLabels?.() ?? []
    );
  }

  /**
   * Effective enable labels: {@link getDefaultEnabledReviewLabels} ∪
   * {@link getUserEnabledReviewLabels}. A node is enabled by the review sync
   * only when its latest label is in this set (and it is not negatively
   * labelled).
   */
  getEnabledReviewLabels(): string[] {
    return [
      ...new Set([
        ...this.getDefaultEnabledReviewLabels(),
        ...this.getUserEnabledReviewLabels(),
      ]),
    ];
  }

  /**
   * Replace the user-enabled review label set. Persisted by the adapter, so an
   * opt-in such as `sandbox` survives restarts and applies to nodes discovered
   * later. Returns the normalised, stored list.
   */
  setUserEnabledReviewLabels(labels: string[]): string[] {
    if (!this.adapter.setUserEnabledReviewLabels) {
      this.logger.warn(
        "setUserEnabledReviewLabels: adapter does not support user-enabled review labels; ignoring"
      );
      return this.getUserEnabledReviewLabels();
    }
    const normalized = normalizeReviewLabels(labels);
    this.adapter.setUserEnabledReviewLabels(normalized);
    return normalized;
  }

  /**
   * Opt a single review label (e.g. `sandbox`) in. Returns the resulting set.
   */
  addUserEnabledReviewLabel(label: string): string[] {
    return this.setUserEnabledReviewLabels([
      ...this.getUserEnabledReviewLabels(),
      label,
    ]);
  }

  /**
   * Opt a single review label out. Returns the resulting set. Removing a
   * default label here has no effect (defaults are always enabled).
   */
  removeUserEnabledReviewLabel(label: string): string[] {
    const target = normalizeReviewLabel(label);
    return this.setUserEnabledReviewLabels(
      this.getUserEnabledReviewLabels().filter((entry) => entry !== target)
    );
  }

  /**
   * Provider/review index over the trusted store: provider URL -> advertising
   * node pubkeys, the stored kind-38425 review events, and each node's latest
   * label. Built from the same evidence (and trust gates) as the review sync,
   * so callers do not re-derive provider/review parsing.
   */
  async getProviderReviewIndex(
    forceRefresh: boolean = false
  ): Promise<ProviderReviewIndex> {
    const providerNodes = await this.rebuildProviderNodesFromStore(forceRefresh);
    this.providerNodePubkeysByUrl = providerNodes;
    const reviewEvents = await this.getNostrEvents(
      { kinds: [38425], limit: 500, authors: [this.routstrPubkey] },
      forceRefresh
    );
    return {
      providerNodes,
      reviewEvents,
      latestLabelByNode: latestReviewLabelsByNode(reviewEvents),
    };
  }

  /** The release signer this client admits: the same pubkey its reviews come from. */
  getReleasePubkey(): string {
    return this.routstrPubkey;
  }

  /** Require the same adapter instance for discovery and Node routing. */
  usesDiscoveryAdapter(adapter: DiscoveryAdapter): boolean {
    return this.adapter === adapter;
  }

  /**
   * Keep this origin's listings even when one stops advertising its provider
   * URL. Tracked per origin rather than per coordinate: an operator publishes
   * the listing, not its address.
   */
  trackEnclavaOrigin(origin: string): void {
    assertCanonicalOrigin(origin);
    this.enclavaOrigins.add(origin);
    // A restored entry exists only so a withdrawal can still be fetched for an
    // origin this client follows; it is not a claim that the listing admitted.
    this.restoreEnclavaTrackedAddresses();
  }

  /** Relay filter for every 38421 that could claim this origin by advertising it. */
  private enclavaListingFilter(origin: string): Filter {
    return { kinds: [38421], "#u": [origin, `${origin}/`] };
  }

  /** A 38421 is this origin's listing when its newest version advertises the origin and claims the enclave scheme for it. */
  private isEnclavaListingFor(event: NostrEvent, origin: string): boolean {
    return enclavaListingClaims(event, origin);
  }

  /**
   * One cursor per relay: their event histories may be disjoint. A merged
   * response's oldest timestamp could jump over a different relay's next page.
   * Partial results remain useful signed candidates, never evidence of absence.
   */
  private async primeEnclavaReleases(author: string, forceRefresh: boolean): Promise<void> {
    const store = (await this.ensureEventStore()) ?? this.memoryEventStore;
    if (!this.relayPool) this.relayPool = new RelayPool();
    const pool = this.relayPool;
    await Promise.all(this.getNostrRelays().map(async url => {
      const key = JSON.stringify([author, url]);
      const lastScan = this.releaseScanTimes.get(key);
      if (!forceRefresh && lastScan !== undefined && lastScan <= Date.now() && Date.now() - lastScan <= this.cacheTTL) return;
      const inflight = this.releaseScans.get(key);
      if (inflight) return inflight;
      const scan = this.scanReleaseRelay(pool, url, author, store).then(status => {
        if (status === "complete") this.releaseScanTimes.set(key, Date.now());
        else if (status === "partial") {
          this.releaseScanTimes.delete(key);
          this.logger.warn(`Enclava: incomplete release history from ${url}; retaining signed events for ${author}, retry on next prime`);
        }
      }).finally(() => this.releaseScans.delete(key));
      this.releaseScans.set(key, scan);
      return scan;
    }));
  }

  private async scanReleaseRelay(pool: RelayPool, url: string, author: string, store: EventStore) {
    const deadline = performance.now() + RELEASE_SCAN_BUDGET_MS;
    let until: number | undefined;
    let limit = RELEASE_PAGE_SIZE;
    for (let page = 0; page < RELEASE_MAX_PAGES; page++) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      const filter: Filter = { kinds: [ENCLAVA_RELEASE_KIND], authors: [author], limit, ...(until === undefined ? {} : { until }) };
      let oldest = Infinity;
      let received: number;
      try {
        // A group request converts individual errors to EOSE. Use the relay
        // directly so a disconnect/timeout does not cache a partial history.
        received = await lastValueFrom(pool.relay(url).request(filter).pipe(
          take(limit + 1),
          tap(event => {
            if (event.kind !== ENCLAVA_RELEASE_KIND || event.pubkey !== author ||
                (until !== undefined && event.created_at > until) || !this.isNostrEventTrustworthy(event)) return;
            oldest = Math.min(oldest, event.created_at);
            this.storeDiscoveryEvent(store, event); // immutable IDs deduplicate on overlap
          }),
          count(), timeout(Math.min(remaining, NOSTR_QUERY_TIMEOUT_MS)),
        ));
      } catch { return "partial"; }
      if (received < limit) return page === 0 && !Number.isFinite(oldest) ? "empty" : "complete";
      if (!Number.isFinite(oldest) || received > limit) break; // no trustworthy cursor, or relay ignored limit
      if (oldest === until) {
        // `until` is inclusive and there's no NIP-01 cursor within a second.
        // Widen to collect ties, not `until - 1` which silently drops some.
        if (limit === RELEASE_MAX_TIED_PAGE_SIZE) break;
        limit = Math.min(limit * 2, RELEASE_MAX_TIED_PAGE_SIZE);
      } else {
        until = oldest;
        limit = RELEASE_PAGE_SIZE;
      }
    }
    return "partial";
  }

  /**
   * Refresh this origin's signed listings and the release signer's recent
   * releases so request-time resolution is store-only.
   *
   * Nothing here is pinned in advance. Any node may publish a 38421 claiming
   * `["attestation","enclava-tee",origin]`, and the listing is self-signed: its
   * own `d` tag is what binds it. Two queries run, because they answer
   * different questions:
   *
   * - by `#u`, to discover claims for this origin that the client has not seen;
   * - by `authors` + `#d` for every address already admitted, because a
   *   replaceable listing that withdraws drops its `u` tags. A `#u` query can
   *   never return such a version, so a withdrawal would otherwise only ever
   *   arrive through a general refresh — and `required` would keep trusting a
   *   retired listing for up to a full refresh cycle.
   *
   * `admissionPolicy` decides which reads may offer an unreviewed claim, and is
   * passed through to the final read so a cold `required` attempt sees the same
   * candidates a warm one would. It never changes what is fetched or tracked.
   */
  async primeEnclavaIdentity(
    origin: string, releasePubkey: string, forceRefresh = false,
    admissionPolicy: EnclavaAdmissionPolicy = "reviewed",
  ): Promise<void> {
    // Open the persistent store before the first scan. A cold instance has no
    // `eventStore` yet, so scanning `?? memoryEventStore` here would read an
    // empty memory store and conclude that nothing is known — exactly the
    // restart case this seeding exists for.
    const store = (await this.ensureEventStore()) ?? this.memoryEventStore;
    // Seed from the *store*, not just this instance's memory. A restarted
    // client keeps the persisted listing but loses the in-memory address set,
    // and an untagged withdrawal can only be found by its address. Without
    // this union a forced prime sent no exact query at all and the retired
    // listing stayed admitted for a whole refresh cycle.
    const known = new Set(this.enclavaKnownAddresses(origin));
    for (const row of store.getTimeline({ kinds: [38421] })) {
      if (row.kind === 38421 && this.isEnclavaListingFor(row, origin)) {
        const address = enclavaStorageAddressOf(row);
        known.add(address);
        this.trackEnclavaAddress(origin, address);
      }
    }

    // Discover new claims first, then chase every address exactly once. The
    // two must be sequenced, not concurrent: a claim that only this pass's `#u`
    // query reveals would otherwise be used without its exact lookup, so its
    // own newer withdrawal (which carries no `u` tag) could not be seen in the
    // same pass. Reads stay store-only after the fetch, so the second phase sees
    // what the first one stored.
    const [claims] = await Promise.all([
      this.getNostrEvents(
        this.enclavaListingFilter(origin), forceRefresh, undefined,
        event => event.kind === 38421 && this.isEnclavaListingFor(event, origin),
      ),
      this.fetchReviewLabels(forceRefresh),
      this.primeEnclavaReleases(releasePubkey, forceRefresh),
    ]);
    for (const claim of claims) {
      const address = enclavaStorageAddressOf(claim);
      if (known.has(address)) continue;
      known.add(address);
      this.trackEnclavaAddress(origin, address);
    }

    const refreshed = await this.primeEnclavaAddressVersions(origin, [...known], forceRefresh);

    if (claims.length === 0 && refreshed.confirmed.size === 0 && refreshed.unconfirmed.size === 0) {
      throw new Error("Signed Enclava provider announcement not found");
    }
    // An address this pass could not read keeps its stored version but is not
    // current. It must not be offered for routing, or a timed-out relay would
    // look the same as a verified withdrawal and a stale listing would keep
    // serving paid traffic.
    if (refreshed.unconfirmed.size > 0) {
      this.logger.debug(
        `Enclava: ${refreshed.unconfirmed.size} tracked address(es) for ${origin} not confirmed this pass`,
      );
    }
    this.readEnclavaIdentity(origin, releasePubkey, admissionPolicy);
  }

  /**
   * Fetch the newest version of each already-admitted address, including one
   * that no longer advertises its origin. Exact `authors` + `#d` addressing is
   * what makes an untagged withdrawal reachable at all; one query per address,
   * because a combined filter is a cross product that would pull unrelated
   * identifiers from another author.
   */
  private async primeEnclavaAddressVersions(
    origin: string, addresses: readonly string[], forceRefresh: boolean,
  ): Promise<{ confirmed: Set<string>; unconfirmed: Set<string> }> {
    const parseable = addresses.map(address => {
      const separator = address.indexOf(":");
      if (separator <= 0) return undefined;
      const author = address.slice(0, separator);
      const identifier = address.slice(separator + 1);
      if (!author || !identifier) return undefined;
      return { address, author, identifier };
    }).filter((entry): entry is { address: string; author: string; identifier: string } => entry !== undefined)
      .sort((a, b) => a.address.localeCompare(b.address));

    const confirmed = new Set<string>();
    const unconfirmed = new Set<string>();

    // Bounded *and* fair. Slicing from the front meant the same first 32
    // addresses were polled on every pass while the rest were never read at
    // all, so their stored versions stayed permanently unverified. The cursor
    // advances by the number actually queried, so a large set is covered over
    // successive primes.
    const start = parseable.length <= ENCLAVA_ADDRESS_QUERY_LIMIT
      ? 0
      : (this.enclavaBudgetCursor.get(origin) ?? 0) % parseable.length;
    const budgeted = [...parseable.slice(start), ...parseable.slice(0, start)]
      .slice(0, ENCLAVA_ADDRESS_QUERY_LIMIT);
    this.enclavaBudgetCursor.set(origin, (start + budgeted.length) % Math.max(parseable.length, 1));

    // Everything not reached this pass is unconfirmed, not refreshed: its
    // stored version survives, but must not be treated as current.
    const reached = new Set(budgeted.map(entry => entry.address));
    for (const entry of parseable) {
      if (!reached.has(entry.address)) unconfirmed.add(entry.address);
    }

    for (let i = 0; i < budgeted.length; i += ENCLAVA_ADDRESS_QUERY_CONCURRENCY) {
      const batch = budgeted.slice(i, i + ENCLAVA_ADDRESS_QUERY_CONCURRENCY);
      const results = await Promise.allSettled(batch.map(async ({ address, author, identifier }) => {
        // Boxed so the callback's write is visible to the compiler: a captured
        // `let` assigned only inside a closure is narrowed to its initial value.
        const reported: { evidence: EnclavaQueryEvidence } = { evidence: "failed" };
        const events = await this.getNostrEvents(
          { kinds: [38421], authors: [author], "#d": [identifier] }, forceRefresh, undefined,
          // Group by the store's address, not the strict listing shape: a newer
          // version with a malformed `d` still supersedes the older one. It is
          // then refused when the winning version is validated, which is what
          // makes a broken update take effect instead of vanishing.
          event => event.kind === 38421 && enclavaStorageAddressOf(event) === address,
          [],
          undefined,
          evidence => { reported.evidence = evidence; },
        );
        return { address, events, evidence: reported.evidence };
      }));
      for (const [index, result] of results.entries()) {
        // Only `cache-valid` and `live-evidence` are current. `live-empty` is not
        // proof of absence — the relay stream can complete because every
        // connection failed — and `failed` returned no answer at all. Either way
        // the stored version stays unconfirmed and must not be offered for
        // routing, but the two are named separately so a log can tell a mute
        // relay from a withdrawn deployment.
        if (result.status === "fulfilled" && isCurrentEvidence(result.value.evidence)) {
          confirmed.add(result.value.address);
          unconfirmed.delete(result.value.address);
        } else if (result.status === "fulfilled") {
          unconfirmed.add(result.value.address);
          this.logger.debug(
            `Enclava: address ${result.value.address} left unconfirmed (${result.value.evidence}); keeping its stored version out of routing`,
          );
        } else {
          // A rejected query never produced a value, so the address comes from
          // the batch entry at the same index.
          const rejected = batch[index];
          if (rejected) unconfirmed.add(rejected.address);
          this.logger.debug("Enclava address refresh failed:", result.reason);
        }
      }
    }

    this.enclavaUnrefreshed.set(origin, unconfirmed);
    return { confirmed, unconfirmed };
  }

  /** Addresses this client currently follows for an origin. */
  private enclavaKnownAddresses(origin: string): string[] {
    return [...(this.enclavaAdmitted.get(origin) ?? [])];
  }

  /**
   * The one review verdict `required` mode may override: "this URL has no
   * positive label".
   *
   * Called only for an origin that already publishes an enclave claim, this
   * answers whether the *effective* disable is nothing but that missing label.
   * It returns false for every other reason a URL can be unusable, because
   * those are not review verdicts and attestation must not overrule them:
   *
   * - a manual disable is the operator's own instruction;
   * - a negative label on **any** node advertising the URL is a finding about
   *   the deployment, and one node's `lgtm` cannot cancel it;
   * - `excludeProviderUrls` is discovery policy, unrelated to reviews entirely.
   *
   * Synchronous and store-only, so the routing callbacks that need it on a hot
   * path do not become async.
   */
  enclavaReviewDisableIsOverridable(baseUrl: string): boolean {
    // Accepts a base URL as well as an origin: routing callbacks hand over
    // whichever their caller had, and comparing a URL to a bare origin is how
    // a manual disable would silently stop blocking.
    let origin: string;
    try { origin = new URL(this.normalizeUrl(baseUrl)).origin; }
    catch { return false; }
    const url = this.normalizeUrl(baseUrl);
    if (this.excludeProviderUrls.some(base => this.normalizeUrl(base) === url)) return false;
    const sameOrigin = (base: string) => {
      try { return new URL(this.normalizeUrl(base)).origin === origin; }
      catch { return false; }
    };
    if ((this.adapter.getManuallyDisabledProviders?.() ?? []).some(sameOrigin)) return false;
    // A negative label is a refusal in its own right, whatever the review sync
    // did with the URL this cycle. Read the same union admission uses: the
    // review index can lag a finding that arrived after the last sync, so an
    // index-only read here would re-admit a URL admission would refuse.
    const labels = latestReviewLabelsByNode(this.readStoredEvents(
      this.eventStore ?? this.memoryEventStore, { kinds: [38425], authors: [this.routstrPubkey] },
    ));
    return !this.enclavaOriginHasNegativeReview(origin, labels);
  }

  /**
   * Origins that currently have a stored listing claiming the enclave scheme.
   *
   * This is the routing answer to "may this origin be appraised at all?" and it
   * is deliberately about *claims*, not approval: policy, review state and the
   * live proof are decided later. Reads the local store only.
   *
   * One pass over the listings. An earlier version asked
   * `enclavaHasClaimFromNewest` per origin, which re-read the whole timeline for
   * each one — 49 ms at 300 listings on a path that runs once per provider per
   * dispatch. This is memoized *nowhere*: the store can be mutated directly by
   * the caller (tests and hosts add events without going through this class), so
   * any revision counter here would go stale and a stale answer decides whether
   * a request is dispatched attested. Collapsing per address in one pass is
   * cheap enough to recompute.
   */
  enclavaClaimedOrigins(): ReadonlySet<string> {
    const store = this.eventStore ?? this.memoryEventStore;
    // Newest version per signed address, using the store's own address
    // semantics (author + first `d`) so a withdrawal supersedes its listing.
    const newestByAddress = new Map<string, NostrEvent>();
    const rows = store.getTimeline({ kinds: [38421] });
    for (const row of rows) {
      if (row.kind !== 38421) continue;
      const address = enclavaStorageAddressOf(row);
      const seen = newestByAddress.get(address);
      if (!seen || row.created_at > seen.created_at ||
          (row.created_at === seen.created_at && row.id < seen.id)) {
        newestByAddress.set(address, row);
      }
    }
    const claimed = new Set<string>();
    for (const newest of newestByAddress.values()) {
      if (!newest.tags.some(tag => tag[0] === "attestation" && tag[1] === "enclava-tee" &&
        typeof tag[2] === "string" && tag[2])) continue;
      for (const tag of newest.tags) {
        if (tag[0] !== "attestation" || tag[1] !== "enclava-tee" || typeof tag[2] !== "string") continue;
        if (!tag[2]) continue;
        // A claiming version must still advertise that origin; the same pass
        // enforces it instead of re-reading the timeline per origin.
        if (this.isEnclavaListingFor(newest, tag[2])) claimed.add(tag[2]);
      }
    }
    return claimed;
  }

  /**
   * Whether this client holds a release signed by the admitted signer that
   * could authorize *some* proof.
   *
   * Readiness needs this, and "a release" is not enough: only an unexpired
   * `routstr.enclava-image-release.v2` with a valid platform profile can
   * authorize anything. A store holding just a legacy `v1` record used to
   * satisfy this check and suppress the one prime that would fetch the `v2`
   * release, so the first request then failed with a misleading "no signed
   * release matches". Expiry is evaluated now, not at write time. Reads the
   * local store only.
   */
  hasAuthorizableEnclavaRelease(releasePubkey: string): boolean {
    const store = this.eventStore ?? this.memoryEventStore;
    return this.readStoredEvents(store, { kinds: [ENCLAVA_RELEASE_KIND], authors: [releasePubkey] },
      event => event.kind === ENCLAVA_RELEASE_KIND && event.pubkey === releasePubkey)
      .some(event => {
        try {
          verifyEnclavaRelease(event, event.id, releasePubkey);
          return true;
        } catch {
          return false;
        }
      });
  }

  /**
   * The stored versions that could speak for this origin, newest version per
   * signed address, with withdrawals kept so they can be refused rather than
   * filtered away. Reads the local store only.
   */
  private enclavaAddressVersions(
    store: EventStore, origin: string,
  ): Array<{ address: string; newest: NostrEvent; claims: boolean }> {
    // Collapse each candidate address to its newest version *before* requiring
    // the claim. Filtering on the claim first would resurrect an older version
    // of an address that has since withdrawn, letting a retired listing stay
    // admitted. Candidates are the addresses already admitted for this origin
    // plus any address whose stored history claims it.
    //
    // Membership and collapsing use the store's address (`getReplaceableIdentifier`:
    // author plus the first `d`), because that is what makes a newer version
    // supersede an older one. A malformed newer version therefore wins its
    // address here and is refused later by the strict listing check, instead of
    // being filtered out while the older valid version keeps serving.
    const known = new Set(this.enclavaKnownAddresses(origin));
    for (const row of store.getTimeline({ kinds: [38421] })) {
      if (this.isEnclavaListingFor(row, origin)) known.add(enclavaStorageAddressOf(row));
    }
    if (known.size === 0) return [];
    return this.readStoredEvents(
      store,
      { kinds: [38421] },
      event => known.has(enclavaStorageAddressOf(event)),
    ).map(newest => ({
      address: enclavaStorageAddressOf(newest),
      newest,
      claims: this.isEnclavaListingFor(newest, origin),
    }));
  }

  /**
   * Whether this listing is currently admissible for this origin under the
   * configured policy, ignoring its signature (callers verify that separately).
   *
   * A risk label always blocks — and blocks the *origin*, not just the listing
   * that carries it. A `38421` binds an author to an address, never to a URL,
   * so two keys may advertise one origin; a negative review of either is a
   * finding about the deployment at that URL. It outranks an operator's manual
   * enable, which is a statement about the URL's review state, not a rebuttal
   * of a specific risk report.
   *
   * Beyond that, the policy decides:
   *
   * - `attested` (mode `required`): a valid claim is enough. The live proof is
   *   the admission decision, so an unreviewed node is a candidate rather than
   *   a refusal — this is the whole point of "prove it" routing.
   * - `reviewed` (mode `auto` and every non-enclave caller): a positive label
   *   or an explicit manual enable is required, exactly as before. Absence of
   *   review must not silently start appraising nodes nobody vetted.
   */
  private isEnclavaCandidateAdmitted(
    origin: string, announcement: NostrEvent, labels: Map<string, string>, manuallyEnabled: boolean,
    policy: EnclavaAdmissionPolicy,
  ): boolean {
    if (this.enclavaOriginHasNegativeReview(origin, labels)) return false;
    // An explicit manual enable is the operator's own trust decision for this
    // URL, so it can stand in for a missing or disabled review label.
    if (manuallyEnabled) return true;
    if (policy === "attested") return true;
    return this.getEnabledReviewLabels().includes(labels.get(announcement.pubkey) ?? "");
  }

  /**
   * Whether any node claiming this origin carries a negative review.
   *
   * Any signer counts. Admission by listing author alone would let a second,
   * honest-looking claim at the same URL outvote an `avoid` on a sibling claim,
   * which is the wrong way round: the risk finding is about the deployment at
   * this URL, and no per-listing read can scope it away.
   */
  private enclavaOriginHasNegativeReview(origin: string, labels: Map<string, string>): boolean {
    for (const author of this.enclavaClaimingAuthors(origin)) {
      if (NEGATIVE_REVIEW_LABELS.has(labels.get(author) ?? "")) return true;
    }
    return false;
  }

  /**
   * Every author whose *current* listing claims this origin, plus the review
   * index's nodes for it.
   *
   * "Current" is the point: each candidate address is collapsed to its newest
   * version first, and only an address that still claims the origin counts. An
   * author whose listing was replaced by a withdrawal is not a claimant any
   * more, so a historical `avoid` on it cannot block the URL forever. Tracking
   * a listing for pruning is not a claim, and is deliberately not consulted
   * here.
   *
   * Both remaining sources are needed. The index is built by the review sync
   * and can lag a review that arrived afterwards, so it alone would ignore a
   * fresh `avoid`. The stored claims alone would miss a node the index knows
   * about whose listing is no longer the newest version. Admission reads this
   * union, so a risk finding on any current claimant blocks the URL.
   * Store-only.
   */
  private enclavaClaimingAuthors(origin: string): ReadonlySet<string> {
    const store = this.eventStore ?? this.memoryEventStore;
    const versions = this.enclavaAddressVersions(store, origin);
    const authors = new Set<string>();
    for (const version of versions) {
      if (version.claims) authors.add(version.newest.pubkey);
    }
    // The review index is URL -> authors and is rebuilt from live announcements,
    // so it can still list an author whose newest version withdrew. Only an
    // author whose current version claims this origin is a claimant: an index
    // entry alone would keep a historical `avoid` blocking forever.
    const current = new Set(versions.map(version => version.newest.pubkey));
    for (const node of this.providerNodePubkeysByUrl.get(this.normalizeUrl(origin)) ?? []) {
      if (current.has(node)) authors.add(node);
    }
    return authors;
  }

  /**
   * Every listing that is currently admissible for this origin, newest first,
   * with the live-proof decision left to the caller.
   *
   * This is the multi-candidate read. It returns *policy-filtered current
   * claims*, not merely valid signatures, because two independent keys may sign
   * a claim naming one URL and a signature cannot say which of them serves the
   * enclave. Each entry:
   *
   * - passed signature and structurally verifies as this origin's listing;
   * - is the newest version of its own signed address, so a replaced claim is
   *   never offered;
   * - is admitted by {@link isEnclavaCandidateAdmitted} — a `38421` whose newest
   *   version dropped its tags is not offered at all;
   * - carries the release signer's stored releases, so request time resolves a
   *   release by the digest the enclave attests instead of fetching.
   *
   * Nothing here picks a winner and nothing here writes provider bytes: the
   * transport appraises candidates in order and the first that proves itself is
   * used. Reads the local store only, so it is safe on a hot path.
   */
  readEnclavaCandidates(
    origin: string, releasePubkey: string, policy: EnclavaAdmissionPolicy = "reviewed",
  ): Array<{ announcement: NostrEvent; coordinate: string; releases: NostrEvent[] }> {
    const store = this.eventStore ?? this.memoryEventStore;
    this.assertEnclavaAddressable(origin, policy);
    const versions = this.enclavaAddressVersions(store, origin);
    if (versions.length === 0) {
      throw new EnclavaIdentityError(
        "ENCLAVA_IDENTITY_NOT_FOUND",
        "Signed Enclava provider announcement not found; prime Enclava discovery",
      );
    }
    const labels = latestReviewLabelsByNode(this.readStoredEvents(store, {
      kinds: [38425], authors: [this.routstrPubkey],
    }));
    const manuallyEnabled = (this.adapter.getManuallyEnabledProviders?.() ?? []).some(base => {
      try { return new URL(this.normalizeUrl(base)).origin === origin; }
      catch { return false; }
    });
    // Releases are stored per admitted signer; resolution happens per request.
    const releases = this.readStoredEvents(store, { kinds: [ENCLAVA_RELEASE_KIND], authors: [releasePubkey] },
      event => event.kind === ENCLAVA_RELEASE_KIND && event.pubkey === releasePubkey);

    // A claim that does not structurally verify is not evidence about this
    // origin, so it is skipped rather than failing the read: one malformed
    // event from an unrelated key must not deny the node that does verify.
    let invalid: unknown;
    const admitted: Array<{ announcement: NostrEvent; coordinate: string; releases: NostrEvent[] }> = [];
    // An address whose newest version could not be confirmed at the relays is
    // not current evidence. Its stored version survives, but offering it for
    // routing would make a timed-out relay indistinguishable from a listing
    // that is genuinely still valid.
    const unconfirmed = this.enclavaUnrefreshed.get(origin);
    let unconfirmedOnly = false;
    for (const { address, newest, claims } of versions) {
      if (!claims) continue;
      if (unconfirmed?.has(address)) { unconfirmedOnly = true; continue; }
      let coordinate: string;
      try {
        coordinate = enclavaCoordinateOf(newest);
        verifyEnclavaListing(newest, coordinate, origin);
      } catch (cause) {
        invalid ??= cause;
        continue;
      }
      if (!this.isEnclavaCandidateAdmitted(origin, newest, labels, manuallyEnabled, policy)) continue;
      admitted.push({ announcement: newest, coordinate, releases });
    }
    if (admitted.length === 0) {
      if (invalid instanceof Error) throw invalid;
      // A listing this pass could not confirm is a different answer from "this
      // origin was withdrawn" or "nothing is reviewed": it means try again,
      // not that the node is gone.
      if (unconfirmedOnly) {
        throw new EnclavaIdentityError(
          "ENCLAVA_IDENTITY_UNCONFIRMED",
          `Enclava provider listing could not be re-confirmed at the relays for ${origin}`,
        );
      }
      // Distinguish "this address retired itself" from "nothing is reviewed".
      // Both refuse, but only one of them is about the operator's policy, and a
      // caller chasing the wrong one wastes a review cycle.
      if (versions.every(version => !version.claims)) {
        throw new EnclavaIdentityError(
          "ENCLAVA_IDENTITY_WITHDRAWN",
          `Signed Enclava provider announcement was withdrawn for ${origin}`,
        );
      }
      throw new EnclavaIdentityError(
        "ENCLAVA_IDENTITY_UNREVIEWED",
        "Enclava provider is missing an enabled review or has a negative review",
      );
    }
    // Content order only: newest claim first, id as a stable tiebreak. No author
    // and no arrival order participates, so an unrelated key's claim can neither
    // lead nor displace; the appraisal decides which candidate is real.
    // Follow *every* offered address, not just the first. Each one is a claim
    // the transport may appraise, so each one must stay reachable by address
    // when it is later withdrawn; tracking only the winner would leave the
    // others' withdrawals invisible until a general refresh.
    for (const candidate of admitted) {
      this.admitEnclavaAddress(origin, enclavaStorageAddressOf(candidate.announcement));
    }
    return admitted.sort((a, b) =>
      b.announcement.created_at - a.announcement.created_at ||
      a.announcement.id.localeCompare(b.announcement.id));
  }

  /**
   * The single highest-ranked candidate. Callers able to try more than one
   * should prefer {@link readEnclavaCandidates}: two honest claims for one URL
   * are distinguishable only by live proof.
   */
  readEnclavaIdentity(
    origin: string, releasePubkey: string, policy: EnclavaAdmissionPolicy = "reviewed",
  ): { announcement: NostrEvent; releases: NostrEvent[] } {
    const [{ announcement, releases }] = this.readEnclavaCandidates(origin, releasePubkey, policy);
    // `readEnclavaCandidates` already follows every offered address; admission
    // is re-decided on every read, so nothing here carries authority.
    return { announcement, releases };
  }

  /**
   * Shared guard: the origin must be one this client may route to at all.
   *
   * A manual disable is the operator's own instruction and always blocks. The
   * review-sync disable list is different: it marks providers that are not
   * review-enabled, and under `attested` policy an unreviewed node is a
   * candidate rather than a refusal. Filtering on that list here would reject
   * exactly the node `required` is supposed to accept, so the policy decides.
   */
  private assertEnclavaAddressable(origin: string, policy: EnclavaAdmissionPolicy = "reviewed"): void {
    const url = this.normalizeUrl(origin);
    const sameOrigin = (base: string) => {
      try { return new URL(this.normalizeUrl(base)).origin === origin; }
      catch { return false; }
    };
    const manuallyDisabled = (this.adapter.getManuallyDisabledProviders?.() ?? []).some(sameOrigin);
    const reviewDisabled = policy === "reviewed" &&
      this.adapter.getDisabledProviders().some(sameOrigin);
    if (manuallyDisabled || reviewDisabled || !this.reachable(url) ||
        this.excludeProviderUrls.some(base => this.normalizeUrl(base) === url)) {
      throw new Error("Enclava provider is disabled or unavailable");
    }
  }

  /**
   * Resolve review labels (e.g. `sandbox`) to the provider base URLs whose
   * latest review carries them, using the same trusted index as the review
   * sync. Reports labels that matched nothing so a CLI can warn about typos.
   */
  async matchProviderUrlsByLabels(
    labels: string[],
    baseUrls: string[] = this.adapter.getBaseUrlsList(),
    forceRefresh: boolean = false
  ): Promise<ReviewLabelMatch> {
    const { providerNodes, latestLabelByNode } =
      await this.getProviderReviewIndex(forceRefresh);

    const matchedUrls: string[] = [];
    const matchedLabels: string[] = [];
    const unmatchedLabels: string[] = [];

    for (const rawLabel of labels) {
      const label = normalizeReviewLabel(rawLabel);
      if (!label) continue;

      let labelMatched = false;
      for (const baseUrl of baseUrls) {
        const nodePubkeys = providerNodes.get(this.normalizeUrl(baseUrl));
        if (!nodePubkeys) continue;
        const hit = Array.from(nodePubkeys).some(
          (pubkey) => latestLabelByNode.get(pubkey) === label
        );
        if (hit) {
          labelMatched = true;
          if (!matchedUrls.includes(baseUrl)) matchedUrls.push(baseUrl);
        }
      }

      if (labelMatched) {
        if (!matchedLabels.includes(label)) matchedLabels.push(label);
      } else if (!unmatchedLabels.includes(label)) {
        unmatchedLabels.push(label);
      }
    }

    return { matchedUrls, matchedLabels, unmatchedLabels };
  }

  // Restore provider identities even when a warm URL cache skipped discovery.
  private async rebuildProviderNodesFromStore(forceRefresh: boolean): Promise<
    Map<string, Set<string>>
  > {
    const map = new Map<string, Set<string>>();
    const addNode = (url: string, pubkey?: string) => {
      if (!pubkey) return;
      const normalized = this.normalizeUrl(url);
      const existing = map.get(normalized) || new Set<string>();
      existing.add(pubkey);
      map.set(normalized, existing);
    };

    const events = await this.getNostrEvents(
      { kinds: [38421], limit: 100 },
      forceRefresh,
      undefined,
      (event) => this.isProviderListingEvidence(event)
    );
    for (const event of events) {
      if (!this.isProviderAnnouncement(event)) continue;
      const eventUrls: string[] = [];
      for (const tag of event.tags) {
        if (tag[0] === "u" && typeof tag[1] === "string" && tag[1]) {
          eventUrls.push(tag[1]);
        }
      }

      if (eventUrls.length > 0) {
        for (const url of eventUrls) {
          addNode(url, event.pubkey);
        }
        continue;
      }

      try {
        const content = JSON.parse(event.content);
        const providers = Array.isArray(content)
          ? content
          : content.providers || [];
        for (const p of providers) {
          const endpoints = [
            ...this.getProviderEndpoints(p, false),
            ...this.getProviderEndpoints(p, true),
          ];
          for (const endpoint of endpoints) {
            addNode(endpoint, event.pubkey);
          }
        }
      } catch {
        /* unparseable content — ignore */
      }
    }

    return map;
  }

  /**
   * Fetch kind 38425 review/audit events (persistent store or live) authored
   * by the routstr pubkey and return the latest label per reviewed node pubkey.
   */
  private async fetchReviewLabels(
    forceRefresh: boolean = false
  ): Promise<Map<string, string>> {
    const events = await this.getNostrEvents(
      { kinds: [38425], limit: 500, authors: [this.routstrPubkey] },
      forceRefresh
    );
    return latestReviewLabelsByNode(events);
  }

  /**
   * Latest review label per reviewed node pubkey. Public read-only view of the
   * review evidence the enable/disable policy is computed from.
   */
  async getReviewLabels(forceRefresh: boolean = false): Promise<Map<string, string>> {
    return this.fetchReviewLabels(forceRefresh);
  }

  /**
   * Disable providers whose node pubkeys carry no positive review, or whose
   * latest review is negative. A provider stays enabled only when at least one
   * of its node pubkeys has a positive latest label and none of its node
   * pubkeys has a negative latest label.
   *
   * Compute-only counterpart of syncReviewedProvidersFromNostr.
   */
  private applyReviewDisables(
    baseUrls: string[],
    providerNodes: Map<string, Set<string>>,
    reviewLabels: Map<string, string>
  ): string[] | null {
    if (baseUrls.length === 0) return null;

    if (!this.adapter.setDisabledProviders) {
      this.logger.warn(
        "NostrReviews: adapter does not support setDisabledProviders; skipping provider disable sync"
      );
      return null;
    }

    // Fail closed: no evidence means unreviewed, and unreviewed is disabled.
    if (reviewLabels.size === 0) {
      this.logger.warn(
        "NostrReviews: no kind 38425 review events found; treating all providers as unreviewed (fail-closed)"
      );
    }

    if (providerNodes.size === 0) {
      this.logger.warn(
        "NostrReviews: no kind 38421 provider node metadata found; treating all providers as unreviewed (fail-closed)"
      );
    }

    // Providers the user explicitly re-enabled must not be re-disabled by
    // the review sync, even when their node has no positive review.
    const manuallyEnabled = new Set(
      (this.adapter.getManuallyEnabledProviders?.() ?? []).map((url) =>
        this.normalizeUrl(url)
      )
    );

    // Defaults (lgtm and friends) plus any labels the user opted into (e.g.
    // `sandbox`). A label outside this set — including `sandbox` by default —
    // is treated as unreviewed and leaves the node disabled.
    const enabledLabels = new Set(this.getEnabledReviewLabels());

    const isPositive = (label: string | undefined) =>
      !!label && enabledLabels.has(label);
    const isNegative = (label: string | undefined) =>
      !!label && NEGATIVE_REVIEW_LABELS.has(label);

    // Build the review-disabled set. A negative label always disables (even if
    // an older positive review exists); otherwise a node without a positive
    // review stays disabled by default. This only updates the auto/review-based
    // disabled list — manually disabled providers are tracked separately via
    // setManuallyDisabledProviders and the effective disabled set is the union
    // of both (returned by getDisabledProviders).
    const disabledByReview: string[] = [];
    for (const url of baseUrls) {
      const normalized = this.normalizeUrl(url);
      if (manuallyEnabled.has(normalized)) continue;
      const nodePubkeys = providerNodes.get(normalized) || new Set<string>();
      const labels = Array.from(nodePubkeys).map((pubkey) =>
        reviewLabels.get(pubkey)
      );
      const hasNegative = labels.some(isNegative);
      const hasPositive = labels.some(isPositive);
      if (hasNegative || !hasPositive) {
        disabledByReview.push(normalized);
      }
    }

    // Carry forward previously-disabled providers that are no longer
    // in the current bootstrap's baseUrls (e.g. their kind-38421 event
    // was lost from relays).  Without this, a re-bootstrap silently
    // re-enables providers whose Nostr event disappeared.
    const previousDisabled = this.adapter.getDisabledProviders();
    const currentBaseUrls = new Set(
      baseUrls.map((url) => this.normalizeUrl(url))
    );
    for (const url of previousDisabled) {
      if (!currentBaseUrls.has(url)) {
        disabledByReview.push(url);
      }
    }

    this.adapter.setDisabledProviders(Array.from(new Set(disabledByReview)));

    return disabledByReview;
  }

  private addProviderNode(
    map: Map<string, Set<string>>,
    url: string,
    pubkey?: string
  ): void {
    if (!pubkey) return;
    const normalized = this.normalizeUrl(url);
    const existing = map.get(normalized) || new Set<string>();
    existing.add(pubkey);
    map.set(normalized, existing);
  }


  /**
   * Fetch models from all providers and select best-priced options
   * Uses cache if available and not expired
   * @param baseUrls List of provider base URLs to fetch from
   * @param forceRefresh Ignore cache and fetch fresh data
   * @param onProgress Callback fired after each provider completes with current combined models
   * @returns Array of unique models with best prices selected
   */
  async fetchModels(
    baseUrls: string[],
    forceRefresh: boolean = false,
    onProgress?: (models: Model[]) => void
  ): Promise<Model[]> {
    if (baseUrls.length === 0) {
      throw new NoProvidersAvailableError();
    }

    const startedAt = Date.now();
    const passId = ++this.modelPassSequence;
    const normalizedUrls = new Set(baseUrls.map((url) =>
      url.endsWith("/") ? url : `${url}/`
    ));
    this.latestModelPassUrls = normalizedUrls;
    this.activeModelPasses.set(passId, normalizedUrls);
    try {
      // Bootstrap refreshes mappings before model grouping. Direct fetchModels
      // calls use the already-hydrated snapshot (or bundled offline fallback).
      const mappings = this.getModelIdMappings();
      const bestById = new Map<string, { model: Model; base: string }>();
      // Only network-fetched bases get a new stamp, so cache hits do not
      // slide the expiry window and failed fetches are retried next pass.
      const freshlyFetched = new Set<string>();
      const disabledProviders = this.adapter.getDisabledProviders();

      // Helper to estimate minimum cost for a model
      const estimateMinCost = (m: Model): number => {
        return m?.sats_pricing?.completion ?? 0;
      };

      // Helper to emit current progress
      const emitProgress = () => {
        if (onProgress) {
          const currentModels = Array.from(bestById.values()).map((v) => v.model);
          onProgress(currentModels);
        }
      };

      // Fetch from all providers in parallel with progressive updates
      const fetchPromises = baseUrls.map(async (url) => {
        const base = url.endsWith("/") ? url : `${url}/`;
        try {
          // Check cache if not forcing refresh
          let list: Model[];

          if (!forceRefresh) {
            const lastUpdate = this.adapter.getProviderLastUpdate(base);
            const cacheValid =
              lastUpdate && Date.now() - lastUpdate <= this.cacheTTL;
            const cachedModels = this.adapter.getCachedModels();

            // Trust a stamp only when its payload actually exists: stamps
            // written without payloads (older SDK versions) must refetch.
            if (cacheValid && base in cachedModels) {
              list = cachedModels[base];
            } else {
              // Cache expired or doesn't exist, fetch fresh
              list = await this.fetchModelsFromProvider(base);
              freshlyFetched.add(base);
            }
          } else {
            // Force refresh
            list = await this.fetchModelsFromProvider(base);
            freshlyFetched.add(base);
          }

          // Update best-priced models if provider not disabled
          if (!disabledProviders.includes(base)) {
            for (const m of list) {
              // Group by canonical id so providers serving the same model
              // under a mapped variant id or alias fold into one entry.
              const canonicalId = canonicalIdForModel(m, mappings);
              const existing = bestById.get(canonicalId);

              // Skip models without sats pricing
              if (!m.sats_pricing) continue;

              if (!existing) {
                bestById.set(canonicalId, { model: m, base });
                continue;
              }

              // Replace if this provider has lower cost
              const currentCost = estimateMinCost(m);
              const existingCost = estimateMinCost(existing.model);
              if (currentCost < existingCost && m.sats_pricing) {
                bestById.set(canonicalId, { model: m, base });
              }
            }
          }

          emitProgress();

          return { base };
        } catch (error) {
          // No stamp on failure, or the provider is served as "offers
          // nothing" until the TTL expires; last known models keep serving.
          // The raw error text is kept, but reporting is deferred to the end of
          // the pass so a node that has been down for days cannot re-print its
          // error line on every refresh. See reportProviderFailures().
          return { base, failure: classifyProviderFailure(error) };
        }
      });

      const settled = await Promise.allSettled(fetchPromises);
      this.reportProviderFailures(
        settled.flatMap((result) =>
          result.status === "fulfilled" ? [result.value] : []
        ),
        freshlyFetched,
        baseUrls.length,
        Date.now() - startedAt
      );

      // Return this caller's subset, with its own policy snapshot/progress.
      return Array.from(bestById.values()).map((v) => v.model);
    } finally {
      this.activeModelPasses.delete(passId);
      // A finishing older/narrower pass must not erase a newer pass's results.
      // Keep active callers' subsets too; once they settle, the most recently
      // requested provider set is authoritative for pruning.
      const keep = new Set(this.latestModelPassUrls);
      for (const urls of this.activeModelPasses.values()) {
        for (const url of urls) keep.add(url);
      }
      const cache = this.adapter.getCachedModels();
      const retained: Record<string, Model[]> = {};
      for (const [url, models] of Object.entries(cache)) {
        if (keep.has(url)) retained[url] = models;
        else this.adapter.setProviderLastUpdate(url, 0);
      }
      this.adapter.setCachedModels(retained);
    }
  }

  /**
   * Fetch models from a single provider
   * @param baseUrl Provider base URL
   * @returns Array of models from provider
   */
  private fetchModelsFromProvider(baseUrl: string): Promise<Model[]> {
    const running = this.providerModelRequests.get(baseUrl);
    if (running) return running;

    const request = withProviderDeadline(async (signal) => {
      const res = await fetch(`${baseUrl}v1/models`, { credentials: "omit", signal });
      if (!res.ok) throw new Error(`Failed to fetch models: ${res.status}`);
      const json = await res.json();
      return (Array.isArray(json?.data) ? json.data : []) as Model[];
    }, PROVIDER_FETCH_TIMEOUT_MS).then((list) => {
      // Only the bounded result can publish, never a late underlying response.
      this.adapter.setCachedModels({ ...this.adapter.getCachedModels(), [baseUrl]: list });
      this.adapter.setProviderLastUpdate(baseUrl, Date.now());
      return list;
    }).finally(() => {
      this.providerModelRequests.delete(baseUrl);
    });
    this.providerModelRequests.set(baseUrl, request);
    return request;
  }

  /**
   * Report reachability for one fetch pass as state transitions plus a single
   * summary, instead of one line per provider per pass. The diff itself lives
   * in `providerOutageReport.ts`; this only emits the lines it returns.
   *
   * The per-provider detail is at `debug`, so suppression applies to consumers
   * that inject a level-filtering logger: `consoleLogger`, the default when no
   * logger is injected, prints `debug` like everything else.
   */
  private reportProviderFailures(
    outcomes: ProviderOutcome[],
    freshlyFetched: Set<string>,
    total: number,
    elapsedMs: number
  ): void {
    const report = diffProviderOutage(
      this.providerFailures,
      outcomes,
      freshlyFetched,
      total,
      elapsedMs
    );
    this.providerFailures = report.failures;

    for (const line of report.lines) {
      if (line.level === "warn") this.logger.warn(line.message);
      else if (line.level === "info") this.logger.log(line.message);
      else this.logger.debug(line.message);
    }
  }

  /**
   * Get all cached models from all providers
   * @returns Record mapping baseUrl -> models
   */
  getAllCachedModels(): Record<string, Model[]> {
    return this.adapter.getCachedModels();
  }

  /**
   * Clear cache for a specific provider
   * @param baseUrl Provider base URL
   */
  clearProviderCache(baseUrl: string): void {
    const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
    // Stamp first: a reader between the two writes must see stale, not
    // fresh-and-empty.
    this.adapter.setProviderLastUpdate(base, 0);
    const cached = this.adapter.getCachedModels();
    delete cached[base];
    this.adapter.setCachedModels(cached);
  }

  /**
   * Clear all model caches
   */
  clearAllCache(): void {
    // Stamps die with their payloads or the cleared providers read as
    // fresh-and-empty until the TTL expires.
    for (const base of Object.keys(this.adapter.getCachedModels())) {
      this.adapter.setProviderLastUpdate(base, 0);
    }
    this.adapter.setCachedModels({});
  }

  /**
   * Filter base URLs based on Tor context
   * @param baseUrls Provider URLs to filter
   * @param torMode Whether in Tor context
   * @returns Filtered URLs appropriate for Tor mode
   */
  filterBaseUrlsForTor(baseUrls: string[], torMode: boolean): string[] {
    if (!torMode) {
      // In normal mode, exclude onion URLs
      return baseUrls.filter((url) => !url.includes(".onion"));
    }
    // In Tor mode, only include onion URLs
    return baseUrls.filter((url) => url.includes(".onion"));
  }

  /**
   * Get provider endpoints from provider info
   * @param provider Provider object from directory
   * @param torMode Whether in Tor context
   * @returns Array of endpoint URLs
   */
  private getProviderEndpoints(provider: any, torMode: boolean): string[] {
    const endpoints: string[] = [];

    if (torMode && provider.onion_url) {
      endpoints.push(this.normalizeUrl(provider.onion_url));
    } else if (provider.endpoint_url) {
      endpoints.push(this.normalizeUrl(provider.endpoint_url));
    }

    return endpoints;
  }

  /**
   * Normalize provider URL with trailing slash
   * @param url URL to normalize
   * @returns Normalized URL
   */
  private normalizeUrl(url: string): string {
    if (!url.startsWith("http")) {
      url = `https://${url}`;
    }
    return url.endsWith("/") ? url : `${url}/`;
  }

  /**
   * Localhost and private-network providers are dropped only when the app opts
   * in with `filterLocalNetworkUrls`, and never when it lists the URL itself.
   */
  private reachable(url: string): boolean {
    if (!this.filterLocalNetworkUrls || !isLocalNetworkUrl(url)) return true;
    return this.includeProviderUrls.some(
      (include) => this.normalizeUrl(include) === url
    );
  }

  private whitelistMappingsKey: string | undefined;
  private whitelistFetch: Promise<ModelPathWhitelist> | undefined;
  private whitelistEvents: ModelPathWhitelistEvents | null = null;

  getModelPathWhitelist(): ModelPathWhitelist {
    return this.adapter.getModelPathWhitelist() ?? {};
  }

  private isModelPathWhitelistEvidence(event: NostrEvent): boolean {
    return event.kind === 38427 && this.isTrustedPolicyAuthor(event, this.routstrModelsPubkey) &&
      getReplaceableIdentifier(event) === "model-path-whitelist" && this.isNostrEventTrustworthy(event);
  }

  private readModelPathDocument(
    event: NostrEvent | null | undefined, author: string | undefined,
    mappings: ModelIdMappings, previouslyAccepted = false,
  ): ModelPathDocument | null {
    if (!event || !author || event.pubkey !== author || !this.isModelPathWhitelistEvidence(event)) return null;
    // Never reuse the unsigned effective projection, even on a mapping change.
    try { return parseModelPathDocument(event.content, mappings,
      previouslyAccepted ? { retainAcceptedMappingCollisions: true } : undefined); }
    catch { return null; }
  }

  private savedModelPathWhitelistEvents(): ModelPathWhitelistEvents {
    const saved = this.adapter.getModelPathWhitelistEvents?.() ?? this.whitelistEvents;
    if (saved) return saved;
    // Old adapters and installations only stored the winning document. It is
    // safe to migrate the signed event's own tier, not the unsigned cache.
    const legacy = this.adapter.getModelPathWhitelistEvent();
    return legacy?.pubkey === this.routstrModelsPubkey
      ? { advertised: legacy, local: null }
      : { advertised: null, local: legacy };
  }

  private storeModelPathWhitelistEvents(events: ModelPathWhitelistEvents) {
    this.whitelistEvents = events;
    this.adapter.setModelPathWhitelistEvents?.(events);
  }

  /**
   * The newest valid local document, from the saved tier or the event store.
   *
   * A cold start has the signed event only in the store, because the adapter
   * tier is filled by the first refresh. Reading it here keeps a merge and the
   * timestamp it supersedes on the same document.
   */
  private newestLocalModelPathEvent(
    saved: ModelPathWhitelistEvents, store: EventStore, pubkey: string, mappings: ModelIdMappings,
  ): NostrEvent | null {
    const valid = (event: NostrEvent | null | undefined): NostrEvent | null =>
      event && this.readModelPathDocument(event, pubkey, mappings, true) ? event : null;
    const candidates: (NostrEvent | null)[] = [valid(saved.local)];
    // A same-key configuration has one tier: relay data for that author is the
    // advertised document, never a local write.
    if (pubkey !== this.routstrModelsPubkey) {
      candidates.push(...this.readStoredEvents(store,
        { kinds: [38427], authors: [pubkey], "#d": ["model-path-whitelist"] },
        event => this.readModelPathDocument(event, pubkey, mappings) !== null).map(valid));
    }
    return candidates
      .filter((event): event is NostrEvent => event !== null)
      .sort((a, b) => this.compareConfigVersions(a, b))[0] ?? null;
  }

  private applyModelPathWhitelistEvents(mappings: ModelIdMappings, candidates: NostrEvent[]): ModelPathWhitelist {
    const saved = this.savedModelPathWhitelistEvents();
    const choose = (tier: keyof ModelPathWhitelistEvents, author: string | undefined) => {
      const previous = saved[tier];
      const previousDocument = this.readModelPathDocument(previous, author, mappings, true);
      // For a same-key configuration, only explicit local writes supply the
      // local tier. Relay data from that author still belongs to the advertised tier.
      const next = tier === "local" && author === this.routstrModelsPubkey ? undefined
        : candidates.find(event => event.pubkey === author);
      if (next && (!previous || !previousDocument || this.compareConfigVersions(next, previous) < 0)) {
        const document = this.readModelPathDocument(next, author, mappings);
        if (document) return { event: next, document };
      }
      return { event: previousDocument ? previous : null, document: previousDocument };
    };
    const advertised = choose("advertised", this.routstrModelsPubkey);
    const local = choose("local", this.identityPubkey);
    const stored = this.adapter.getModelPathWhitelistEvents?.() ?? this.whitelistEvents;
    if (stored?.advertised?.id !== advertised.event?.id || stored?.local?.id !== local.event?.id) {
      this.storeModelPathWhitelistEvents({ advertised: advertised.event, local: local.event });
    }
    const primary = local.event ?? advertised.event;
    if (this.adapter.getModelPathWhitelistEvent()?.id !== primary?.id) {
      this.adapter.setModelPathWhitelistEvent(primary);
    }

    // Per canonical key the local document decides: a policy overrides, an
    // opt-out removes the advertised entry, and an absent key keeps it.
    // Resolution is canonical, not by stored spelling: a mapping change can
    // make two spellings name one model, and then a pin next to an opt-out
    // would otherwise keep the model routed while attribution reports the
    // opt-out. Within one canonical model an opt-out wins, in either tier, so
    // a stale spelling's pin cannot resurrect a model that was turned off.
    const localEntries = this.modelPathEntriesByCanonical(local.document ?? {}, mappings);
    const advertisedUnpinned = this.unpinnedCanonicalKeys(
      this.modelPathEntriesByCanonical(advertised.document ?? {}, mappings));
    const merged: ModelPathWhitelist = Object.create(null);
    for (const [key, entry] of Object.entries(advertised.document ?? {})) {
      const canonical = canonicalizeModelPathKey(key, mappings);
      if (localEntries.has(canonical) || advertisedUnpinned.has(canonical)) continue;
      if (!isUnpinnedEntry(entry)) merged[key] = entry;
    }
    Object.assign(merged, this.projectLocalModelPathDocument(local.document ?? {}, mappings));
    const hasEvidence = advertised.document !== null || local.document !== null;
    this.adapter.setModelPathWhitelist(hasEvidence ? merged : null);
    return merged;
  }

  /** Serialize passes so a slower refresh cannot overwrite a newer projection. */
  async fetchModelPathWhitelist(forceRefresh = false): Promise<ModelPathWhitelist> {
    if (this.whitelistFetch) {
      if (!forceRefresh) return this.whitelistFetch;
      await this.whitelistFetch;
      return this.fetchModelPathWhitelist(true);
    }
    const pass = this.fetchModelPathWhitelistPass(forceRefresh);
    this.whitelistFetch = pass;
    try { return await pass; }
    finally { this.whitelistFetch = undefined; }
  }

  private async fetchModelPathWhitelistPass(forceRefresh: boolean): Promise<ModelPathWhitelist> {
    let mappings: ModelIdMappings;
    try { mappings = await this.fetchModelIdMappings(forceRefresh); }
    catch { mappings = this.getModelIdMappings(); }
    // Snapshot once: validators must not read a concurrently changing adapter.
    mappings = { ...mappings };
    const mappingsKey = JSON.stringify(Object.entries(mappings).sort(([a], [b]) => a.localeCompare(b)));
    const changed = mappingsKey !== this.whitelistMappingsKey;
    const cached = this.adapter.getModelPathWhitelist();
    const lastUpdate = this.adapter.getModelPathWhitelistLastUpdate?.();
    if (!forceRefresh && !changed && cached !== null && lastUpdate != null &&
        lastUpdate <= Date.now() && Date.now() - lastUpdate <= this.cacheTTL) return cached;
    const filter = { kinds: [38427], "#d": ["model-path-whitelist"], authors: [this.routstrModelsPubkey] };
    const accept = (author: string) => (event: NostrEvent) => this.readModelPathDocument(event, author, mappings) !== null;
    const advertised = await this.getNostrEvents(filter, forceRefresh || changed, undefined, accept(this.routstrModelsPubkey));
    const store = (await this.ensureEventStore()) ?? this.memoryEventStore;
    const local = this.identityPubkey && this.identityPubkey !== this.routstrModelsPubkey
      ? this.readStoredEvents(store, { ...filter, authors: [this.identityPubkey] }, accept(this.identityPubkey))
      : [];
    this.whitelistMappingsKey = mappingsKey;
    const effective = this.applyModelPathWhitelistEvents(mappings, [...advertised, ...local]);
    if (advertised.length || local.length) this.adapter.setModelPathWhitelistLastUpdate?.(Date.now());
    return effective;
  }

  /** The configured identity pubkey, or undefined when none is set. */
  getIdentityPubkey(): string | undefined {
    return this.identityPubkey;
  }

  /**
   * Only the operator's own document, including per-model opt-outs. Empty when
   * no identity is configured or nothing local has been written.
   *
   * This is the lossless view: use it when rewriting the local policy, so an
   * edit to one model cannot drop another model's opt-out.
   */
  getLocalModelPathDocument(): ModelPathDocument {
    return this.readModelPathDocument(this.savedModelPathWhitelistEvents().local,
      this.identityPubkey, this.getModelIdMappings(), true) ?? {};
  }

  /**
   * Only the operator's own policies, keyed by model. Opt-outs are omitted
   * because they carry no routes; use {@link getLocalModelPathDocument} when
   * the result will be written back.
   *
   * Separate from {@link getModelPathWhitelist} (the effective merged view) so
   * a caller can say which tier supplied a model's policy.
   */
  getLocalModelPathWhitelist(): ModelPathWhitelist {
    return this.projectLocalModelPathDocument(
      this.getLocalModelPathDocument(), this.getModelIdMappings());
  }

  /**
   * The local tier's policies, resolved canonically: an opt-out anywhere in a
   * canonical group drops every spelling of that model, so a stale pin cannot
   * route a model the operator turned off. This is the local half of
   * {@link applyModelPathWhitelistEvents}, kept here so both agree.
   */
  private projectLocalModelPathDocument(
    document: ModelPathDocument, mappings: ModelIdMappings,
  ): ModelPathWhitelist {
    const unpinned = this.unpinnedCanonicalKeys(this.modelPathEntriesByCanonical(document, mappings));
    const result: ModelPathWhitelist = Object.create(null);
    for (const [key, entry] of Object.entries(document)) {
      if (isUnpinnedEntry(entry)) continue;
      if (unpinned.has(canonicalizeModelPathKey(key, mappings))) continue;
      result[key] = entry;
    }
    return result;
  }

  /**
   * A document's entries grouped by canonical model key.
   *
   * Routing and tier attribution both resolve through this, so they cannot
   * disagree after a mapping change merges two spellings into one model.
   */
  private modelPathEntriesByCanonical(
    document: ModelPathDocument, mappings: ModelIdMappings,
  ): Map<string, ModelPathDocumentEntry[]> {
    const groups = new Map<string, ModelPathDocumentEntry[]>();
    for (const [key, entry] of Object.entries(document)) {
      const canonical = canonicalizeModelPathKey(key, mappings);
      const group = groups.get(canonical);
      if (group) group.push(entry);
      else groups.set(canonical, [entry]);
    }
    return groups;
  }

  /**
   * The entry that decides one canonical model: an opt-out anywhere in the
   * group wins, otherwise the first entry.
   */
  private modelPathGroupEntry(
    groups: Map<string, ModelPathDocumentEntry[]>, key: string, mappings: ModelIdMappings,
  ): ModelPathDocumentEntry | undefined {
    const group = groups.get(canonicalizeModelPathKey(key, mappings));
    return group?.find(isUnpinnedEntry) ?? group?.[0];
  }

  /** Canonical models with an opt-out under any spelling. */
  private unpinnedCanonicalKeys(
    groups: Map<string, ModelPathDocumentEntry[]>,
  ): Set<string> {
    return new Set([...groups]
      .filter(([, group]) => group.some(isUnpinnedEntry))
      .map(([canonical]) => canonical));
  }

  /**
   * Which tier supplies `modelId`: the operator's own policy, the operator's
   * explicit opt-out, the advertiser's policy, or no policy at all.
   *
   * `unpinned` and `none` route identically (plain provider-price order with
   * no route pin), but they mean different things: a deliberate local choice
   * versus nobody curating the model.
   */
  getModelPathPolicySource(modelId: string): ModelPathPolicySource {
    const mappings = this.getModelIdMappings();
    const localEntry = this.modelPathGroupEntry(
      this.modelPathEntriesByCanonical(this.getLocalModelPathDocument(), mappings), modelId, mappings);
    if (localEntry) return isUnpinnedEntry(localEntry) ? "unpinned" : "local";
    const advertised = this.readModelPathDocument(
      this.savedModelPathWhitelistEvents().advertised, this.routstrModelsPubkey, mappings, true);
    const advertisedEntry = advertised
      ? this.modelPathGroupEntry(this.modelPathEntriesByCanonical(advertised, mappings), modelId, mappings)
      : undefined;
    return advertisedEntry && !isUnpinnedEntry(advertisedEntry) ? "nostr" : "none";
  }

  /**
   * Write this client's own model-path document and make it the active local
   * policy immediately.
   *
   * `entries` is a kind-38427 document: per-model policies and/or `{ unpinned:
   * true }` opt-outs. It is signed by `identitySigner`, validated with the same
   * parser the advertiser's event goes through, and stored **locally only**. It
   * is not broadcast: a routing preference is not public information, so
   * publishing is a separate, explicit decision.
   *
   * `merge` keeps every local entry not named in `entries`, so editing one
   * model cannot drop another model's policy or opt-out. `remove` drops the
   * named models (canonical keys, so aliases match) and requires `merge`,
   * because the entries it would preserve are read only by a merge. With
   * neither option the call replaces the whole local document, and an empty
   * result clears it, returning every model to the configured author's policy.
   */
  async setModelPathWhitelistFromIdentity(
    entries: ModelPathDocument,
    options: { merge?: boolean; remove?: readonly string[] } = {},
  ): Promise<ModelPathWhitelist> {
    // `remove` names entries only a merge could have preserved. Without one the
    // call replaces the whole local document, so a caller asking to drop a
    // single model would clear every entry and still be told the edit applied.
    // Reject it before anything is read, signed or stored.
    if (options.remove?.length && !options.merge) {
      throw new Error(
        "Model-path policy not updated: `remove` requires `merge: true`. Without a merge the call " +
        "replaces the whole local document, so the named entries would take every other entry with them.",
      );
    }
    const pubkey = this.identityPubkey;
    const signer = this.identitySigner;
    if (!pubkey || !signer) {
      throw new Error(
        "Identity config requires ModelManagerConfig.identityPubkey and identitySigner"
      );
    }
    const store = (await this.ensureEventStore()) ?? this.memoryEventStore;

    // An active refresh must finish before mutating either signed tier. No
    // await between reading the snapshots and projecting the local edit.
    while (this.whitelistFetch) {
      try { await this.whitelistFetch; } catch { /* retry after applying the local edit */ }
    }
    const mappings = this.getModelIdMappings();
    const saved = this.savedModelPathWhitelistEvents();
    const filter = { kinds: [38427], authors: [pubkey], "#d": ["model-path-whitelist"] };
    // One base for the merge and the timestamp. A cold start has the signed
    // document only in the event store, so reading the adapter tier alone
    // would drop every entry the merge exists to preserve.
    const currentLocal = this.newestLocalModelPathEvent(saved, store, pubkey, mappings);
    if (currentLocal && currentLocal.id !== saved.local?.id) {
      this.storeModelPathWhitelistEvents({ advertised: saved.advertised, local: currentLocal });
    }

    // Validate the edits on their own first: a caller that sends one bad model
    // must not lose the entries the merge would have preserved.
    const edits = parseModelPathDocument(JSON.stringify({ version: 1, models: entries }), mappings);
    const removed = new Set((options.remove ?? []).map(key => canonicalizeModelPathKey(key, mappings)));
    const document: ModelPathDocument = Object.create(null);
    if (options.merge) {
      // Lossless read: opt-outs and other models survive an edit to one model.
      for (const [key, entry] of Object.entries(this.getLocalModelPathDocument())) {
        if (!removed.has(canonicalizeModelPathKey(key, mappings))) document[key] = entry;
      }
    }
    for (const [key, entry] of Object.entries(edits)) {
      const canonical = canonicalizeModelPathKey(key, mappings);
      for (const existing of Object.keys(document)) {
        if (canonicalizeModelPathKey(existing, mappings) === canonical) delete document[existing];
      }
      document[key] = entry;
    }
    // Validate the merged result: each side is valid alone, but their canonical
    // keys can still collide once combined.
    parseModelPathDocument(JSON.stringify({ version: 1, models: document }), mappings);

    if (Object.keys(document).length === 0) {
      if (pubkey !== this.routstrModelsPubkey) store.removeByFilters(filter);
      this.storeModelPathWhitelistEvents({ advertised: saved.advertised, local: null });
      this.applyModelPathWhitelistEvents(mappings, []);
      return this.fetchModelPathWhitelist(true);
    }

    const content = JSON.stringify({ version: 1, models: document });
    const lastLocalWrite = currentLocal?.created_at ?? -1;
    const nowSeconds = Math.floor(Date.now() / 1000);
    // `created_at` has one-second granularity and readers break ties by ID, so
    // two edits in the same second would let the older one win. Advance past
    // the stored document instead of failing the operator's edit, but never
    // sign outside the future-dated window this manager accepts: that would
    // produce an event it rejects on read.
    const createdAt = Math.max(nowSeconds, lastLocalWrite + 1);
    const latestAcceptable = nowSeconds + MAX_EVENT_FUTURE_DRIFT_SECONDS;
    if (createdAt > latestAcceptable) {
      throw new Error(
        "Model-path policy not updated: the stored local document is too far in the future to supersede. " +
        `Retry at Unix second ${createdAt - MAX_EVENT_FUTURE_DRIFT_SECONDS} or later.`,
      );
    }

    const signed = signer({ kind: 38427, created_at: createdAt,
      tags: [["d", "model-path-whitelist"]], content });
    if (signed.content !== content || signed.created_at !== createdAt ||
        !this.readModelPathDocument(signed, pubkey, mappings)) {
      throw new Error("identitySigner must return a valid kind 38427 event signed by identityPubkey with the requested timestamp");
    }

    if (pubkey !== this.routstrModelsPubkey) {
      this.storeDiscoveryEvent(store, signed);
      this.applyModelPathWhitelistEvents(mappings, this.readStoredEvents(store, filter,
        event => this.readModelPathDocument(event, pubkey, mappings) !== null));
    } else {
      this.storeModelPathWhitelistEvents({ advertised: saved.advertised, local: signed });
      this.applyModelPathWhitelistEvents(mappings, []);
    }
    return this.fetchModelPathWhitelist(true);
  }

  /**
   * Broadcast this client's own model-path whitelist to the configured relays.
   *
   * Separate from {@link setModelPathWhitelistFromIdentity} on purpose: the
   * local write is a private preference, and making it discoverable by others
   * is a decision the operator should take explicitly.
   */
  async publishModelPathWhitelist(): Promise<void> {
    const pubkey = this.identityPubkey;
    if (!pubkey) throw new Error("Identity config requires identityPubkey");
    const store = (await this.ensureEventStore()) ?? this.memoryEventStore;
    const mappings = this.getModelIdMappings();
    // Select with the same validation and high-water mark as refresh, but
    // publishing itself should not query relays for any discovery data.
    const local = pubkey !== this.routstrModelsPubkey
      ? this.readStoredEvents(store, { kinds: [38427], authors: [pubkey], "#d": ["model-path-whitelist"] },
          event => this.readModelPathDocument(event, pubkey, mappings) !== null)
      : [];
    this.applyModelPathWhitelistEvents(mappings, local);
    const event = this.savedModelPathWhitelistEvents().local;
    if (!event) throw new Error("No local model-path whitelist to publish");
    await this.relayPoolForPublish().publish(this.getNostrRelays(), event);
  }

  private relayPoolForPublish(): RelayPool {
    if (!this.relayPool) this.relayPool = new RelayPool();
    return this.relayPool;
  }

  /** Current per-adapter mapping snapshot; offline first runs use the bundled fallback. */
  getModelIdMappings(): ModelIdMappings {
    return this.adapter.getModelIdMappings() ?? MODEL_ID_MAPPINGS;
  }

  /**
   * Fetch the complete kind 38426 variant -> canonical snapshot. The same
   * author and relays as kind 38423 are used. An empty object is a valid
   * replacement; an absent, invalid or unreachable event keeps the last good
   * snapshot (or the bundled fallback on a fresh install).
   */
  async fetchModelIdMappings(forceRefresh: boolean = false): Promise<ModelIdMappings> {
    const cached = this.adapter.getModelIdMappings() ?? null;
    const lastUpdate = this.adapter.getModelIdMappingsLastUpdate?.();
    if (!forceRefresh && cached !== null && lastUpdate != null &&
        lastUpdate <= Date.now() && Date.now() - lastUpdate <= this.cacheTTL) {
      return cached;
    }

    // Hydrate the local event store from driver-backed evidence as well.
    const saved = this.adapter.getModelIdMappingsEvent();
    if (saved && this.isModelIdMappingEvent(saved)) {
      const store = (await this.ensureEventStore()) ?? this.memoryEventStore;
      store.add(saved);
    }
    const events = await this.getNostrEvents(
      { kinds: [38426], "#d": [MODEL_ID_MAPPINGS_D_TAG], authors: [this.routstrModelsPubkey] },
      forceRefresh,
      undefined,
      event => this.isModelIdMappingEvent(event),
      this.identityPubkey ? [this.identityPubkey] : [],
      this.identityPubkey ? MAPPINGS_QUERY_KEY : undefined
    );
    return this.applyModelIdMappingEvents(events);
  }

  private parseModelIdMappings(event: NostrEvent): ModelIdMappings {
    const content = JSON.parse(event.content);
    const mappings = content?.mappings;
    if (mappings === null || typeof mappings !== "object" || Array.isArray(mappings)) {
      throw new Error("mappings must be an object");
    }
    const entries = Object.entries(mappings);
    if (entries.length > 10_000) throw new Error("too many mappings");
    const snapshot = Object.fromEntries(entries) as ModelIdMappings;
    for (const [variant, canonical] of Object.entries(snapshot)) {
      if (variant === "__proto__" || variant === "constructor" || variant === "prototype" ||
          !variant.trim() || typeof canonical !== "string" || !canonical.trim() ||
          variant === canonical) {
        throw new Error(`invalid mapping for ${variant}`);
      }
    }
    for (const canonical of Object.values(snapshot)) {
      if (Object.hasOwn(snapshot, canonical)) throw new Error(`chained mapping at ${canonical}`);
    }
    return snapshot;
  }

  private isModelIdMappingEvent(event: NostrEvent): boolean {
    if (event.kind !== 38426 || !this.isTrustedPolicyAuthor(event, this.routstrModelsPubkey) ||
        getReplaceableIdentifier(event) !== MODEL_ID_MAPPINGS_D_TAG ||
        !this.isNostrEventTrustworthy(event)) return false;
    try {
      this.parseModelIdMappings(event);
      return true;
    } catch (error) {
      this.logger.warn("ModelIdMappings: invalid kind 38426 content:", event.id, error);
      return false;
    }
  }

  private applyModelIdMappingEvents(events: NostrEvent[]): ModelIdMappings {
    // Include the adapter's signed event: SQLite persistence is optional,
    // but a stale relay must never roll back the accepted snapshot on restart.
    const saved = this.adapter.getModelIdMappingsEvent();
    const candidates = saved ? [...events, saved] : events;
    const event = candidates.filter(e => this.isModelIdMappingEvent(e))
      .sort((a, b) => this.compareConfigVersions(a, b))[0];
    if (!event) return this.getModelIdMappings();
    const snapshot = this.parseModelIdMappings(event);
    this.adapter.setModelIdMappingsEvent(event);
    this.adapter.setModelIdMappings(snapshot);
    this.adapter.setModelIdMappingsLastUpdate?.(Date.now());
    return snapshot;
  }

  /**
   * Fetch routstr21 models from Nostr network (kind 38423)
   * Uses cache if available and not expired
   * @returns Array of model IDs or empty array if not found
   */
  async fetchRoutstr21Models(forceRefresh: boolean = false): Promise<string[]> {
    // Check cache first
    const cachedModels = this.adapter.getRoutstr21Models();
    if (!forceRefresh && cachedModels.length > 0) {
      const lastUpdate = this.adapter.getRoutstr21ModelsLastUpdate();
      const cacheValid = lastUpdate && Date.now() - lastUpdate <= this.cacheTTL;
      if (cacheValid) {
        return cachedModels;
      }
    }

    // Kind 38423 is intentionally *not* widened by `identityPubkey`.
    //
    // Identity precedence exists so an operator can override a policy document
    // they disagree with. There is no public API that writes a 38423 event
    // (`setModelPathWhitelistFromIdentity` signs 38427 only), so a local
    // curated list can never exist: widening the read added an unreachable
    // branch, and the tier-selection it required regressed every caller. A
    // writer plus the union belongs in its own change, tested together.
    const events = await this.getNostrEvents(
      { kinds: [38423], "#d": ["routstr-21-models"], authors: [this.routstrModelsPubkey] },
      forceRefresh
    );
    const event = events.reduce<NostrEvent | null>(
      (latest, event) => !latest || event.created_at > latest.created_at ? event : latest,
      null
    );

    if (!event) {
      return cachedModels.length > 0 ? cachedModels : [];
    }

    try {
      const content = JSON.parse(event.content);
      const models = Array.isArray(content?.models) ? content.models : [];
      this.adapter.setRoutstr21Models(models);
      this.adapter.setRoutstr21ModelsLastUpdate(Date.now());
      return models;
    } catch {
      this.logger.warn(
        "Routstr21Models: failed to parse Nostr event content:",
        event.id
      );
      return cachedModels.length > 0 ? cachedModels : [];
    }
  }

  /**
   * Validate and normalize the curated image-model document's content.
   *
   * The document is machine-published, so a malformed one is rejected rather
   * than partially trusted: a typo must not silently rank a catalogue, and the
   * previous accepted snapshot stays in force. Entries are trimmed, deduped
   * and capped so a hostile payload cannot exhaust memory; group members are
   * kept as published (a group may name a model before it appears in `models`).
   */
  private parseImageModelCuration(content: string): ImageModelCuration {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("content must be an object");
    }
    const raw = parsed as { models?: unknown; groups?: unknown };
    if (!Array.isArray(raw.models)) throw new Error("models must be an array");
    if (raw.models.length > 10_000) throw new Error("too many models");
    const models = normalizeModelIdList(raw.models, "models");

    const groups: ImageModelCuration["groups"] = [];
    if (raw.groups !== undefined) {
      if (!Array.isArray(raw.groups)) throw new Error("groups must be an array");
      if (raw.groups.length > 1_000) throw new Error("too many groups");
      for (const [index, entry] of raw.groups.entries()) {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
          throw new Error(`groups[${index}] must be an object`);
        }
        const group = entry as { name?: unknown; models?: unknown };
        if (typeof group.name !== "string" || !group.name.trim()) {
          throw new Error(`groups[${index}].name must be a non-empty string`);
        }
        if (!Array.isArray(group.models)) {
          throw new Error(`groups[${index}].models must be an array`);
        }
        groups.push({
          name: group.name.trim(),
          models: normalizeModelIdList(group.models, `groups[${index}].models`),
        });
      }
    }
    return { models, groups };
  }

  private isImageModelCurationEvent(event: NostrEvent): boolean {
    if (event.kind !== 38423 ||
        !this.isTrustedPolicyAuthor(event, this.routstrImageModelsPubkey) ||
        getReplaceableIdentifier(event) !== IMAGE_MODEL_CURATION_D_TAG ||
        !this.isNostrEventTrustworthy(event)) return false;
    try {
      this.parseImageModelCuration(event.content);
      return true;
    } catch (error) {
      this.logger.warn(
        "ImageModelCuration: invalid kind 38423 content:",
        event.id,
        error
      );
      return false;
    }
  }

  /**
   * Fetch the curated image-model recommendation list (kind 38423,
   * `d` = `routstr-image-models`) from its configured author.
   *
   * Same rules as the routstr-21 list: newest signed revision from the
   * configured author wins, the accepted snapshot is cached for `cacheTTL`,
   * and an absent, unreachable or invalid event keeps the last good snapshot
   * (an empty list on a fresh install). The list only ranks image models —
   * routing still accepts every model the providers serve.
   */
  async fetchImageModelCuration(
    forceRefresh: boolean = false
  ): Promise<ImageModelCuration> {
    const cached = this.adapter.getImageModelCuration?.() ?? null;
    const lastUpdate = this.adapter.getImageModelCurationLastUpdate?.() ?? null;
    if (
      !forceRefresh && cached !== null && typeof lastUpdate === "number" &&
      lastUpdate <= Date.now() && Date.now() - lastUpdate <= this.cacheTTL
    ) {
      return cached;
    }

    // Kind 38423 is not widened by `identityPubkey`, for the same reason the
    // routstr-21 list is not: nothing in this SDK signs a local 38423, so a
    // widened read could only add an unreachable precedence tier.
    const events = await this.getNostrEvents(
      {
        kinds: [38423],
        "#d": [IMAGE_MODEL_CURATION_D_TAG],
        authors: [this.routstrImageModelsPubkey],
      },
      forceRefresh,
      undefined,
      (event) => this.isImageModelCurationEvent(event)
    );
    const event = events.reduce<NostrEvent | null>(
      (latest, event) => !latest || event.created_at > latest.created_at ? event : latest,
      null
    );

    if (!event) return cached ?? EMPTY_IMAGE_MODEL_CURATION;

    try {
      const curation = this.parseImageModelCuration(event.content);
      this.adapter.setImageModelCuration?.(curation);
      this.adapter.setImageModelCurationLastUpdate?.(Date.now());
      return curation;
    } catch (error) {
      this.logger.warn(
        "ImageModelCuration: failed to parse Nostr event content:",
        event.id,
        error
      );
      return cached ?? EMPTY_IMAGE_MODEL_CURATION;
    }
  }
}

/**
 * Normalize a list of model ids from a signed document.
 *
 * Rejects non-strings (a malformed entry invalidates the list rather than being
 * skipped, so a typo never silently reorders recommendations), trims, and drops
 * duplicates while preserving the published order.
 */
function normalizeModelIdList(value: unknown[], label: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== "string") {
      throw new Error(`${label}[${index}] must be a string`);
    }
    const id = entry.trim();
    if (!id) throw new Error(`${label}[${index}] must be a non-empty string`);
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}
