/**
 * Interfaces for the model and provider discovery system
 * These abstractions allow the discovery logic to be independent of storage implementation
 */

import type { Model, ProviderInfo } from "../core/types";
import type { ModelIdMappings } from "../core/modelMappings";
import type { ModelPathWhitelist } from "../core/modelPathWhitelist";
import type {
  ProviderNodeRecord,
  ProviderNodeUpdate,
  ResolvedProviderIdentity,
} from "./nodeRegistry";
export { ProviderInfo };
export type { ProviderNodeRecord, ProviderNodeUpdate, ResolvedProviderIdentity };

/** Independently accepted signed documents, not signatures over the merged projection. */
export interface ModelPathWhitelistEvents {
  advertised: import("applesauce-core/helpers").NostrEvent | null;
  local: import("applesauce-core/helpers").NostrEvent | null;
}

/**
 * Discovery adapter for managing cached provider and model data
 * Abstracts localStorage operations so discovery logic is testable and reusable
 */
export interface DiscoveryAdapter {
  /** Last refresh that returned evidence for each Nostr filter. */
  getNostrQueryLastUpdate?(): Record<string, number>;
  setNostrQueryLastUpdate?(timestamps: Record<string, number>): void;

  /**
   * Get cached models from all providers
   * @returns Record mapping baseUrl -> array of models
   */
  getCachedModels(): Record<string, Model[]>;

  /**
   * Save models cache
   * @param models Record mapping baseUrl -> array of models
   */
  setCachedModels(models: Record<string, Model[]>): void;

  /**
   * Get cached mints from all providers
   * @returns Record mapping baseUrl -> array of mint URLs
   */
  getCachedMints(): Record<string, string[]>;

  /**
   * Save mints cache
   * @param mints Record mapping baseUrl -> array of mint URLs
   */
  setCachedMints(mints: Record<string, string[]>): void;

  /**
   * Get cached provider info from all providers
   * @returns Record mapping baseUrl -> provider info object
   */
  getCachedProviderInfo(): Record<string, ProviderInfo>;

  /**
   * Save provider info cache
   * @param info Record mapping baseUrl -> provider info object
   */
  setCachedProviderInfo(info: Record<string, ProviderInfo>): void;

  /**
   * Get provider last update timestamp
   * @param baseUrl Provider base URL
   * @returns Timestamp in milliseconds or null if never updated
   */
  getProviderLastUpdate(baseUrl: string): number | null;

  /**
   * Set provider last update timestamp
   * @param baseUrl Provider base URL
   * @param timestamp Timestamp in milliseconds
   */
  setProviderLastUpdate(baseUrl: string, timestamp: number): void;

  /**
   * Get last used model ID
   * @returns Model ID or null if none
   */
  getLastUsedModel(): string | null;

  /**
   * Save last used model ID
   * @param modelId Model ID to save
   */
  setLastUsedModel(modelId: string): void;

  /**
   * Get list of disabled provider base URLs
   * @returns Array of disabled provider URLs
   */
  getDisabledProviders(): string[];

  /**
   * Save list of disabled provider base URLs (review/auto-based)
   * Optional because some read-only adapters can only expose current disabled state.
   * @param urls Array of disabled provider URLs
   */
  setDisabledProviders?(urls: string[]): void;

  /**
   * Get list of manually disabled provider base URLs (user-intent)
   * @returns Array of manually disabled provider URLs
   */
  getManuallyDisabledProviders(): string[];

  /**
   * Save list of manually disabled provider base URLs
   * @param urls Array of manually disabled provider URLs
   */
  setManuallyDisabledProviders?(urls: string[]): void;

  /**
   * Get list of manually enabled provider base URLs (user override of
   * review-based disables). A manually-enabled provider is excluded from
   * the effective disabled set even if the review sync would disable it.
   * @returns Array of manually enabled provider URLs
   */
  getManuallyEnabledProviders(): string[];

  /**
   * Save list of manually enabled provider base URLs
   * @param urls Array of manually enabled provider URLs
   */
  setManuallyEnabledProviders?(urls: string[]): void;

  /**
   * Get the review labels the user opted into on top of the SDK defaults
   * (e.g. `sandbox`). Empty when no extra labels are enabled.
   * @returns Array of review labels (lowercased)
   */
  getUserEnabledReviewLabels?(): string[];

  /**
   * Save the user-enabled review label set. These labels enable a provider
   * node in the review sync, on top of the default enabled labels.
   * @param labels Array of review labels
   */
  setUserEnabledReviewLabels?(labels: string[]): void;

