import { eligibleForMode } from "./EnclavaTrust";
import { EnclavaNotEligibleError } from "./EnclavaErrors";
/**
 * Shared context resolution for routeRequests and fetchAIResponse.
 *
 * Extracted from routeRequests.ts so both routing helpers can bootstrap
 * ModelManager, fetch models, rank providers by price, resolve a mint URL,
 * and build a RoutstrClient without duplicating the pipeline.
 */

import { modelPathPolicyFor } from "../core/modelPathWhitelist";
import { ConfidentialError } from "./confidential/errors";
import type { Model, SdkLogger } from "../core/types";
import type { DiscoveryAdapter } from "../discovery/interfaces";
import type {
  WalletAdapter,
  StorageAdapter,
} from "../wallet/interfaces";
import { ModelManager } from "../discovery/ModelManager";
import { ProviderManager } from "./ProviderManager";
import { estimateCost, hasUsableTokenRates, WARM_COST_BASKET } from "./costEstimate";
import { canonicalizeModelId, findModelForId } from "../core/modelMappings";
import {
  RoutstrClient,
  type EnclavaOperation,
  type DebugLevel,
  type RequestResponseLogSink,
  type RoutstrClientMode,
} from "./RoutstrClient";
import type { UsageTrackingDriver } from "../storage/usageTracking";
import type { SdkStore } from "../storage/store";
import {
  getNodeModelPathsForModel,
  MODEL_PATH_HEADER,
  resolveModelPathSelectors,
  sameNodeUrl,
  type ModelPathLimits,
  type ModelPathSatsPricing,
} from "../utils/modelPaths";

function hasModelPathHeader(headers?: Record<string, string>): boolean {
  return (
    !!headers &&
    Object.keys(headers).some((name) => name.toLowerCase() === MODEL_PATH_HEADER)
  );
}

export interface ResolveContextInput {
  /** The model ID to route (e.g., "gpt-4o"). Required for auto-discovery. */
  modelId: string;
  /** Optional: force a specific provider base URL (skips ranking). */
  forcedProvider?: string;
  /** Optional: caller-supplied request headers (an x-routstr-model-path
   * header here suppresses the SDK's automatic model-path pinning). */
  inputHeaders?: Record<string, string>;
  /**
   * Opt into automatic model-path selection. Defaults to false; caller-supplied
   * `x-routstr-model-path` headers still work.
   *
   * The flag gates the feature; the active policy snapshot decides which models
   * it covers. A model with no policy entry routes as before.
   */
  autoModelPath?: boolean;
  /** Only providers advertising `confidential_upstream` for the model. */
  requireConfidential?: boolean;
  /** Wallet adapter for Cashu operations. */
  walletAdapter: WalletAdapter;
  /** Storage adapter for caching. */
  storageAdapter: StorageAdapter;
  /** Discovery adapter for model/mint discovery and provider data. */
  discoveryAdapter: DiscoveryAdapter;
  /** Optional: additional provider URLs to include. */
  includeProviderUrls?: string[];
  /** Optional: skip announced provider URLs on localhost or a private network.
   * Off by default; see ModelManagerConfig.filterLocalNetworkUrls. */
  filterLocalNetworkUrls?: boolean;
  /** Optional: Tor mode for onion routing. */
  torMode?: boolean;
  /** Optional: force refresh of cached data. */
  forceRefresh?: boolean;
  /** Optional: pre-initialized ModelManager (skips bootstrap if provided). */
  modelManager?: ModelManager;
  /** Optional: set RoutstrClient debug level. */
  debugLevel?: DebugLevel;
  /** @deprecated Only `"apikeys"` is accepted. */
  mode?: RoutstrClientMode;
  /** Optional: explicit usage tracking driver. */
  usageTrackingDriver?: UsageTrackingDriver;
  /** Optional: explicit SDK store (for using correct DB path). */
  sdkStore?: SdkStore;
  /** Optional: shared ProviderManager instance for consistent failure tracking. */
  providerManager?: ProviderManager;
  /** Nostr pubkey for routstr review/audit events (kind 38425). */
  routstrPubkey?: string;
  /** Nostr pubkey for routstr-21 models (38423) and model ID mappings (38426). Falls back to routstrPubkey. */
  routstrModelsPubkey?: string;
  /** Optional: injectable logger. */
  logger?: SdkLogger;
  /** Optional: raw request/response logging callbacks supplied by the runtime/app. */
  requestResponseLogSink?: RequestResponseLogSink;
  /** Optional: pre-built RoutstrClient. When provided, skips client creation. */
  client?: RoutstrClient;
}

