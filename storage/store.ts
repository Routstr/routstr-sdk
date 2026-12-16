import { CREDENTIAL_KEYS, isCredentialStorageKey } from "./credentialKeys";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { DiscoveryAdapter, ImageModelCuration, ModelPathWhitelistEvents } from "../discovery/interfaces";
import type { CachedReceiveTokenWrite, LightningInvoiceEntry, StorageAdapter, XCashuTokenEntry } from "../wallet/interfaces";
import { bindStorageIdentity } from "../wallet/storageIdentity";
import type { ProviderInfo, Model } from "../core";
import type { ModelIdMappings } from "../core/modelMappings";
import type { ModelPathWhitelist } from "../core/modelPathWhitelist";
import { SDK_STORAGE_KEYS } from "./keys";
import type { StorageDriver, SdkStorageState } from "./types";

const normalizeBaseUrl = (baseUrl: string): string =>
  baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;

/**
 * Normalize invoice storage keys and record baseUrls, merging duplicate
 * spellings of the same provider into one list rather than overwriting one
 * copy with another. Records are deduplicated by `invoiceId`, keeping the last
 * occurrence (the most recent write wins).
 */
const normalizeLightningInvoices = (
  value: Record<string, LightningInvoiceEntry[]>
): SdkStorageState["lightningInvoices"] => {
  const merged = new Map<string, Map<string, LightningInvoiceEntry>>();
  for (const [baseUrl, entries] of Object.entries(value ?? {})) {
    const normalized = normalizeBaseUrl(baseUrl);
    let byId = merged.get(normalized);
    if (!byId) merged.set(normalized, byId = new Map());
    for (const entry of entries ?? []) {
      byId.set(entry.invoiceId, {
        ...entry,
        baseUrl: normalizeBaseUrl(entry.baseUrl || baseUrl),
      });
    }
  }
  const normalized: SdkStorageState["lightningInvoices"] = {};
  for (const [baseUrl, byId] of merged) {
    normalized[baseUrl] = [...byId.values()];
  }
  return normalized;
};

type XCashuTokenWrite = Omit<XCashuTokenEntry, "createdAt" | "tryCount"> &
  Partial<Pick<XCashuTokenEntry, "createdAt" | "tryCount">>;

export interface SdkStoreOptions {
  driver: StorageDriver;
}

export interface SdkStorageStore extends SdkStorageState {
  /** Wait for API key and token writes to reach storage. Retries a write that
   *  failed, and rejects while storage keeps failing. */
  flush: () => Promise<void>;
  setNostrQueryLastUpdate: (value: Record<string, number>) => void;
  setModelsFromAllProviders: (value: Record<string, Model[]>) => void;
  setLastUsedModel: (value: string | null) => void;
  setBaseUrlsList: (value: string[]) => void;
  setBaseUrlsLastUpdate: (value: number | null) => void;
  setDisabledProviders: (value: string[]) => void;
  setManuallyDisabledProviders: (value: string[]) => void;
  setManuallyEnabledProviders: (value: string[]) => void;
  setUserEnabledReviewLabels: (value: string[]) => void;
  setMintsFromAllProviders: (value: Record<string, string[]>) => void;
  setInfoFromAllProviders: (value: Record<string, ProviderInfo>) => void;
  setLastModelsUpdate: (value: Record<string, number>) => void;
  setApiKeys: (
    value:
      | Array<{
          baseUrl: string;
          key: string;
          balance?: number;
          reserved?: number;
          lastUsed?: number | null;
          refundPendingAt?: number;
        }>
      | ((current: SdkStorageStore["apiKeys"]) => SdkStorageStore["apiKeys"])
  ) => void;
  setChildKeys: (
    value: Array<{
      parentBaseUrl: string;
      childKey: string;
      balance?: number;
      balanceLimit?: number;
      validityDate?: number;
      createdAt?: number;
    }>
  ) => void;
  setXcashuTokens: (
    value: Record<string, XCashuTokenWrite[]>
  ) => void;
  updateXcashuTokenTryCount: (token: string, tryCount: number) => void;
  setLightningInvoices: (
    value: Record<string, LightningInvoiceEntry[]>
  ) => void;
  setModelIdMappingsEvent: (value: import("applesauce-core/helpers").NostrEvent) => void;
  setModelPathWhitelistEvents: (value: ModelPathWhitelistEvents) => void;
  setModelPathWhitelistEvent: (value: import("applesauce-core/helpers").NostrEvent | null) => void;
  setModelIdMappings: (value: ModelIdMappings | null) => void;
  setModelPathWhitelist: (value: ModelPathWhitelist | null) => void;
  setModelIdMappingsLastUpdate: (value: number | null) => void;
  setModelPathWhitelistLastUpdate: (value: number | null) => void;
  setRoutstr21Models: (value: string[]) => void;
  setRoutstr21ModelsLastUpdate: (value: number | null) => void;
  setImageModelCuration: (value: ImageModelCuration | null) => void;
  setImageModelCurationLastUpdate: (value: number | null) => void;
  /**
   * Persist the followed Enclava listing addresses. Resolves when the write
   * has landed, so a caller can confirm durability before relying on it to
   * attribute a withdrawal after a restart.
   */
  setEnclavaTrackedAddresses: (
    value: Record<string, string[]>
  ) => Promise<void>;
  setCachedReceiveTokens: (value: CachedReceiveTokenWrite[]) => void;
  setClientIds: (
    value:
      | Array<{
          clientId: string;
          name: string;
          apiKey: string;
          createdAt?: number;
          lastUsed?: number | null;
        }>
      | ((
          current: SdkStorageStore["clientIds"]
        ) => SdkStorageStore["clientIds"])
  ) => void;
  // ========== Failure Tracking ==========
  setFailedProviders: (value: string[]) => void;
  addFailedProvider: (baseUrl: string) => void;
  removeFailedProvider: (baseUrl: string) => void;
  setLastFailed: (value: Record<string, number>) => void;
  setLastFailedTimestamp: (baseUrl: string, timestamp: number) => void;
  setModelFailureStreaks: (value: SdkStorageStore["modelFailureStreaks"]) => void;
  setProvidersOnCooldown: (value: SdkStorageStore["providersOnCooldown"]) => void;
  addProviderOnCooldown: (
    baseUrl: string,
    timestamp: number,
    modelId?: string,
    modelPath?: string,
    cooldownUntil?: number,
    transportFailure?: true
  ) => void;
  /** Remove one cooldown scope: provider + path when modelPath is present,
   * otherwise provider + modelId (undefined modelId means provider-wide). */
  removeProviderFromCooldown: (
    baseUrl: string,
    modelId?: string,
    modelPath?: string
  ) => void;
  /** Remove every cooldown entry for the provider (provider-wide release). */
  removeAllProviderCooldowns: (baseUrl: string) => void;
  clearProvidersOnCooldown: () => void;
}

/** Store type returned after async initialization */
export type SdkStore = StoreApi<SdkStorageStore>;

