import { CREDENTIAL_KEYS, isCredentialStorageKey } from "./credentialKeys";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { DiscoveryAdapter, ModelPathWhitelistEvents } from "../discovery/interfaces";
import type { CachedReceiveTokenWrite, StorageAdapter, XCashuTokenEntry } from "../wallet/interfaces";
import { bindStorageIdentity } from "../wallet/storageIdentity";
import type { ProviderInfo, Model } from "../core";
import type { ModelIdMappings } from "../core/modelMappings";
import type { ModelPathWhitelist } from "../core/modelPathWhitelist";
import {
  getProviderNodeRegistry,
  type ProviderNodeRegistry,
} from "../discovery/nodeRegistry";
import { normalizeBaseUrl } from "../core/nodeIdentity";
import { isOnionUrl } from "../utils/torUtils";
import { refundKeyIdentity } from "../wallet/apiKeyIdentity";
import { SDK_STORAGE_KEYS } from "./keys";
import type { StorageDriver, SdkStorageState } from "./types";

/**
 * Identity key for a provider URL. `node:<npub>` when the registry knows the
 * node, `url:<base url>` otherwise. Every piece of node-scoped state compares
 * through this key, so a node that changes domains keeps its state.
 */
const identityKeyFor = (
  registry: ProviderNodeRegistry,
  baseUrl: string
): string => registry.resolve(baseUrl).key;

/**
 * Current endpoint for a URL's node (the URL itself when unknown), keeping the
 * requested transport: an onion caller is never handed a clearnet endpoint.
 */
const currentUrlFor = (
  registry: ProviderNodeRegistry,
  baseUrl: string
): string =>
  registry.resolve(baseUrl, isOnionUrl(baseUrl)).currentUrl ??
  normalizeBaseUrl(baseUrl);

/** A stored credential is a bootstrap Cashu token, not a canonical `sk-` key. */
const isBootstrapCredential = (entry: { key: string }): boolean =>
  entry.key.startsWith("cashu");

/**
 * The credential a request/funding operation should use for a node. Latest
 * `lastUsed` wins; a canonical `sk-` key outranks a bootstrap token; ties keep
 * the first stored row. Deterministic so repeated reads agree.
 */
const pickActiveApiKey = (
  entries: SdkStorageState["apiKeys"]
): SdkStorageState["apiKeys"][number] | null => {
  if (entries.length === 0) return null;
  return entries.reduce((best, entry) => {
    // A quarantined row must never become the funding target while a healthy
    // sibling exists: funding it is refused, and a refund sweep that touched
    // its lastUsed would otherwise make it "most recent".
    const bestPending = best.refundPendingAt !== undefined;
    const entryPending = entry.refundPendingAt !== undefined;
    if (entryPending !== bestPending) return entryPending ? best : entry;
    const bestUsed = best.lastUsed ?? 0;
    const entryUsed = entry.lastUsed ?? 0;
    if (entryUsed !== bestUsed) return entryUsed > bestUsed ? entry : best;
    return !isBootstrapCredential(entry) && isBootstrapCredential(best)
      ? entry
      : best;
  });
};

/**
 * Adopt node identities into stored API keys.
 *
 * A key is issued by the node's wallet, so it stays valid across a domain
 * change: every row for one npub is re-pointed at the node's current endpoint.
 *
 * Entries are merged only when they are the *same node-side key row* — equal
 * `refundKeyIdentity`, which treats a bootstrap `cashu…` token and the `sk-…`
 * form the node promotes it to as one row. Two different `sk-…` credentials
 * are separate rows with separate balances (a user can accumulate one per
 * domain change), and collapsing them would forget a funded credential. They
 * stay as distinct entries; `pickActiveApiKey` chooses which one requests use,
 * and the refund sweep settles the others through the node's current endpoint.
 */
