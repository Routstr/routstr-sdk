/**
 * Interfaces for the model and provider discovery system
 * These abstractions allow the discovery logic to be independent of storage implementation
 */

import type { Model, ProviderInfo } from "../core/types";
import type { ModelIdMappings } from "../core/modelMappings";
import type { ModelPathWhitelist } from "../core/modelPathWhitelist";
export { ProviderInfo };

/**
 * The curated image-model recommendation document (kind 38423, `d` =
 * `routstr-image-models`).
 *
 * `models` is the advertised order — best first — and is the only field routing
 * needs; `groups` labels those ids for display ("Best", "Cheapest", …). Every
 * model the providers serve remains usable, so this list ranks a catalogue
 * rather than restricting it.
 */
export interface ImageModelCuration {
  /** Recommended model ids, best first. */
  models: string[];
  /** Named groups, in display order. */
  groups: Array<{ name: string; models: string[] }>;
}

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
   * Replaceable 38421 addresses (`<author>:<d>`) this client still follows for
   * an origin, so a withdrawal that drops its `u` tag stays fetchable after a
   * restart. Persisted state is evidence of *tracking*, never of admission:
   * every read re-decides admissibility from signed events.
   */
  getEnclavaTrackedAddresses?(): Record<string, string[]>;
  /**
   * Persist the followed-address map. Returning the write (instead of firing
   * and forgetting it) is what lets a caller confirm durability before it
   * deletes evidence that only this record can attribute after a restart.
   */
  setEnclavaTrackedAddresses?(
    addresses: Record<string, string[]>,
  ): Promise<void> | void;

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

  /**
   * Cached image-model curation snapshot, or null before the first fetch.
   *
   * Optional: an adapter without these four methods still works — the event
   * store keeps the signed document, so each read costs no network when the
   * query TTL is warm. Implement them to skip re-reading the store on every call.
   */
  getImageModelCuration?(): ImageModelCuration | null;
  setImageModelCuration?(curation: ImageModelCuration | null): void;
  getImageModelCurationLastUpdate?(): number | null;
  setImageModelCurationLastUpdate?(timestamp: number): void;
}