const createEmptyStore = (
  driver: StorageDriver,
  flush: () => Promise<void>
): SdkStore =>
  createStore<SdkStorageStore>((set, get) => ({
    flush,
    nostrQueryLastUpdate: {},
    setNostrQueryLastUpdate: (value) => {
      void driver.setItem(SDK_STORAGE_KEYS.NOSTR_QUERY_LAST_UPDATE, value);
      set({ nostrQueryLastUpdate: value });
    },
    modelsFromAllProviders: {},
    lastUsedModel: null,
    baseUrlsList: [],
    lastBaseUrlsUpdate: null,
    disabledProviders: [],
    manuallyDisabledProviders: [],
    manuallyEnabledProviders: [],
    userEnabledReviewLabels: [],
    mintsFromAllProviders: {},
    infoFromAllProviders: {},
    lastModelsUpdate: {},
    apiKeys: [],
    childKeys: [],
    xcashuTokens: {},
    lightningInvoices: {},
    modelIdMappingsEvent: null,
    modelPathWhitelistEvent: null,
    modelPathWhitelistEvents: null,
    modelIdMappings: null,
    modelPathWhitelist: null,
    lastModelIdMappingsUpdate: null,
    lastModelPathWhitelistUpdate: null,
    routstr21Models: [],
    lastRoutstr21ModelsUpdate: null,
    imageModelCuration: null,
    lastImageModelCurationUpdate: null,
    enclavaTrackedAddresses: {},
    cachedReceiveTokens: [],
    clientIds: [],
    failedProviders: [],
    lastFailed: {},
    providersOnCooldown: [],
    modelFailureStreaks: [],
    setModelsFromAllProviders: (value) => {
      const normalized: Record<string, Model[]> = {};
      for (const [baseUrl, models] of Object.entries(value)) {
        normalized[normalizeBaseUrl(baseUrl)] = models;
      }
      void driver.setItem(
        SDK_STORAGE_KEYS.MODELS_FROM_ALL_PROVIDERS,
        normalized
      );
      set({ modelsFromAllProviders: normalized });
    },
    setLastUsedModel: (value) => {
      void driver.setItem(SDK_STORAGE_KEYS.LAST_USED_MODEL, value);
      set({ lastUsedModel: value });
    },
    setBaseUrlsList: (value) => {
      const normalized = value.map((url) => normalizeBaseUrl(url));
      void driver.setItem(SDK_STORAGE_KEYS.BASE_URLS_LIST, normalized);
      set({ baseUrlsList: normalized });
    },
    setBaseUrlsLastUpdate: (value) => {
      void driver.setItem(SDK_STORAGE_KEYS.LAST_BASE_URLS_UPDATE, value);
      set({ lastBaseUrlsUpdate: value });
    },
    setDisabledProviders: (value) => {
      const normalized = value.map((url) => normalizeBaseUrl(url));
      void driver.setItem(SDK_STORAGE_KEYS.DISABLED_PROVIDERS, normalized);
      set({ disabledProviders: normalized });
    },
    setManuallyDisabledProviders: (value) => {
      const normalized = value.map((url) => normalizeBaseUrl(url));
      void driver.setItem(SDK_STORAGE_KEYS.MANUALLY_DISABLED_PROVIDERS, normalized);
      set({ manuallyDisabledProviders: normalized });
    },
    setManuallyEnabledProviders: (value) => {
      const normalized = value.map((url) => normalizeBaseUrl(url));
      void driver.setItem(SDK_STORAGE_KEYS.MANUALLY_ENABLED_PROVIDERS, normalized);
      set({ manuallyEnabledProviders: normalized });
    },
    setUserEnabledReviewLabels: (value) => {
      const normalized = [
        ...new Set(value.map((label) => label.trim().toLowerCase()).filter(Boolean)),
      ];
      void driver.setItem(SDK_STORAGE_KEYS.USER_ENABLED_REVIEW_LABELS, normalized);
      set({ userEnabledReviewLabels: normalized });
    },
    setMintsFromAllProviders: (value) => {
      const normalized: Record<string, string[]> = {};
      for (const [baseUrl, mints] of Object.entries(value)) {
        normalized[normalizeBaseUrl(baseUrl)] = mints.map((mint) =>
          mint.endsWith("/") ? mint.slice(0, -1) : mint
        );
      }
      void driver.setItem(
        SDK_STORAGE_KEYS.MINTS_FROM_ALL_PROVIDERS,
        normalized
      );
      set({ mintsFromAllProviders: normalized });
    },
    setInfoFromAllProviders: (value) => {
      const normalized: Record<string, ProviderInfo> = {};
      for (const [baseUrl, info] of Object.entries(value)) {
        normalized[normalizeBaseUrl(baseUrl)] = info;
      }
      void driver.setItem(SDK_STORAGE_KEYS.INFO_FROM_ALL_PROVIDERS, normalized);
      set({ infoFromAllProviders: normalized });
    },
    setLastModelsUpdate: (value) => {
      const normalized: Record<string, number> = {};
      for (const [baseUrl, timestamp] of Object.entries(value)) {
        normalized[normalizeBaseUrl(baseUrl)] = timestamp;
      }
      void driver.setItem(SDK_STORAGE_KEYS.LAST_MODELS_UPDATE, normalized);
      set({ lastModelsUpdate: normalized });
    },
    setApiKeys: (value) => {
      set((state) => {
        const updates =
          typeof value === "function" ? value(state.apiKeys) : value;
        const normalized = updates.map((entry) => ({
          ...entry,
          baseUrl: normalizeBaseUrl(entry.baseUrl),
          balance: entry.balance ?? 0,
          reserved: entry.reserved ?? 0,
          lastUsed: entry.lastUsed ?? null,
        }));
        void driver.setItem(SDK_STORAGE_KEYS.API_KEYS, normalized);
        return { apiKeys: normalized };
      });
    },
    setChildKeys: (
      value:
        | Array<{
            parentBaseUrl: string;
            childKey: string;
            balance?: number;
            balanceLimit?: number;
            validityDate?: number;
            createdAt?: number;
          }>
        | ((
            current: SdkStorageStore["childKeys"]
          ) => SdkStorageStore["childKeys"])
    ) => {
      set((state) => {
        const updates =
          typeof value === "function" ? value(state.childKeys) : value;
        const normalized = updates.map((entry) => ({
          parentBaseUrl: normalizeBaseUrl(entry.parentBaseUrl),
          childKey: entry.childKey,
          balance: entry.balance ?? 0,
          balanceLimit: entry.balanceLimit,
          validityDate: entry.validityDate,
          createdAt: entry.createdAt ?? Date.now(),
        }));
        void driver.setItem(SDK_STORAGE_KEYS.CHILD_KEYS, normalized);
        return { childKeys: normalized };
      });
    },
    setXcashuTokens: (value) => {
      const normalized: SdkStorageState["xcashuTokens"] = {};
      for (const [baseUrl, tokens] of Object.entries(value)) {
        normalized[normalizeBaseUrl(baseUrl)] = tokens.map((entry) => ({
          ...entry,
          baseUrl: normalizeBaseUrl(entry.baseUrl),
          createdAt: entry.createdAt ?? Date.now(),
          tryCount: entry.tryCount ?? 0,
        }));
      }
      void driver.setItem(SDK_STORAGE_KEYS.XCASHU_TOKENS, normalized);
      set({ xcashuTokens: normalized });
    },
    updateXcashuTokenTryCount: (token, tryCount) => {
      const currentTokens = get().xcashuTokens;
      const updatedTokens: Record<
        string,
        Array<{
          baseUrl: string;
          token: string;
          createdAt: number;
          tryCount: number;
        }>
      > = {};

      for (const [baseUrl, tokens] of Object.entries(currentTokens)) {
        updatedTokens[baseUrl] = tokens.map((entry) =>
          entry.token === token ? { ...entry, tryCount } : entry
        );
      }

      void driver.setItem(SDK_STORAGE_KEYS.XCASHU_TOKENS, updatedTokens);
      set({ xcashuTokens: updatedTokens });
    },
    setLightningInvoices: (value) => {
      const normalized = normalizeLightningInvoices(value);
      void driver.setItem(SDK_STORAGE_KEYS.LIGHTNING_INVOICES, normalized);
      set({ lightningInvoices: normalized });
    },
    setModelIdMappingsEvent: (value) => {
      void driver.setItem(SDK_STORAGE_KEYS.MODEL_ID_MAPPINGS_EVENT, value);
      set({ modelIdMappingsEvent: value });
    },
    setModelPathWhitelistEvents: (value) => {
      void driver.setItem(SDK_STORAGE_KEYS.MODEL_PATH_WHITELIST_EVENTS, value);
      set({ modelPathWhitelistEvents: value });
    },
    setModelPathWhitelistEvent: (value) => {
      void driver.setItem(SDK_STORAGE_KEYS.MODEL_PATH_WHITELIST_EVENT, value);
      set({ modelPathWhitelistEvent: value });
    },
    setModelIdMappings: (value) => {
      void driver.setItem(SDK_STORAGE_KEYS.MODEL_ID_MAPPINGS, value);
      set({ modelIdMappings: value });
    },
    setModelPathWhitelist: (value) => {
      void driver.setItem(SDK_STORAGE_KEYS.MODEL_PATH_WHITELIST, value);
      set({ modelPathWhitelist: value });
    },
    setModelIdMappingsLastUpdate: (value) => {
      void driver.setItem(SDK_STORAGE_KEYS.LAST_MODEL_ID_MAPPINGS_UPDATE, value);
      set({ lastModelIdMappingsUpdate: value });
    },
    setModelPathWhitelistLastUpdate: (value) => {
      void driver.setItem(SDK_STORAGE_KEYS.LAST_MODEL_PATH_WHITELIST_UPDATE, value);
      set({ lastModelPathWhitelistUpdate: value });
    },
    setRoutstr21Models: (value) => {
      void driver.setItem(SDK_STORAGE_KEYS.ROUTSTR21_MODELS, value);
      set({ routstr21Models: value });
    },
    setRoutstr21ModelsLastUpdate: (value) => {
      void driver.setItem(SDK_STORAGE_KEYS.LAST_ROUTSTR21_MODELS_UPDATE, value);
      set({ lastRoutstr21ModelsUpdate: value });
    },
    setImageModelCuration: (value) => {
      void driver.setItem(SDK_STORAGE_KEYS.IMAGE_MODEL_CURATION, value);
      set({ imageModelCuration: value });
    },
    setImageModelCurationLastUpdate: (value) => {
      void driver.setItem(SDK_STORAGE_KEYS.LAST_IMAGE_MODEL_CURATION_UPDATE, value);
      set({ lastImageModelCurationUpdate: value });
    },
    setEnclavaTrackedAddresses: (value) => {
      set({ enclavaTrackedAddresses: value });
      const write = driver.setItem(
        SDK_STORAGE_KEYS.ENCLAVA_TRACKED_ADDRESSES,
        value
      );
      // Not a credential, but pruning depends on this landing: an untagged
      // withdrawal can only be attributed by the persisted copy of this map.
      write.catch((error) => {
        console.error(
          `[sdk store] write failed for "${SDK_STORAGE_KEYS.ENCLAVA_TRACKED_ADDRESSES}":`,
          error
        );
      });
      return write;
    },
    setCachedReceiveTokens: (value) => {
      const normalized = value.map((entry) => ({
        token: entry.token,
        amount: entry.amount,
        unit: entry.unit || "sat",
        createdAt: entry.createdAt ?? Date.now(),
        ...(entry.cleanup?.length ? { cleanup: entry.cleanup } : {}),
        ...(entry.received ? { received: entry.received } : {}),
      }));
      void driver.setItem(SDK_STORAGE_KEYS.CACHED_RECEIVE_TOKENS, normalized);
      set({ cachedReceiveTokens: normalized });
    },
    setClientIds: (value) => {
      set((state) => {
        const updates =
          typeof value === "function" ? value(state.clientIds) : value;
        const normalized = updates.map((entry) => ({
          ...entry,
          createdAt: entry.createdAt ?? Date.now(),
          lastUsed: entry.lastUsed ?? null,
        }));
        void driver.setItem(SDK_STORAGE_KEYS.CLIENT_IDS, normalized);
        return { clientIds: normalized };
      });
    },
    // ========== Failure Tracking ==========
    setFailedProviders: (value) => {
      const normalized = value.map((url) => normalizeBaseUrl(url));
      void driver.setItem(SDK_STORAGE_KEYS.FAILED_PROVIDERS, normalized);
      set({ failedProviders: normalized });
    },
    addFailedProvider: (baseUrl) => {
      const normalized = normalizeBaseUrl(baseUrl);
      const current = get().failedProviders;
      if (!current.includes(normalized)) {
        const updated = [...current, normalized];
        void driver.setItem(SDK_STORAGE_KEYS.FAILED_PROVIDERS, updated);
        set({ failedProviders: updated });
      }
    },
    removeFailedProvider: (baseUrl) => {
      const normalized = normalizeBaseUrl(baseUrl);
      const current = get().failedProviders;
      const updated = current.filter((url) => url !== normalized);
      void driver.setItem(SDK_STORAGE_KEYS.FAILED_PROVIDERS, updated);
      set({ failedProviders: updated });
    },
    setLastFailed: (value) => {
      const normalized: Record<string, number> = {};
      for (const [baseUrl, timestamp] of Object.entries(value)) {
        normalized[normalizeBaseUrl(baseUrl)] = timestamp;
      }
      void driver.setItem(SDK_STORAGE_KEYS.LAST_FAILED, normalized);
      set({ lastFailed: normalized });
    },
    setLastFailedTimestamp: (baseUrl, timestamp) => {
      const normalized = normalizeBaseUrl(baseUrl);
      const current = get().lastFailed;
      const updated = { ...current, [normalized]: timestamp };
      void driver.setItem(SDK_STORAGE_KEYS.LAST_FAILED, updated);
      set({ lastFailed: updated });
    },
    setModelFailureStreaks: (value) => {
      const normalized = value.map((entry) => ({ ...entry, baseUrl: normalizeBaseUrl(entry.baseUrl) }));
      void driver.setItem(SDK_STORAGE_KEYS.MODEL_FAILURE_STREAKS, normalized);
      set({ modelFailureStreaks: normalized });
    },
    setProvidersOnCooldown: (value) => {
      const normalized = value.map((entry) => ({
        baseUrl: normalizeBaseUrl(entry.baseUrl),
        modelId: entry.modelId,
        modelPath: entry.modelPath,
        timestamp: entry.timestamp,
        cooldownUntil: entry.cooldownUntil,
        ...(entry.transportFailure ? { transportFailure: true as const } : {}),
      }));
      void driver.setItem(SDK_STORAGE_KEYS.PROVIDERS_ON_COOLDOWN, normalized);
      set({ providersOnCooldown: normalized });
    },
    addProviderOnCooldown: (baseUrl, timestamp, modelId, modelPath, cooldownUntil, transportFailure) => {
      const normalized = normalizeBaseUrl(baseUrl);
      const current = get().providersOnCooldown;
      const updated = current.filter((entry) => !(entry.baseUrl === normalized && entry.modelPath === modelPath && (modelPath !== undefined || entry.modelId === modelId)));
      updated.push({ baseUrl: normalized, modelId, modelPath, timestamp, cooldownUntil,
        ...(transportFailure ? { transportFailure } : {}) });
      void driver.setItem(SDK_STORAGE_KEYS.PROVIDERS_ON_COOLDOWN, updated);
      set({ providersOnCooldown: updated });
    },
    removeProviderFromCooldown: (baseUrl, modelId, modelPath) => {
      const normalized = normalizeBaseUrl(baseUrl);
      const current = get().providersOnCooldown;
      // Paths are identities independent of modelId, matching ProviderManager.
      // Without a path, undefined modelId removes only provider-wide entries.
      const updated = current.filter(
        (entry) =>
          !(
            entry.baseUrl === normalized &&
            entry.modelPath === modelPath &&
            (modelPath !== undefined || entry.modelId === modelId)
          )
      );
      void driver.setItem(SDK_STORAGE_KEYS.PROVIDERS_ON_COOLDOWN, updated);
      set({ providersOnCooldown: updated });
    },
    removeAllProviderCooldowns: (baseUrl) => {
      const normalized = normalizeBaseUrl(baseUrl);
      const current = get().providersOnCooldown;
      const updated = current.filter(
        (entry) => entry.baseUrl !== normalized
      );
      void driver.setItem(SDK_STORAGE_KEYS.PROVIDERS_ON_COOLDOWN, updated);
      set({ providersOnCooldown: updated });
    },
    clearProvidersOnCooldown: () => {
      void driver.setItem(SDK_STORAGE_KEYS.PROVIDERS_ON_COOLDOWN, []);
      set({ providersOnCooldown: [] });
    },
  }));