const adoptApiKeyIdentities = (
  keys: SdkStorageState["apiKeys"],
  registry: ProviderNodeRegistry
): SdkStorageState["apiKeys"] => {
  const byRow = new Map<string, SdkStorageState["apiKeys"][number]>();

  for (const entry of keys) {
    const resolved = registry.resolve(entry.baseUrl, isOnionUrl(entry.baseUrl));
    const npub = entry.npub ?? resolved.npub ?? undefined;
    const baseUrl = npub
      ? resolved.currentUrl ?? normalizeBaseUrl(entry.baseUrl)
      : normalizeBaseUrl(entry.baseUrl);
    const candidate = {
      ...entry,
      baseUrl,
      ...(npub ? { npub } : {}),
    };
    // Identity + node-side row. Distinct rows under one node must survive.
    const identity = npub ? `node:${npub}` : `url:${baseUrl}`;
    const rowKey = `${identity}\u0000${refundKeyIdentity(entry.key)}`;
    const existing = byRow.get(rowKey);
    if (!existing) {
      byRow.set(rowKey, candidate);
      continue;
    }

    const existingUsed = existing.lastUsed ?? 0;
    const candidateUsed = candidate.lastUsed ?? 0;
    const preferred =
      candidateUsed !== existingUsed
        ? candidateUsed > existingUsed
          ? candidate
          : existing
        : !isBootstrapCredential(candidate) && isBootstrapCredential(existing)
          ? candidate
          : existing;
    const other = preferred === candidate ? existing : candidate;
    byRow.set(rowKey, {
      ...preferred,
      refundPendingAt:
        preferred.refundPendingAt ?? other.refundPendingAt,
    });
  }

  return [...byRow.values()];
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
  /**
   * Shared npub -> endpoints registry. Not persisted as part of the state
   * blob: the registry owns its own storage key and is shared with the
   * discovery adapter over the same driver.
   */
  providerNodeRegistry: ProviderNodeRegistry;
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
  setModelIdMappingsEvent: (value: import("applesauce-core/helpers").NostrEvent) => void;
  setModelPathWhitelistEvents: (value: ModelPathWhitelistEvents) => void;
  setModelPathWhitelistEvent: (value: import("applesauce-core/helpers").NostrEvent | null) => void;
  setModelIdMappings: (value: ModelIdMappings | null) => void;
  setModelPathWhitelist: (value: ModelPathWhitelist | null) => void;
  setModelIdMappingsLastUpdate: (value: number | null) => void;
  setModelPathWhitelistLastUpdate: (value: number | null) => void;
  setRoutstr21Models: (value: string[]) => void;
  setRoutstr21ModelsLastUpdate: (value: number | null) => void;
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
  setProvidersOnCooldown: (
    value: Array<{
      baseUrl: string;
      modelId?: string;
      modelPath?: string;
      timestamp: number;
      cooldownUntil?: number;
    }>
  ) => void;
  addProviderOnCooldown: (
    baseUrl: string,
    timestamp: number,
    modelId?: string,
    modelPath?: string,
    cooldownUntil?: number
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
  flush: () => Promise<void>,
  providerNodeRegistry: ProviderNodeRegistry
): SdkStore =>
  createStore<SdkStorageStore>((set, get) => ({
    flush,
    providerNodeRegistry,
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
    modelIdMappingsEvent: null,
    modelPathWhitelistEvent: null,
    modelPathWhitelistEvents: null,
    modelIdMappings: null,
    modelPathWhitelist: null,
    lastModelIdMappingsUpdate: null,
    lastModelPathWhitelistUpdate: null,
    routstr21Models: [],
    lastRoutstr21ModelsUpdate: null,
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
      }));
      void driver.setItem(SDK_STORAGE_KEYS.PROVIDERS_ON_COOLDOWN, normalized);
      set({ providersOnCooldown: normalized });
    },
    addProviderOnCooldown: (baseUrl, timestamp, modelId, modelPath, cooldownUntil) => {
      const normalized = normalizeBaseUrl(baseUrl);
      const current = get().providersOnCooldown;
      const updated = current.filter((entry) => !(entry.baseUrl === normalized && entry.modelPath === modelPath && (modelPath !== undefined || entry.modelId === modelId)));
      updated.push({ baseUrl: normalized, modelId, modelPath, timestamp, cooldownUntil });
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
    rawModelIdMappingsEvent,
    rawModelPathWhitelistEvent,
    rawModelPathWhitelistEvents,
    rawModelIdMappings,
    rawModelPathWhitelist,
    rawLastModelIdMappingsUpdate,
    rawLastModelPathWhitelistUpdate,
    rawRoutstr21Models,
    rawLastRoutstr21ModelsUpdate,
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
    driver.getItem<Array<{
      baseUrl: string;
      modelId?: string;
      modelPath?: string;
      timestamp: number;
      cooldownUntil?: number;
    }>>(SDK_STORAGE_KEYS.PROVIDERS_ON_COOLDOWN, []),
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

  const routstr21Models = rawRoutstr21Models;
  const lastRoutstr21ModelsUpdate = rawLastRoutstr21ModelsUpdate;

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
    modelIdMappingsEvent: rawModelIdMappingsEvent,
    modelPathWhitelistEvent: rawModelPathWhitelistEvent,
    modelPathWhitelistEvents: rawModelPathWhitelistEvents,
    modelIdMappings: rawModelIdMappings,
    modelPathWhitelist: rawModelPathWhitelist,
    lastModelIdMappingsUpdate: rawLastModelIdMappingsUpdate,
    lastModelPathWhitelistUpdate: rawLastModelPathWhitelistUpdate,
    routstr21Models,
    lastRoutstr21ModelsUpdate,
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

/**
 * Whether identity adoption changed the stored key list. API-key lists are
 * small; comparing the serialised form avoids a field-by-field drift when a
 * new optional field is added to the record.
 */
const apiKeysChanged = (
  before: SdkStorageState["apiKeys"],
  after: SdkStorageState["apiKeys"]
): boolean => JSON.stringify(before) !== JSON.stringify(after);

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
  const store = createEmptyStore(
    trackedDriver,
    flush,
    getProviderNodeRegistry(driver)
  );
  // The registry can learn a node's npub after hydration (bootstrap, a lazy
  // `/v1/info` probe). Adopt stored API keys as soon as it does, so a domain
  // change made while the process was running is picked up too.
  const registry = store.getState().providerNodeRegistry;
  registry.onChange(() => {
    const keys = store.getState().apiKeys;
    const adopted = adoptApiKeyIdentities(keys, registry);
    if (apiKeysChanged(keys, adopted)) store.getState().setApiKeys(adopted);
  });
  return {
    store,
    hydrate: hydrateStoreFromDriver(store, trackedDriver).then(async () => {
      await registry.ready;
      const keys = store.getState().apiKeys;
      const adopted = adoptApiKeyIdentities(keys, registry);
      if (apiKeysChanged(keys, adopted)) store.getState().setApiKeys(adopted);
    }),
  };
};