export interface ResolvedContext {
  operation: EnclavaOperation;
  client: RoutstrClient;
  baseUrl: string;
  mintUrl: string;
  selectedModel: Model;
  /**
   * The canonical form of the model id the caller requested. Pass it as
   * `modelId` to RoutstrClient.routeRequest so cooldowns and failover use
   * one stable identity; `selectedModel.id` is only the chosen provider's
   * native spelling (forward that in the upstream request body).
   */
  requestedModelId: string;
  /**
   * Present when the SDK auto-pinned an x-routstr-model-path selector for
   * this request (see DEEPSEEK_AUTO_MODEL_ID): the selector to send and the
   * per-route sats pricing the node advertised for it. `autoPinned` marks
   * the selector as SDK-chosen, so failover may re-resolve a selector on
   * the next model-path node; caller-supplied selectors never fail over.
   */
  modelPath?: {
    selector: string;
    satsPricing?: ModelPathSatsPricing;
    limits?: ModelPathLimits;
    autoPinned: true;
  };
  /**
   * True when the caller forced a provider (see `forcedProvider`). A forced
   * provider is a pin: failover must never move the request to another node.
   */
  pinnedProvider?: boolean;
}

/**
 * Bootstrap ModelManager, fetch models, rank providers, resolve mint,
 * and build (or reuse) a RoutstrClient.
 *
 * This is the shared pipeline used by both routeRequests and fetchAIResponse.
 */