const hydrateStoreFromDriver = async (
  store: SdkStore,
  driver: StorageDriver
): Promise<void> => {
  const [
    nostrQueryLastUpdate,
    rawModels,
    lastUsedModel,
    rawBaseUrls,
    lastBaseUrlsUpdate,
    rawDisabledProviders,
    rawManuallyDisabledProviders,
    rawManuallyEnabledProviders,
    rawUserEnabledReviewLabels,
    rawMints,
    rawInfo,
    rawLastModelsUpdate,
    rawApiKeys,
    rawChildKeys,
    rawXcashuTokens,
    rawLightningInvoices,
    rawModelIdMappingsEvent,
    rawModelPathWhitelistEvent,
    rawModelPathWhitelistEvents,
    rawModelIdMappings,
    rawModelPathWhitelist,
    rawLastModelIdMappingsUpdate,
    rawLastModelPathWhitelistUpdate,
    rawRoutstr21Models,
    rawLastRoutstr21ModelsUpdate,
    rawImageModelCuration,
    rawLastImageModelCurationUpdate,
    rawEnclavaTrackedAddresses,
    rawCachedReceiveTokens,
    rawClientIds,
    rawFailedProviders,
    rawLastFailed,
    rawProvidersOnCooldown,
    rawModelFailureStreaks,
  ] = await Promise.all([
    driver.getItem<Record<string, number>>(SDK_STORAGE_KEYS.NOSTR_QUERY_LAST_UPDATE, {}),
    driver.getItem<Record<string, Model[]>>(
      SDK_STORAGE_KEYS.MODELS_FROM_ALL_PROVIDERS,
      {}
    ),
    driver.getItem<string | null>(SDK_STORAGE_KEYS.LAST_USED_MODEL, null),
    driver.getItem<string[]>(SDK_STORAGE_KEYS.BASE_URLS_LIST, []),
    driver.getItem<number | null>(SDK_STORAGE_KEYS.LAST_BASE_URLS_UPDATE, null),
    driver.getItem<string[]>(SDK_STORAGE_KEYS.DISABLED_PROVIDERS, []),
    driver.getItem<string[]>(SDK_STORAGE_KEYS.MANUALLY_DISABLED_PROVIDERS, []),
    driver.getItem<string[]>(SDK_STORAGE_KEYS.MANUALLY_ENABLED_PROVIDERS, []),
    driver.getItem<string[]>(SDK_STORAGE_KEYS.USER_ENABLED_REVIEW_LABELS, []),
    driver.getItem<Record<string, string[]>>(
      SDK_STORAGE_KEYS.MINTS_FROM_ALL_PROVIDERS,
      {}
    ),
    driver.getItem<Record<string, ProviderInfo>>(
      SDK_STORAGE_KEYS.INFO_FROM_ALL_PROVIDERS,
      {}
    ),
    driver.getItem<Record<string, number>>(
      SDK_STORAGE_KEYS.LAST_MODELS_UPDATE,
      {}
    ),
    driver.getItem<
      Array<{
        baseUrl: string;
        key: string;
        balance?: number;
        reserved?: number;
        lastUsed?: number | null;
      }>
    >(SDK_STORAGE_KEYS.API_KEYS, []),
    driver.getItem<
      Array<{
        parentBaseUrl: string;
        childKey: string;
        balance?: number;
        balanceLimit?: number;
        validityDate?: number;
        createdAt?: number;
      }>
    >(SDK_STORAGE_KEYS.CHILD_KEYS, []),
    driver.getItem<Record<string, XCashuTokenWrite[]>>(SDK_STORAGE_KEYS.XCASHU_TOKENS, {}),
    driver.getItem<Record<string, LightningInvoiceEntry[]>>(SDK_STORAGE_KEYS.LIGHTNING_INVOICES, {}),
    driver.getItem<import("applesauce-core/helpers").NostrEvent | null>(SDK_STORAGE_KEYS.MODEL_ID_MAPPINGS_EVENT, null),
    driver.getItem<import("applesauce-core/helpers").NostrEvent | null>(SDK_STORAGE_KEYS.MODEL_PATH_WHITELIST_EVENT, null),
    driver.getItem<ModelPathWhitelistEvents | null>(SDK_STORAGE_KEYS.MODEL_PATH_WHITELIST_EVENTS, null),
    driver.getItem<ModelIdMappings | null>(SDK_STORAGE_KEYS.MODEL_ID_MAPPINGS, null),
    driver.getItem<ModelPathWhitelist | null>(SDK_STORAGE_KEYS.MODEL_PATH_WHITELIST, null),
    driver.getItem<number | null>(SDK_STORAGE_KEYS.LAST_MODEL_ID_MAPPINGS_UPDATE, null),
    driver.getItem<number | null>(SDK_STORAGE_KEYS.LAST_MODEL_PATH_WHITELIST_UPDATE, null),
    driver.getItem<string[]>(SDK_STORAGE_KEYS.ROUTSTR21_MODELS, []),
    driver.getItem<number | null>(
      SDK_STORAGE_KEYS.LAST_ROUTSTR21_MODELS_UPDATE,
      null
    ),
    driver.getItem<ImageModelCuration | null>(
      SDK_STORAGE_KEYS.IMAGE_MODEL_CURATION,
      null
    ),
    driver.getItem<number | null>(
      SDK_STORAGE_KEYS.LAST_IMAGE_MODEL_CURATION_UPDATE,
      null
    ),
    driver.getItem<Record<string, string[]>>(SDK_STORAGE_KEYS.ENCLAVA_TRACKED_ADDRESSES, {}),
    driver.getItem<CachedReceiveTokenWrite[]>(SDK_STORAGE_KEYS.CACHED_RECEIVE_TOKENS, []),
    driver.getItem<
      Array<{
        clientId: string;
        name: string;
        apiKey: string;
        createdAt?: number;
        lastUsed?: number | null;
      }>
    >(SDK_STORAGE_KEYS.CLIENT_IDS, []),
    driver.getItem<string[]>(SDK_STORAGE_KEYS.FAILED_PROVIDERS, []),
    driver.getItem<Record<string, number>>(SDK_STORAGE_KEYS.LAST_FAILED, {}),
    driver.getItem<SdkStorageStore["providersOnCooldown"]>(SDK_STORAGE_KEYS.PROVIDERS_ON_COOLDOWN, []),
    driver.getItem<SdkStorageStore["modelFailureStreaks"]>(SDK_STORAGE_KEYS.MODEL_FAILURE_STREAKS, []),
  ]);

  const modelsFromAllProviders = Object.fromEntries(
    Object.entries(rawModels).map(([baseUrl, models]) => [
      normalizeBaseUrl(baseUrl),
      models,
    ])
  );

  const baseUrlsList = rawBaseUrls.map((url) => normalizeBaseUrl(url));

  const disabledProviders = rawDisabledProviders.map((url) =>
    normalizeBaseUrl(url)
  );

  const manuallyDisabledProviders = rawManuallyDisabledProviders.map((url) =>
    normalizeBaseUrl(url)
  );

  const manuallyEnabledProviders = rawManuallyEnabledProviders.map((url) =>
    normalizeBaseUrl(url)
  );

  const userEnabledReviewLabels = [
    ...new Set(
      (rawUserEnabledReviewLabels ?? [])
        .map((label) => label.trim().toLowerCase())
        .filter(Boolean)
    ),
  ];

  const mintsFromAllProviders = Object.fromEntries(
    Object.entries(rawMints).map(([baseUrl, mints]) => [
      normalizeBaseUrl(baseUrl),
      mints.map((mint) => (mint.endsWith("/") ? mint.slice(0, -1) : mint)),
    ])
  );

  const infoFromAllProviders = Object.fromEntries(
    Object.entries(rawInfo).map(([baseUrl, info]) => [
      normalizeBaseUrl(baseUrl),
      info,
    ])
  );

  const lastModelsUpdate = Object.fromEntries(
    Object.entries(rawLastModelsUpdate).map(([baseUrl, timestamp]) => [
      normalizeBaseUrl(baseUrl),
      timestamp,
    ])
  );

  const apiKeys = rawApiKeys.map((entry) => ({
    ...entry,
    baseUrl: normalizeBaseUrl(entry.baseUrl),
    balance: entry.balance ?? 0,
    reserved: entry.reserved ?? 0,
    lastUsed: entry.lastUsed ?? null,
  }));

  const childKeys = rawChildKeys.map((entry) => ({
    parentBaseUrl: normalizeBaseUrl(entry.parentBaseUrl),
    childKey: entry.childKey,
    balance: entry.balance ?? 0,
    balanceLimit: entry.balanceLimit,
    validityDate: entry.validityDate,
    createdAt: entry.createdAt ?? Date.now(),
  }));

  const xcashuTokens = Object.fromEntries(
    Object.entries(rawXcashuTokens).map(([baseUrl, tokens]) => [
      normalizeBaseUrl(baseUrl),
      tokens.map((entry) => ({
        baseUrl: normalizeBaseUrl(entry.baseUrl),
        token: entry.token,
        createdAt: entry.createdAt ?? Date.now(),
        tryCount: entry.tryCount ?? 0,
        ...(entry.topUpState === "unsent" || entry.topUpState === "pending" || entry.topUpState === "settled_cleanup_pending"
          ? { topUpState: entry.topUpState }
          : {}),
        ...(entry.topUpPending === true ? { topUpPending: true as const } : {}),
      })),
    ])
  );

  const lightningInvoices = normalizeLightningInvoices(rawLightningInvoices ?? {});

  const routstr21Models = rawRoutstr21Models;
  const lastRoutstr21ModelsUpdate = rawLastRoutstr21ModelsUpdate;
  const imageModelCuration = rawImageModelCuration;
  const lastImageModelCurationUpdate = rawLastImageModelCurationUpdate;
  const enclavaTrackedAddresses = rawEnclavaTrackedAddresses ?? {};

  const cachedReceiveTokens = rawCachedReceiveTokens?.map((entry) => ({
    token: entry.token,
    amount: entry.amount,
    unit: entry.unit || "sat",
    createdAt: entry.createdAt ?? Date.now(),
    ...(entry.cleanup?.length ? { cleanup: entry.cleanup } : {}),
    ...(entry.received ? { received: entry.received } : {}),
  }));

  const clientIds = rawClientIds.map((entry) => ({
    ...entry,
    createdAt: entry.createdAt ?? Date.now(),
    lastUsed: entry.lastUsed ?? null,
  }));

  const failedProviders = rawFailedProviders.map((url) =>
    normalizeBaseUrl(url)
  );
  const lastFailed = Object.fromEntries(
    Object.entries(rawLastFailed).map(([baseUrl, timestamp]) => [
      normalizeBaseUrl(baseUrl),
      timestamp,
    ])
  );
  const providersOnCooldown = rawProvidersOnCooldown.map((entry) => ({
    baseUrl: normalizeBaseUrl(entry.baseUrl),
    modelId: entry.modelId,
    modelPath: entry.modelPath,
    timestamp: entry.timestamp,
    cooldownUntil: entry.cooldownUntil,
    ...(entry.transportFailure ? { transportFailure: true as const } : {}),
  }));

  const ownedTokens = new Set(
    Object.values(xcashuTokens).flatMap((tokens) =>
      tokens.map((entry) => entry.token)
    )
  );
  const deduplicatedReceiveTokens = cachedReceiveTokens.filter(
    // A recovery entry with cleanup metadata owns a retry, not just a copy.
    (entry) => entry.cleanup?.length || !ownedTokens.has(entry.token)
  );
  store.setState({
    nostrQueryLastUpdate,
    modelsFromAllProviders,
    lastUsedModel,
    baseUrlsList,
    lastBaseUrlsUpdate,
    disabledProviders,
    manuallyDisabledProviders,
    manuallyEnabledProviders,
    userEnabledReviewLabels,
    mintsFromAllProviders,
    infoFromAllProviders,
    lastModelsUpdate,
    apiKeys,
    childKeys,
    xcashuTokens,
    lightningInvoices,
    modelIdMappingsEvent: rawModelIdMappingsEvent,
    modelPathWhitelistEvent: rawModelPathWhitelistEvent,
    modelPathWhitelistEvents: rawModelPathWhitelistEvents,
    modelIdMappings: rawModelIdMappings,
    modelPathWhitelist: rawModelPathWhitelist,
    lastModelIdMappingsUpdate: rawLastModelIdMappingsUpdate,
    lastModelPathWhitelistUpdate: rawLastModelPathWhitelistUpdate,
    routstr21Models,
    lastRoutstr21ModelsUpdate,
    imageModelCuration,
    lastImageModelCurationUpdate,
    enclavaTrackedAddresses,
    cachedReceiveTokens: deduplicatedReceiveTokens,
    clientIds,
    failedProviders,
    lastFailed,
    providersOnCooldown,
    modelFailureStreaks: rawModelFailureStreaks.map((entry) => ({ ...entry, baseUrl: normalizeBaseUrl(entry.baseUrl) })),
  });

  // Hydrate first so a later flush retries the deduplicated in-memory value.
  // The tracked driver logs failures; payment remains blocked until flush works.
  if (deduplicatedReceiveTokens.length !== cachedReceiveTokens.length) {
    void driver.setItem(
      SDK_STORAGE_KEYS.CACHED_RECEIVE_TOKENS,
      deduplicatedReceiveTokens
    ).catch(() => {});
  }
};