export const createDiscoveryAdapterFromStore = (
  store: SdkStore
): DiscoveryAdapter => {
  const registry = store.getState().providerNodeRegistry;

  /** Disabled URLs, resolved to each node's current endpoint. */
  const effectiveDisabledUrls = (): string[] => {
    const state = store.getState();
    const enabledKeys = new Set(
      state.manuallyEnabledProviders.map((url) => identityKeyFor(registry, url))
    );
    const disabled = [
      ...new Set([...state.disabledProviders, ...state.manuallyDisabledProviders]),
    ];
    return disabled
      .map((url) => currentUrlFor(registry, url))
      .filter((url) => !enabledKeys.has(identityKeyFor(registry, url)));
  };

  const isDisabled = (baseUrl: string): boolean => {
    const key = identityKeyFor(registry, baseUrl);
    return effectiveDisabledUrls().some(
      (url) => identityKeyFor(registry, url) === key
    );
  };

  const isManuallyEnabled = (baseUrl: string): boolean => {
    const key = identityKeyFor(registry, baseUrl);
    return store
      .getState()
      .manuallyEnabledProviders.some(
        (url) => identityKeyFor(registry, url) === key
      );
  };

  return {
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
  getDisabledProviders: () => effectiveDisabledUrls(),
  setDisabledProviders: (urls) =>
    store
      .getState()
      .setDisabledProviders(urls.map((url) => currentUrlFor(registry, url))),
  getManuallyDisabledProviders: () =>
    store
      .getState()
      .manuallyDisabledProviders.map((url) => currentUrlFor(registry, url)),
  setManuallyDisabledProviders: (urls) =>
    store
      .getState()
      .setManuallyDisabledProviders(
        urls.map((url) => currentUrlFor(registry, url))
      ),
  getManuallyEnabledProviders: () =>
    store
      .getState()
      .manuallyEnabledProviders.map((url) => currentUrlFor(registry, url)),
  setManuallyEnabledProviders: (urls) =>
    store
      .getState()
      .setManuallyEnabledProviders(
        urls.map((url) => currentUrlFor(registry, url))
      ),
  isProviderDisabled: (baseUrl) => isDisabled(baseUrl),
  isProviderManuallyEnabled: (baseUrl) => isManuallyEnabled(baseUrl),
  resolveProviderIdentity: (baseUrl, options) =>
    registry.resolve(baseUrl, options?.torMode),
  getProviderNodes: () => registry.getProviderNodes(),
  setProviderNodes: (records) => registry.setProviderNodes(records),
  updateProviderNodes: (updates) => registry.updateProviderNodes(updates),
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
  setRoutstr21Models: (models) => store.getState().setRoutstr21Models(models),
  getRoutstr21ModelsLastUpdate: () =>
    store.getState().lastRoutstr21ModelsUpdate,
  setRoutstr21ModelsLastUpdate: (timestamp) =>
    store.getState().setRoutstr21ModelsLastUpdate(timestamp),
  };
};