export async function resolveRequestContext(
  input: ResolveContextInput,
  operation?: EnclavaOperation,
): Promise<ResolvedContext> {
  // A caller may hand us an operation it already began (routeRequests takes
  // that snapshot before its first await). Otherwise the client is asked at the
  // top, and the scoped policy is attached below once the manager can answer.
  const startedOperation = operation ?? input.client?.beginEnclavaOperation?.();
  const enclavaMode = startedOperation?.mode ?? "off";
  const {
    modelId,
    forcedProvider,
    inputHeaders,
    autoModelPath = false,
    requireConfidential = false,
    walletAdapter,
    storageAdapter,
    discoveryAdapter,
    includeProviderUrls = [],
    filterLocalNetworkUrls = false,
    torMode = false,
    forceRefresh = false,
    modelManager: providedModelManager,
    debugLevel,
    mode = "apikeys",
    usageTrackingDriver,
    sdkStore,
    providerManager: providedProviderManager,
    routstrPubkey,
    routstrModelsPubkey,
    logger,
  } = input;

  // Subtractive only: it removes origins that publish no enclave claim, and
  // never re-admits one. Re-admission is the separate, narrowly scoped
  // `reAdmitted` below.
  const providerEligible = enclavaMode === "required"
    ? (baseUrl: string) => eligibleForMode(enclavaMode, input.client!.isEnclavaPinned(baseUrl))
    : undefined;
  const noProvider = () => providerEligible ? new EnclavaNotEligibleError(enclavaMode, "no-eligible-provider")
    : new Error(`No providers found for model: ${modelId}`);
  /**
   * Whether a review-disabled origin may still serve in `auto` or `required`.
   *
   * Both modes treat an origin that publishes an enclave claim as a candidate
   * whose signed listing and live appraisal decide: a missing positive review
   * label is not a refusal for an enclave. `off` routes over plain HTTPS and
   * keeps the review gate untouched, so there is no bypass to grant.
   *
   * Check coverage here because forced selection and initial ranking use
   * this predicate directly. The model manager checks review state and
   * refuses a manual disable, a negative review on any node advertising the
   * URL, and any discovery exclusion. Assigned once the manager exists.
   */
  let reviewReAdmitted: ((baseUrl: string) => boolean) | undefined;

  // ── ModelManager bootstrap ──────────────────────────────────────────
  let modelManager: ModelManager;

  if (providedModelManager) {
    modelManager = providedModelManager;
    const providers = modelManager.getBaseUrls();
    if (providers.length === 0) {
      if (providerEligible) throw noProvider();
      throw new Error("No providers available - run bootstrap first");
    }
  } else {
    modelManager = new ModelManager(discoveryAdapter, {
      includeProviderUrls: forcedProvider
        ? [forcedProvider, ...includeProviderUrls]
        : includeProviderUrls,
      filterLocalNetworkUrls,
      routstrPubkey,
      routstrModelsPubkey,
      logger,
    });

    const providers = await modelManager.bootstrapProviders(torMode);
    if (providers.length === 0) {
      if (providerEligible) throw noProvider();
      throw new Error("No providers available");
    }

    await modelManager.fetchModels(providers, forceRefresh);
  }

  // Discovery owns the review index, so it answers the one question `auto` and
  // `required` are allowed to override for an enclave origin. Nothing outside
  // them may ask it: in `off` a disabled provider stays disabled, and a mode
  // that never gates on review state must not acquire a review bypass by
  // accident.
  const scopedReAdmission = enclavaMode === "auto" || enclavaMode === "required"
    ? (baseUrl: string) =>
        input.client?.isEnclavaPinned(baseUrl) === true &&
        modelManager.enclavaReviewDisableIsOverridable(baseUrl)
    : undefined;
  reviewReAdmitted = scopedReAdmission;

  const reAdmission = () => (scopedReAdmission ? { reAdmitProvider: scopedReAdmission } : {});

  // ── ProviderManager ─────────────────────────────────────────────────
  const providerManager =
    providedProviderManager ??
    input.client?.getProviderManager?.() ??
    new ProviderManager(discoveryAdapter, sdkStore, logger);

  // ── Wallet-funded mints (for mint-aware provider selection) ─────────
  // Provider selection must not land on the cheapest node that accepts
  // none of the mints the wallet can actually spend from: the request would
  // hard-fail (or pay for a round trip) even though another node accepts a
  // funded mint. When the mint cache is cold every provider is acceptable,
  // so behavior is unchanged until discovery populates it.
  const normalizeMint = (mintUrl: string): string =>
    mintUrl.endsWith("/") ? mintUrl.slice(0, -1) : mintUrl;
  const walletBalances = await walletAdapter.getBalances();
  const fundedMints = Object.entries(walletBalances)
    .filter(([, balance]) => typeof balance === "number" && balance > 0)
    .map(([mintUrl]) => normalizeMint(mintUrl));
  const fundedMintSet = new Set(fundedMints);
  const providerAcceptsAnyFundedMint = (candidateBaseUrl: string): boolean => {
    const cached =
      discoveryAdapter.getCachedMints()[candidateBaseUrl] ||
      discoveryAdapter.getCachedMints()[
        candidateBaseUrl.endsWith("/")
          ? candidateBaseUrl
          : `${candidateBaseUrl}/`
      ] ||
      [];
    if (cached.length === 0) return true;
    return cached.some((mint) => fundedMintSet.has(normalizeMint(mint)));
  };
  const pickAcceptableProvider = <T extends { baseUrl: string }>(
    list: T[]
  ): T | undefined =>
    list.find((entry) => providerAcceptsAnyFundedMint(entry.baseUrl));

  // ── Select provider + model ─────────────────────────────────────────
  let baseUrl: string;
  let selectedModel: Model;
  const whitelist = discoveryAdapter.getModelPathWhitelist?.() ?? {};
  const mappings = discoveryAdapter.getModelIdMappings?.() ?? undefined;
  const policy = typeof modelId === "string" ? modelPathPolicyFor(modelId, whitelist, mappings) : undefined;
  let modelPath: ResolvedContext["modelPath"];
  let pinnedProvider = false;

  if (forcedProvider) {
    pinnedProvider = true;
    const normalizedProvider = forcedProvider.endsWith("/")
      ? forcedProvider
      : `${forcedProvider}/`;

    if (providerEligible?.(normalizedProvider) === false) {
      throw new EnclavaNotEligibleError(enclavaMode, "no-enclave-claim", normalizedProvider);
    }

    // Honor disabled providers list even for forced providers. This includes
    // manually-disabled providers that must never be re-enabled by a Nostr
    // review sync cycle. The one exception is the scoped re-admission that
    // `reviewReAdmitted` grants in `auto` and `required` when the disable is
    // nothing but a missing positive review for an enclave origin. In `off` it
    // is undefined, so a forced provider is refused exactly as before.
    const disabledProviders = discoveryAdapter.getDisabledProviders();
    if (disabledProviders.includes(normalizedProvider) && reviewReAdmitted?.(normalizedProvider) !== true) {
      throw new Error(
        `Provider ${normalizedProvider} is disabled. Use 'routstrd providers enable' to re-enable it.`
      );
    }

    const cachedModels = modelManager.getAllCachedModels();
    const models = cachedModels[normalizedProvider] || [];
    // Match by native id or a mapped variant/alias of it, so a
    // forced provider also serves requests using the canonical id.
    const match = findModelForId(models, modelId, discoveryAdapter.getModelIdMappings?.() ?? undefined);
    // A confidential request the pinned provider cannot serve is the
    // caller's error (`no_confidential_provider`), never a failover.
    if (!match) {
      const message = `Provider ${normalizedProvider} does not offer model: ${modelId}`;
      if (requireConfidential) throw new ConfidentialError("no_confidential_provider", message);
      if (providerEligible) throw noProvider();
      throw new Error(message);
    }
    if (requireConfidential && !match.confidential_upstream) {
      throw new ConfidentialError(
        "no_confidential_provider",
        `Provider ${normalizedProvider} does not offer model ${modelId} confidentially`
      );
    }
    baseUrl = normalizedProvider;
    selectedModel = match;

    // Forcing a policy node still pins the model path on that node: the
    // selector is resolved from that node's own advertised paths, so the node
    // is guaranteed to accept it. An absent/empty node allowlist admits every
    // node; a listed node is matched by canonical URL identity (sameNodeUrl),
    // which folds host case but keeps path/query case significant. Not for a
    // confidential request: the session names the model itself, and the
    // offer is qualified for the model the caller asked for.
    if (
      !requireConfidential &&
      autoModelPath === true &&
      !hasModelPathHeader(inputHeaders) &&
      typeof modelId === "string" &&
      policy &&
      (!policy.nodes?.length ||
        policy.nodes.some((nodeUrl) => sameNodeUrl(nodeUrl, normalizedProvider)))
    ) {
      const nodePaths = await getNodeModelPathsForModel(
        normalizedProvider,
        canonicalizeModelId(
          modelId,
          discoveryAdapter.getModelIdMappings?.() ?? undefined
        ),
        {
          mappings: discoveryAdapter.getModelIdMappings?.() ?? undefined,
          extraSpellings: [match.id, ...(match.alias_ids ?? [])],
        }
      );
      const resolved = nodePaths
        ? resolveModelPathSelectors(
            nodePaths,
            canonicalizeModelId(
              modelId,
              discoveryAdapter.getModelIdMappings?.() ?? undefined
            ),
            policy.routes,
            mappings
          )
        : null;
      const index = resolved?.selectors.findIndex(
        (selector, i) => {
          const pricing = resolved?.satsPricing[i];
          if (!selector || !pricing || !hasUsableTokenRates(pricing)) return false;
          const cost = estimateCost(pricing, WARM_COST_BASKET).total;
          return Number.isFinite(cost) && cost >= 0;
        }
      ) ?? -1;
      if (resolved && index >= 0) {
        modelPath = {
          selector: resolved.selectors[index]!,
          satsPricing: resolved.satsPricing[index] ?? undefined,
          limits: resolved.limits[index] ?? undefined,
          autoPinned: true,
        };
      }
    }
  } else if (
    !requireConfidential &&
    autoModelPath === true &&
    !hasModelPathHeader(inputHeaders) &&
    typeof modelId === "string" &&
    policy !== undefined
  ) {
    // "Get baseUrl for model path": rank every whitelisted (node, route)
    // pair by what that route costs and pin the cheapest one's selector —
    // route-major, so a cheaper route on another node outranks an expensive
    // route on the node that happened to win the node-level ordering. An
    // empty ranking (nodes down, cooled, or not advertising any route)
    // degrades to the normal price ranking unpinned.
    const ranking = await providerManager.getModelPathProviderRanking(
      modelId,
      { torMode, ...(providerEligible ? { providerEligible } : {}), ...reAdmission() }
    );
    const eligibleRanking = providerEligible ? ranking.filter(entry => providerEligible(entry.baseUrl)) : ranking;
    if (eligibleRanking.length > 0) {
      const best = pickAcceptableProvider(eligibleRanking) ?? eligibleRanking[0];
      baseUrl = best.baseUrl;
      selectedModel = best.model;
      modelPath = {
        selector: best.selector,
        satsPricing: best.satsPricing ?? undefined,
        limits: best.limits,
        autoPinned: true,
      };
    } else {
      const fallback = providerManager.getProviderPriceRankingForModel(
        modelId,
        { torMode, includeDisabled: false, basket: WARM_COST_BASKET,
          ...(providerEligible ? { providerEligible } : {}), ...reAdmission() }
      );
      const eligibleFallback = providerEligible ? fallback.filter(entry => providerEligible(entry.baseUrl)) : fallback;
      if (eligibleFallback.length === 0) {
        throw noProvider();
      }
      const fallbackBest = pickAcceptableProvider(eligibleFallback) ?? eligibleFallback[0];
      baseUrl = fallbackBest.baseUrl;
      selectedModel = fallbackBest.model;
    }
  } else {
    // Ranked on a warm basket: a continuing session is billed mostly at the
    // cache rate, which is what the route should be chosen on.
    const ranking = providerManager
      .getProviderPriceRankingForModel(modelId, {
      torMode,
      includeDisabled: false,
      basket: WARM_COST_BASKET,
      ...(providerEligible ? { providerEligible } : {}),
      ...reAdmission(),
      // Few nodes serve a model confidentially: one that is slow for this
      // model (a plaintext request may have found that out) is still better
      // than none.
      ...(requireConfidential ? { includeCooling: "model" as const, tieredRates: true } : {}),
    });
    const eligibleRanking = (providerEligible ? ranking.filter(entry => providerEligible(entry.baseUrl)) : ranking)
      .filter((p) => !requireConfidential || Boolean(p.model.confidential_upstream));
    if (eligibleRanking.length === 0) {
      if (requireConfidential) {
        // A node offers it confidentially, but the Enclava mode rules it out: say so.
        if (providerEligible && providerManager
          .getProviderPriceRankingForModel(modelId, { torMode, includeDisabled: false, basket: WARM_COST_BASKET })
          .some((p) => Boolean(p.model.confidential_upstream))) throw noProvider();
        const cooling = providerManager
          .getProviderPriceRankingForModel(modelId, {
            torMode, includeDisabled: false, basket: WARM_COST_BASKET, includeCooling: "all",
            ...(providerEligible ? { providerEligible } : {}), ...reAdmission(),
          })
          .some((p) => Boolean(p.model.confidential_upstream));
        throw new ConfidentialError(
          "no_confidential_provider",
          cooling
            ? `Every provider that offers model ${modelId} confidentially is cooling down after a failure; try again in a few minutes`
            : `No provider offers model ${modelId} confidentially`
        );
      }
      throw noProvider();
    }
    // Cheapest-first among providers that accept a funded mint (fail open
    // when the mint cache is empty).
    const cheapest = pickAcceptableProvider(eligibleRanking) ?? eligibleRanking[0];
    baseUrl = cheapest.baseUrl;
    selectedModel = cheapest.model;
  }

  // ── Mint resolution ─────────────────────────────────────────────────
  const providerMints = (
    discoveryAdapter.getCachedMints()[baseUrl] || []
  ).map(normalizeMint);
  const activeMint = walletAdapter.getActiveMintUrl();
  const mintAcceptedByProvider = (mintUrl: string): boolean =>
    providerMints.length === 0 || providerMints.includes(normalizeMint(mintUrl));
  const mintUrl =
    (activeMint &&
    fundedMintSet.has(normalizeMint(activeMint)) &&
    mintAcceptedByProvider(activeMint)
      ? activeMint
      : undefined) ||
    fundedMints.find((mint) => mintAcceptedByProvider(mint)) ||
    activeMint ||
    providerMints[0] ||
    Object.keys(walletBalances)[0];

  if (!mintUrl) {
    throw new Error("No mint configured in wallet");
  }

  // ── Client ──────────────────────────────────────────────────────────
  const client =
    input.client ??
    new RoutstrClient(
      walletAdapter,
      storageAdapter,
      discoveryAdapter,
      "min",
      mode,
      {
        usageTrackingDriver,
        sdkStore,
        providerManager,
        logger,
        requestResponseLogSink: input.requestResponseLogSink,
        ...(reviewReAdmitted ? { enclavaReviewOverridable: reviewReAdmitted } : {}),
      }
    );

  // Apply the requested debug level to the client (whether provided or
  // freshly created) so callers don't have to call setDebugLevel manually.
  if (debugLevel) {
    client.setDebugLevel(debugLevel);
  }

  return {
    // The final operation carries this request's scoped re-admission, so the
    // supplied-client path and the pre-write failover inside it answer from one
    // snapshot instead of reading mutable client fields.
    operation: scopedReAdmission
      // Attach to the snapshot taken at entry: the mode must not be re-read
      // from a client that may have been switched while this call awaited.
      ? (startedOperation && client.attachEnclavaReAdmission
          ? client.attachEnclavaReAdmission(startedOperation, scopedReAdmission)
          : client.beginEnclavaOperation?.(scopedReAdmission))
      : startedOperation ?? client.beginEnclavaOperation?.(),
    client,
    baseUrl,
    mintUrl,
    selectedModel,
    requestedModelId: canonicalizeModelId(modelId, discoveryAdapter.getModelIdMappings?.() ?? undefined),
    modelPath,
    pinnedProvider,
  };
}