type CredentialKey = keyof typeof CREDENTIAL_KEYS;

export const createSdkStore = ({
  driver,
}: SdkStoreOptions): { store: SdkStore; hydrate: Promise<void> } => {
  // Setters write without waiting. Keep the latest credential write per key
  // so flush() can wait for it, and retry it from memory if it failed.
  const latestWrites = new Map<CredentialKey, Promise<void>>();
  const trackedDriver: StorageDriver = {
    getItem: (key, defaultValue) => driver.getItem(key, defaultValue),
    removeItem: (key) => driver.removeItem(key),
    setItem: (key, value) => {
      const write = driver.setItem(key, value);
      if (isCredentialStorageKey(key)) {
        latestWrites.set(key as CredentialKey, write);
        write.catch((error) => {
          console.error(`[sdk store] write failed for "${key}":`, error);
        });
      }
      return write;
    },
  };
  const flush = async (): Promise<void> => {
    await Promise.all(
      [...latestWrites].map(([key, write]) =>
        write.catch(() =>
          trackedDriver.setItem(key, store.getState()[CREDENTIAL_KEYS[key]])
        )
      )
    );
  };
  const store = createEmptyStore(trackedDriver, flush);
  return {
    store,
    hydrate: hydrateStoreFromDriver(store, trackedDriver),
  };
};