export const createStorageAdapterFromStore = (
  store: SdkStore
): StorageAdapter => {
  const registry = store.getState().providerNodeRegistry;

  /** Identity key of a stored API key entry (npub when known). */
  const entryIdentityKey = (
    entry: { npub?: string; baseUrl: string }
  ): string =>
    entry.npub ? `node:${entry.npub}` : identityKeyFor(registry, entry.baseUrl);

  /** Every credential row stored for the node behind `baseUrl`. */
  const apiKeyRows = (baseUrl: string) => {
    const identity = identityKeyFor(registry, baseUrl);
    return store
      .getState()
      .apiKeys.filter((entry) => entryIdentityKey(entry) === identity);
  };

  /** The credential requests and funding use for `baseUrl`'s node. */
  const findApiKey = (baseUrl: string) => pickActiveApiKey(apiKeyRows(baseUrl));

  /** True when `entry` is the node-side row identified by `key`. */
  const isSameKeyRow = (
    entry: { key: string },
    key: string
  ): boolean => refundKeyIdentity(entry.key) === refundKeyIdentity(key);

  const apiKeyTransport = (baseUrl: string) => {
    const resolved = registry.resolve(baseUrl, isOnionUrl(baseUrl));
    return {
      baseUrl: resolved.currentUrl ?? normalizeBaseUrl(baseUrl),
      ...(resolved.npub ? { npub: resolved.npub } : {}),
    };
  };

  /** Current endpoint for a stored entry, preserving its transport. */
  const entryTransport = (entry: { npub?: string; baseUrl: string }): string => {
    if (!entry.npub) return entry.baseUrl;
    return (
      registry.resolve(entry.baseUrl, isOnionUrl(entry.baseUrl)).currentUrl ??
      entry.baseUrl
    );
  };

  const childKeyIdentityKey = (
    entry: { npub?: string; parentBaseUrl: string }
  ): string =>
    entry.npub
      ? `node:${entry.npub}`
      : identityKeyFor(registry, entry.parentBaseUrl);

  const findChildKey = (parentBaseUrl: string) => {
    const key = identityKeyFor(registry, parentBaseUrl);
    return (
      store
        .getState()
        .childKeys.find((entry) => childKeyIdentityKey(entry) === key) ?? null
    );
  };

  /** Every xcashu ledger bucket that belongs to the same node as `baseUrl`. */
  const xcashuKeysFor = (baseUrl: string): string[] => {
    const key = identityKeyFor(registry, baseUrl);
    return Object.keys(store.getState().xcashuTokens).filter(
      (bucket) => identityKeyFor(registry, bucket) === key
    );
  };

  return bindStorageIdentity({
  flush: () => store.getState().flush(),
  getApiKeyDistribution: () => {
    // Adopt first: a node's rows must be grouped under its current endpoint,
    // not split across the old and new domains it used over time.
    const apiKeys = adoptApiKeyIdentities(
      store.getState().apiKeys,
      registry
    );
    const distributionMap: Record<
      string,
      { amount: number; reserved: number }
    > = {};

    for (const entry of apiKeys) {
      const baseUrl = entryTransport(entry);
      const snapshot = distributionMap[baseUrl] ?? {
        amount: 0,
        reserved: 0,
      };
      snapshot.amount += entry.balance || 0;
      snapshot.reserved += entry.reserved || 0;
      distributionMap[baseUrl] = snapshot;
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
    const entry = findApiKey(baseUrl);
    if (!entry) return null;
    // Report the node's current endpoint so a caller that resolved the key by
    // npub never sends the request to a retired domain.
    return { ...entry, ...apiKeyTransport(baseUrl) };
  },

  setApiKey: (baseUrl, key) => {
    if (findApiKey(baseUrl)) {
      throw new Error(
        `ApiKey already exists for provider: ${normalizeBaseUrl(baseUrl)}`
      );
    }
    const next = [...store.getState().apiKeys];
    next.push({
      ...apiKeyTransport(baseUrl),
      key,
      balance: 0,
      reserved: 0,
      lastUsed: Date.now(),
    });
    store.getState().setApiKeys(next);
  },

  updateApiKeyBalance: (baseUrl, balance, reserved, key) => {
    const rows = apiKeyRows(baseUrl);
    const targetKey = key ?? findApiKey(baseUrl)?.key;
    if (targetKey === undefined) return;
    const next = store.getState().apiKeys.map((entry) =>
      rows.includes(entry) && isSameKeyRow(entry, targetKey)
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

  touchApiKeyLastUsed: (baseUrl, key) => {
    const rows = apiKeyRows(baseUrl);
    const targetKey = key ?? findApiKey(baseUrl)?.key;
    if (targetKey === undefined) return;
    const next = store.getState().apiKeys.map((entry) =>
      rows.includes(entry) && isSameKeyRow(entry, targetKey)
        ? { ...entry, lastUsed: Date.now() }
        : entry
    );
    store.getState().setApiKeys(next);
  },

  removeApiKey: (baseUrl, key) => {
    const rows = apiKeyRows(baseUrl);
    const targetKey = key ?? findApiKey(baseUrl)?.key;
    if (targetKey === undefined) return;
    const next = store
      .getState()
      .apiKeys.filter(
        (entry) => !(rows.includes(entry) && isSameKeyRow(entry, targetKey))
      );
    store.getState().setApiKeys(next);
  },

  markApiKeyRefundPending: (baseUrl, key) => {
    const rows = apiKeyRows(baseUrl);
    const keys = store.getState().apiKeys;
    const index = keys.findIndex(
      (entry) => rows.includes(entry) && isSameKeyRow(entry, key)
    );
    if (index < 0 || keys[index].refundPendingAt !== undefined) return;
    const next = [...keys];
    next[index] = { ...keys[index], refundPendingAt: Date.now() };
    store.getState().setApiKeys(next);
  },

  clearApiKeyRefundPending: (baseUrl, key) => {
    const rows = apiKeyRows(baseUrl);
    const keys = store.getState().apiKeys;
    let changed = false;
    const next = keys.map((entry) => {
      if (
        !rows.includes(entry) ||
        !isSameKeyRow(entry, key) ||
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
    // The node resolves the bootstrap Cashu token and its canonical `sk-` form
    // to the same key row, so an unresolved refund follows the credential
    // swap. Dropping the marker here would let the next top-up strand a payout
    // the node already issued for this key.
    const previous = findApiKey(baseUrl);
    const rows = apiKeyRows(baseUrl);
    const next = store.getState().apiKeys.filter(
      (entry) =>
        !rows.includes(entry) ||
        (previous !== null && !isSameKeyRow(entry, previous.key))
    );
    next.push({
      ...apiKeyTransport(baseUrl),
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
    return adoptApiKeyIdentities(store.getState().apiKeys, registry).map(
      (entry) => ({
        ...(entry.npub ? { npub: entry.npub } : {}),
        baseUrl: entryTransport(entry),
        key: entry.key,
        balance: entry.balance,
        reserved: entry.reserved ?? 0,
        lastUsed: entry.lastUsed,
        ...(entry.refundPendingAt !== undefined
          ? { refundPendingAt: entry.refundPendingAt }
          : {}),
      })
    );
  },

  // ========== Child Keys ==========

  getChildKey: (parentBaseUrl) => {
    const entry = findChildKey(parentBaseUrl);
    if (!entry) return null;
    return {
      ...(entry.npub ? { npub: entry.npub } : {}),
      parentBaseUrl: apiKeyTransport(parentBaseUrl).baseUrl,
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
    const identity = identityKeyFor(registry, parentBaseUrl);
    const keys = store.getState().childKeys;
    const existingIndex = keys.findIndex(
      (entry) => childKeyIdentityKey(entry) === identity
    );
    if (existingIndex !== -1) {
      // Update existing child key
      const next = keys.map((entry) =>
        childKeyIdentityKey(entry) === identity
          ? {
              ...entry,
              ...apiKeyTransport(parentBaseUrl),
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
        ...apiKeyTransport(parentBaseUrl),
        parentBaseUrl: normalizeBaseUrl(parentBaseUrl),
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
    const identity = identityKeyFor(registry, parentBaseUrl);
    const keys = store.getState().childKeys;
    const next = keys.map((entry) =>
      childKeyIdentityKey(entry) === identity ? { ...entry, balance } : entry
    );
    store.getState().setChildKeys(next);
  },

  removeChildKey: (parentBaseUrl) => {
    const identity = identityKeyFor(registry, parentBaseUrl);
    const next = store
      .getState()
      .childKeys.filter((entry) => childKeyIdentityKey(entry) !== identity);
    store.getState().setChildKeys(next);
  },

  getAllChildKeys: () => {
    return store.getState().childKeys.map((entry) => ({
      ...(entry.npub ? { npub: entry.npub } : {}),
      parentBaseUrl: entryTransport({
        npub: entry.npub,
        baseUrl: entry.parentBaseUrl,
      }),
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
    // A node's ledger survives a domain change: read every bucket that
    // resolves to the same identity, not just the current URL.
    const tokens = store.getState().xcashuTokens;
    return xcashuKeysFor(baseUrl).flatMap((bucket) => tokens[bucket] ?? []);
  },

  addXcashuToken: (baseUrl, token) => {
    const buckets = xcashuKeysFor(baseUrl);
    const tokens = store.getState().xcashuTokens;
    const existing = buckets.flatMap((bucket) => tokens[bucket] ?? []);
    if (existing.some((entry) => entry.token === token)) return;
    const transport = apiKeyTransport(baseUrl);
    const normalized = transport.baseUrl;
    const next = { ...tokens };
    next[normalized] = [
      ...(next[normalized] ?? []),
      {
        ...(transport.npub ? { npub: transport.npub } : {}),
        baseUrl: normalized,
        token,
        createdAt: Date.now(),
        tryCount: 0,
      },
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
    const buckets = xcashuKeysFor(baseUrl);
    const tokens = store.getState().xcashuTokens;
    const next = { ...tokens };
    for (const bucket of buckets) {
      const remaining = (next[bucket] ?? []).filter(
        (entry) => entry.token !== token
      );
      if (remaining.length === 0) {
        delete next[bucket];
      } else {
        next[bucket] = remaining;
      }
    }
    store.getState().setXcashuTokens(next);
  },

  clearXcashuTokensForBaseUrl: (baseUrl) => {
    const buckets = xcashuKeysFor(baseUrl);
    const tokens = store.getState().xcashuTokens;
    const next = { ...tokens };
    for (const bucket of buckets) delete next[bucket];
    store.getState().setXcashuTokens(next);
  },

  updateXcashuTokenTryCount: (token, tryCount) => {
    store.getState().updateXcashuTokenTryCount(token, tryCount);
  },
  }, store);
};