  /**
   * Get list of configured provider base URLs
   * @returns Array of provider base URLs
   */
  getBaseUrlsList(): string[];

  /**
   * Get base URLs list last update timestamp
   * @returns Timestamp in milliseconds or null if never updated
   */
  getBaseUrlsLastUpdate(): number | null;

  /**
   * Save list of provider base URLs
   * @param urls Array of provider base URLs
   */
  setBaseUrlsList(urls: string[]): void;

  /**
   * Set base URLs list last update timestamp
   * @param timestamp Timestamp in milliseconds
   */
  setBaseUrlsLastUpdate(timestamp: number): void;

  // ── Provider node identity (npub) ─────────────────────────────────────
  //
  // A Routstr node is identified by its npub, not by the domain it answers
  // on. These optional methods expose the identity map so routing and stored
  // state can follow a node across a domain change. Adapters that do not
  // implement them keep the legacy URL-as-identity behaviour.

  /**
   * Resolve a provider URL to the node that owns it.
   * @param baseUrl Provider base URL
   * @param options.torMode Prefer the node's onion endpoint when true
   */
  resolveProviderIdentity?(
    baseUrl: string,
    options?: { torMode?: boolean }
  ): ResolvedProviderIdentity;

  /** Persisted identity records, keyed by npub. */
  getProviderNodes?(): Record<string, ProviderNodeRecord>;

  /** Replace the identity registry (ModelManager rebuilds it from evidence). */
  setProviderNodes?(
    records: Record<string, ProviderNodeRecord> | ProviderNodeRecord[]
  ): void;

  /**
   * Merge identity evidence. Authoritative updates (kind 38421) retire
   * endpoints the node no longer advertises; merges only add endpoints.
   * @returns true when a record changed
   */
  updateProviderNodes?(updates: ProviderNodeUpdate[]): boolean;

  /**
   * True when the node behind `baseUrl` is disabled, by review or by the
   * user. Identity-aware: a node disabled under its old URL stays disabled
   * after a domain change. Falls back to the URL set when unimplemented.
   */
  isProviderDisabled?(baseUrl: string): boolean;

  /** True when the user manually enabled the node behind `baseUrl`. */
  isProviderManuallyEnabled?(baseUrl: string): boolean;

  /** Trusted kind 38426 snapshot, or null before the first successful fetch. */
  getModelIdMappings(): ModelIdMappings | null;
  /** Trusted kind 38427 policy; null before the first accepted snapshot. */
  getModelPathWhitelist(): ModelPathWhitelist | null;
  setModelIdMappings(mappings: ModelIdMappings | null): void;
  setModelPathWhitelist(mappings: ModelPathWhitelist | null): void;
  /** Persist the last accepted signed snapshot even without a SQLite event store. */
  getModelIdMappingsEvent(): import("applesauce-core/helpers").NostrEvent | null;
  /** Compatibility snapshot: local if present, otherwise advertised. */
  getModelPathWhitelistEvent(): import("applesauce-core/helpers").NostrEvent | null;
  setModelIdMappingsEvent(event: import("applesauce-core/helpers").NostrEvent): void;
  setModelPathWhitelistEvent(event: import("applesauce-core/helpers").NostrEvent | null): void;
  /** Implement both to retain both signed tiers across offline restarts. Null is legacy/unmigrated. */
  getModelPathWhitelistEvents?(): ModelPathWhitelistEvents | null;
  setModelPathWhitelistEvents?(events: ModelPathWhitelistEvents): void;
  getModelIdMappingsLastUpdate?(): number | null;
  getModelPathWhitelistLastUpdate?(): number | null;
  setModelIdMappingsLastUpdate?(timestamp: number): void;
  setModelPathWhitelistLastUpdate?(timestamp: number): void;

  /**
   * Get list of routstr21 models
   * @returns Array of model IDs
   */
  getRoutstr21Models(): string[];

  /**
   * Save routstr21 models list
   * @param models Array of model IDs
   */
  setRoutstr21Models(models: string[]): void;

  /**
   * Get routstr21 models last update timestamp
   * @returns Timestamp in milliseconds or null if never updated
   */
  getRoutstr21ModelsLastUpdate(): number | null;

  /**
   * Set routstr21 models last update timestamp
   * @param timestamp Timestamp in milliseconds
   */
  setRoutstr21ModelsLastUpdate(timestamp: number): void;
}