export const createDiscoveryAdapterFromStore = (
  store: SdkStore
): DiscoveryAdapter => ({
  getNostrQueryLastUpdate: () => store.getState().nostrQueryLastUpdate,
  setNostrQueryLastUpdate: (timestamps) => store.getState().setNostrQueryLastUpdate(timestamps),
  getCachedModels: () => store.getState().modelsFromAllProviders,
  setCachedModels: (models) =>
    store.getState().setModelsFromAllProviders(models),
  getCachedMints: () => store.getState().mintsFromAllProviders,
  setCachedMints: (mints) => store.getState().setMintsFromAllProviders(mints),
  getCachedProviderInfo: () => store.getState().infoFromAllProviders,
  setCachedProviderInfo: (info) =>
    store.getState().setInfoFromAllProviders(info),
  getProviderLastUpdate: (baseUrl) => {
    const normalized = normalizeBaseUrl(baseUrl);
    const timestamps = store.getState().lastModelsUpdate;
    return timestamps[normalized] || null;
  },
  setProviderLastUpdate: (baseUrl, timestamp) => {
    const normalized = normalizeBaseUrl(baseUrl);
    const timestamps = { ...store.getState().lastModelsUpdate };
    timestamps[normalized] = timestamp;
    store.getState().setLastModelsUpdate(timestamps);
  },
  getLastUsedModel: () => store.getState().lastUsedModel,
  setLastUsedModel: (modelId) => store.getState().setLastUsedModel(modelId),
  getDisabledProviders: () => {
    const {
      disabledProviders,
      manuallyDisabledProviders,
      manuallyEnabledProviders,
    } = store.getState();
    const enabled = new Set(manuallyEnabledProviders);
    return [...new Set([...disabledProviders, ...manuallyDisabledProviders])].filter(
      (url) => !enabled.has(url)
    );
  },
  setDisabledProviders: (urls) => store.getState().setDisabledProviders(urls),
  getManuallyDisabledProviders: () => store.getState().manuallyDisabledProviders,
  setManuallyDisabledProviders: (urls) => store.getState().setManuallyDisabledProviders(urls),
  getManuallyEnabledProviders: () => store.getState().manuallyEnabledProviders,
  setManuallyEnabledProviders: (urls) => store.getState().setManuallyEnabledProviders(urls),
  getUserEnabledReviewLabels: () => store.getState().userEnabledReviewLabels,
  setUserEnabledReviewLabels: (labels) => store.getState().setUserEnabledReviewLabels(labels),
  getBaseUrlsList: () => store.getState().baseUrlsList,
  setBaseUrlsList: (urls) => store.getState().setBaseUrlsList(urls),
  getBaseUrlsLastUpdate: () => store.getState().lastBaseUrlsUpdate,
  setBaseUrlsLastUpdate: (timestamp) =>
    store.getState().setBaseUrlsLastUpdate(timestamp),
  getModelIdMappingsEvent: () => store.getState().modelIdMappingsEvent,
  getModelPathWhitelistEvents: () => store.getState().modelPathWhitelistEvents,
  setModelPathWhitelistEvents: (events) => store.getState().setModelPathWhitelistEvents(events),
  getModelPathWhitelistEvent: () => store.getState().modelPathWhitelistEvent,
  setModelIdMappingsEvent: (event) => store.getState().setModelIdMappingsEvent(event),
  setModelPathWhitelistEvent: (event) => store.getState().setModelPathWhitelistEvent(event),
  getModelIdMappings: () => store.getState().modelIdMappings,
  getModelPathWhitelist: () => store.getState().modelPathWhitelist,
  setModelIdMappings: (mappings) => store.getState().setModelIdMappings(mappings),
  setModelPathWhitelist: (mappings) => store.getState().setModelPathWhitelist(mappings),
  getModelIdMappingsLastUpdate: () => store.getState().lastModelIdMappingsUpdate,
  getModelPathWhitelistLastUpdate: () => store.getState().lastModelPathWhitelistUpdate,
  setModelIdMappingsLastUpdate: (timestamp) =>
    store.getState().setModelIdMappingsLastUpdate(timestamp),
  setModelPathWhitelistLastUpdate: (timestamp) =>
    store.getState().setModelPathWhitelistLastUpdate(timestamp),
  getRoutstr21Models: () => store.getState().routstr21Models,
  getEnclavaTrackedAddresses: () => store.getState().enclavaTrackedAddresses,
  setEnclavaTrackedAddresses: (addresses) =>
    store.getState().setEnclavaTrackedAddresses(addresses),
  setRoutstr21Models: (models) => store.getState().setRoutstr21Models(models),
  getRoutstr21ModelsLastUpdate: () =>
    store.getState().lastRoutstr21ModelsUpdate,
  setRoutstr21ModelsLastUpdate: (timestamp) =>
    store.getState().setRoutstr21ModelsLastUpdate(timestamp),
  getImageModelCuration: () => store.getState().imageModelCuration,
  setImageModelCuration: (curation) =>
    store.getState().setImageModelCuration(curation),
  getImageModelCurationLastUpdate: () =>
    store.getState().lastImageModelCurationUpdate,
  setImageModelCurationLastUpdate: (timestamp) =>
    store.getState().setImageModelCurationLastUpdate(timestamp),
});

export const createStorageAdapterFromStore = (
  store: SdkStore
): StorageAdapter => bindStorageIdentity({
  flush: () => store.getState().flush(),
  getApiKeyDistribution: () => {
    const apiKeys = store.getState().apiKeys;
    const distributionMap: Record<
      string,
      { amount: number; reserved: number }
    > = {};

    for (const entry of apiKeys) {
      const snapshot = distributionMap[entry.baseUrl] ?? {
        amount: 0,
        reserved: 0,
      };
      snapshot.amount += entry.balance || 0;
      snapshot.reserved += entry.reserved || 0;
      distributionMap[entry.baseUrl] = snapshot;
    }

    return Object.entries(distributionMap)
      .map(([baseUrl, snapshot]) => ({ baseUrl, ...snapshot }))
      .sort((a, b) => b.amount - a.amount);
  },
  saveProviderInfo: (baseUrl, info) => {
    const normalized = normalizeBaseUrl(baseUrl);
    const next = { ...store.getState().infoFromAllProviders };
    next[normalized] = info;
    store.getState().setInfoFromAllProviders(next);
  },
  getProviderInfo: (baseUrl) => {
    const normalized = normalizeBaseUrl(baseUrl);
    return store.getState().infoFromAllProviders[normalized] || null;
  },

  // ========== API Keys (for apikeys mode) ==========

  getApiKey: (baseUrl) => {
    const normalized = normalizeBaseUrl(baseUrl);
    const entry = store
      .getState()
      .apiKeys.find((key) => key.baseUrl === normalized);
    if (!entry) return null;
    return entry;
  },

  setApiKey: (baseUrl, key) => {
    const normalized = normalizeBaseUrl(baseUrl);
    const keys = store.getState().apiKeys;
    const existingIndex = keys.findIndex(
      (entry) => entry.baseUrl === normalized
    );
    if (existingIndex !== -1) {
      throw new Error(`ApiKey already exists for baseUrl: ${normalized}`);
    }
    const next = [...keys];
    next.push({
      baseUrl: normalized,
      key,
      balance: 0,
      reserved: 0,
      lastUsed: Date.now(),
    });
    store.getState().setApiKeys(next);
  },

  updateApiKeyBalance: (baseUrl, balance, reserved) => {
    const normalized = normalizeBaseUrl(baseUrl);
    const keys = store.getState().apiKeys;
    const next = keys.map((entry) =>
      entry.baseUrl === normalized
        ? {
            ...entry,
            balance,
            // Old/custom callers that only know total balance must not erase
            // a newer reserved snapshot.
            reserved: reserved ?? entry.reserved ?? 0,
          }
        : entry
    );
    store.getState().setApiKeys(next);
  },

  touchApiKeyLastUsed: (baseUrl) => {
    const normalized = normalizeBaseUrl(baseUrl);
    const keys = store.getState().apiKeys;
    const next = keys.map((entry) =>
      entry.baseUrl === normalized
        ? { ...entry, lastUsed: Date.now() }
        : entry
    );
    store.getState().setApiKeys(next);
  },

  removeApiKey: (baseUrl) => {
    const normalized = normalizeBaseUrl(baseUrl);
    const next = store
      .getState()
      .apiKeys.filter((entry) => entry.baseUrl !== normalized);
    store.getState().setApiKeys(next);
  },

  markApiKeyRefundPending: (baseUrl, key) => {
    const normalized = normalizeBaseUrl(baseUrl);
    const keys = store.getState().apiKeys;
    const index = keys.findIndex((entry) => entry.baseUrl === normalized && entry.key === key);
    if (index < 0 || keys[index].refundPendingAt !== undefined) return;
    const next = [...keys];
    next[index] = { ...keys[index], refundPendingAt: Date.now() };
    store.getState().setApiKeys(next);
  },

  clearApiKeyRefundPending: (baseUrl, key) => {
    const normalized = normalizeBaseUrl(baseUrl);
    const keys = store.getState().apiKeys;
    let changed = false;
    const next = keys.map((entry) => {
      if (
        entry.baseUrl !== normalized ||
        entry.key !== key ||
        entry.refundPendingAt === undefined
      ) {
        return entry;
      }
      changed = true;
      const { refundPendingAt: _resolved, ...rest } = entry;
      return rest;
    });
    if (changed) store.getState().setApiKeys(next);
  },

  replaceApiKey: (baseUrl, key) => {
    const normalized = normalizeBaseUrl(baseUrl);
    const keys = store.getState().apiKeys;
    // The node resolves the bootstrap Cashu token and its canonical `sk-` form
    // to the same key row, so an unresolved refund follows the credential
    // swap. Dropping the marker here would let the next top-up strand a payout
    // the node already issued for this key.
    const previous = keys.find((entry) => entry.baseUrl === normalized);
    const next = keys.filter((entry) => entry.baseUrl !== normalized);
    next.push({
      baseUrl: normalized,
      key,
      balance: 0,
      reserved: 0,
      lastUsed: Date.now(),
      ...(previous?.refundPendingAt !== undefined
        ? { refundPendingAt: previous.refundPendingAt }
        : {}),
    });
    store.getState().setApiKeys(next);
  },

  getAllApiKeys: () => {
    return store.getState().apiKeys.map((entry) => ({
      baseUrl: entry.baseUrl,
      key: entry.key,
      balance: entry.balance,
      reserved: entry.reserved ?? 0,
      lastUsed: entry.lastUsed,
      ...(entry.refundPendingAt !== undefined
        ? { refundPendingAt: entry.refundPendingAt }
        : {}),
    }));
  },

  // ========== Child Keys ==========

  getChildKey: (parentBaseUrl) => {
    const normalized = normalizeBaseUrl(parentBaseUrl);
    const entry = store
      .getState()
      .childKeys.find((key) => key.parentBaseUrl === normalized);
    if (!entry) return null;
    return {
      parentBaseUrl: entry.parentBaseUrl,
      childKey: entry.childKey,
      balance: entry.balance,
      balanceLimit: entry.balanceLimit,
      validityDate: entry.validityDate,
      createdAt: entry.createdAt,
    };
  },

  setChildKey: (
    parentBaseUrl,
    childKey,
    balance,
    validityDate,
    balanceLimit
  ) => {
    const normalized = normalizeBaseUrl(parentBaseUrl);
    const keys = store.getState().childKeys;
    const existingIndex = keys.findIndex(
      (entry) => entry.parentBaseUrl === normalized
    );
    if (existingIndex !== -1) {
      // Update existing child key
      const next = keys.map((entry) =>
        entry.parentBaseUrl === normalized
          ? {
              ...entry,
              childKey,
              balance: balance ?? 0,
              validityDate,
              balanceLimit,
              createdAt: Date.now(),
            }
          : entry
      );
      store.getState().setChildKeys(next);
    } else {
      // Add new child key
      const next = [...keys];
      next.push({
        parentBaseUrl: normalized,
        childKey,
        balance: balance ?? 0,
        validityDate,
        balanceLimit,
        createdAt: Date.now(),
      });
      store.getState().setChildKeys(next);
    }
  },

  updateChildKeyBalance: (parentBaseUrl, balance) => {
    const normalized = normalizeBaseUrl(parentBaseUrl);
    const keys = store.getState().childKeys;
    const next = keys.map((entry) =>
      entry.parentBaseUrl === normalized ? { ...entry, balance } : entry
    );
    store.getState().setChildKeys(next);
  },

  removeChildKey: (parentBaseUrl) => {
    const normalized = normalizeBaseUrl(parentBaseUrl);
    const next = store
      .getState()
      .childKeys.filter((entry) => entry.parentBaseUrl !== normalized);
    store.getState().setChildKeys(next);
  },

  getAllChildKeys: () => {
    return store.getState().childKeys.map((entry) => ({
      parentBaseUrl: entry.parentBaseUrl,
      childKey: entry.childKey,
      balance: entry.balance,
      balanceLimit: entry.balanceLimit,
      validityDate: entry.validityDate,
      createdAt: entry.createdAt,
    }));
  },

  getCachedReceiveTokens: () => {
    return store.getState().cachedReceiveTokens;
  },

  setCachedReceiveTokens: (tokens) => {
    store.getState().setCachedReceiveTokens(tokens);
  },

  // ========== XCashu Tokens (multiple tokens per baseUrl) ==========

  getXcashuTokens: () => {
    return store.getState().xcashuTokens;
  },

  getXcashuTokensForBaseUrl: (baseUrl) => {
    const normalized = normalizeBaseUrl(baseUrl);
    return store.getState().xcashuTokens[normalized] || [];
  },

  addXcashuToken: (baseUrl, token) => {
    const normalized = normalizeBaseUrl(baseUrl);
    const tokens = store.getState().xcashuTokens;
    const existing = tokens[normalized] || [];
    if (existing.some((entry) => entry.token === token)) return;
    const next = { ...tokens };
    next[normalized] = [
      ...existing,
      { baseUrl: normalized, token, createdAt: Date.now(), tryCount: 0 },
    ];
    store.getState().setXcashuTokens(next);
  },

  setXcashuTopUpState: (baseUrl, token, state) => {
    const normalized = normalizeBaseUrl(baseUrl);
    const tokens = store.getState().xcashuTokens;
    const existing = tokens[normalized];
    if (!existing?.some(entry => entry.token === token)) return;
    store.getState().setXcashuTokens({
      ...tokens,
      [normalized]: existing.map(entry => entry.token === token
        ? { ...entry, topUpState: state, topUpPending: state === "pending" ? true : undefined }
        : entry),
    });
  },

  setXcashuTopUpPending: (baseUrl, token, pending) => {
    const normalized = normalizeBaseUrl(baseUrl);
    const tokens = store.getState().xcashuTokens;
    const existing = tokens[normalized];
    if (!existing?.some(entry => entry.token === token)) return;
    store.getState().setXcashuTokens({
      ...tokens,
      [normalized]: existing.map(entry => entry.token === token
        ? { ...entry, topUpState: undefined, topUpPending: pending ? true : undefined }
        : entry),
    });
  },

  removeXcashuToken: (baseUrl, token) => {
    const normalized = normalizeBaseUrl(baseUrl);
    const tokens = store.getState().xcashuTokens;
    const existing = tokens[normalized] || [];
    const next = { ...tokens };
    next[normalized] = existing.filter((entry) => entry.token !== token);
    if (next[normalized].length === 0) {
      delete next[normalized];
    }
    store.getState().setXcashuTokens(next);
  },

  clearXcashuTokensForBaseUrl: (baseUrl) => {
    const normalized = normalizeBaseUrl(baseUrl);
    const tokens = store.getState().xcashuTokens;
    const next = { ...tokens };
    delete next[normalized];
    store.getState().setXcashuTokens(next);
  },

  updateXcashuTokenTryCount: (token, tryCount) => {
    store.getState().updateXcashuTokenTryCount(token, tryCount);
  },

  // ========== Lightning Funding Invoices (multiple per baseUrl) ==========

  getLightningInvoices: () => {
    return store.getState().lightningInvoices;
  },

  getLightningInvoicesForBaseUrl: (baseUrl) => {
    const normalized = normalizeBaseUrl(baseUrl);
    return store.getState().lightningInvoices[normalized] || [];
  },

  addLightningInvoice: (baseUrl, entry) => {
    const normalized = normalizeBaseUrl(baseUrl);
    const invoices = store.getState().lightningInvoices;
    const existing = invoices[normalized] || [];
    const normalizedEntry = { ...entry, baseUrl: normalizeBaseUrl(entry.baseUrl) };
    const index = existing.findIndex((candidate) => candidate.invoiceId === entry.invoiceId);
    const next = { ...invoices };
    next[normalized] = index >= 0
      ? existing.map((candidate, i) => (i === index ? normalizedEntry : candidate))
      : [...existing, normalizedEntry];
    store.getState().setLightningInvoices(next);
  },

  updateLightningInvoice: (baseUrl, invoiceId, patch) => {
    const normalized = normalizeBaseUrl(baseUrl);
    const invoices = store.getState().lightningInvoices;
    const existing = invoices[normalized];
    if (!existing?.some((entry) => entry.invoiceId === invoiceId)) return;
    const next = { ...invoices };
    next[normalized] = existing.map((entry) => {
      if (entry.invoiceId !== invoiceId) return entry;
      const updated: LightningInvoiceEntry = { ...entry, ...patch };
      for (const key of Object.keys(patch) as Array<keyof LightningInvoiceEntry>) {
        if (patch[key] === undefined) delete updated[key];
      }
      updated.baseUrl = normalizeBaseUrl(updated.baseUrl);
      return updated;
    });
    store.getState().setLightningInvoices(next);
  },

  removeLightningInvoice: (baseUrl, invoiceId) => {
    const normalized = normalizeBaseUrl(baseUrl);
    const invoices = store.getState().lightningInvoices;
    const existing = invoices[normalized];
    if (!existing) return;
    const remaining = existing.filter((entry) => entry.invoiceId !== invoiceId);
    const next = { ...invoices };
    if (remaining.length === 0) {
      delete next[normalized];
    } else {
      next[normalized] = remaining;
    }
    store.getState().setLightningInvoices(next);
  },
}, store);
