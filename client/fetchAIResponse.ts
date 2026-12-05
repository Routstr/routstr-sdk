import { EnclavaNotEligibleError } from "./EnclavaErrors";
import { awaitWithAbort } from "./abortable";
import { beginRequestLifecycle, type RequestLifecycleContext, type RequestLifecycleDriver } from "../storage/requestLifecycle";
import type { Message, Model, StreamingResult, SdkLogger } from "../core/types";
import type {
  StreamingCallbacks,
  WalletAdapter,
  StorageAdapter,
} from "../wallet/interfaces";
import type { DiscoveryAdapter } from "../discovery/interfaces";
import { StreamProcessor } from "./StreamProcessor";
import type {
  EnclavaOperation,
  AlertLevel,
  ModelPathPin,
  RoutstrClient,
  RoutstrClientMode,
} from "./RoutstrClient";
import { parseCoreError, summarizeCoreError } from "../core/errorTypes";
import {
  resolveRequestContext,
  type ResolveContextInput,
  type ResolvedContext,
} from "./resolveRequestContext";
import { MODEL_PATH_HEADER } from "../utils/modelPaths";
import type { UsageTrackingDriver } from "../storage/usageTracking";
import type { SdkStore } from "../storage/store";
import type { ModelManager } from "../discovery/ModelManager";
import type { ProviderManager } from "./ProviderManager";

// Re-export for convenience so callers can import from a single place
export { resolveRequestContext };
export type { ResolveContextInput, ResolvedContext } from "./resolveRequestContext";

/**
 * Options for fetching AI response.
 *
 * Two paths are supported:
 *
 * 1. **Pre-resolved** (backward-compatible): provide `selectedModel`,
 *    `baseUrl`, and `mintUrl` directly. The caller is responsible for
 *    discovery and ranking.
 *
 * 2. **Auto-discovery**: provide `modelId` + adapters (`discoveryAdapter`,
 *    `walletAdapter`, `storageAdapter`, `discoveryAdapter`). The function
 *    bootstraps ModelManager, fetches models, ranks providers by price,
 *    resolves a mint, and builds a RoutstrClient internally.
 */
export interface FetchOptions {
  sessionId?: string;
  logger?: SdkLogger;
  requestLifecycleDriver?: RequestLifecycleDriver;
  lifecycle?: RequestLifecycleContext;
  trackLifecycle?: boolean;
  /** Message history for the conversation, system messages included */
  messageHistory: Message[];

  // ── Pre-resolved path (use selectModel/baseUrl/mintUrl) ──────────
  /** Pre-resolved model with pricing info */
  selectedModel?: Model;
  /** Pre-resolved provider base URL */
  baseUrl?: string;
  /** Pre-resolved mint URL */
  mintUrl?: string;

  // ── Auto-discovery path (use modelId + adapters) ─────────────────
  /** The model ID to discover and route (e.g., "gpt-4o") */
  modelId?: string;
  /** Force a specific provider (skips price ranking) */
  forcedProvider?: string;
  /** Additional provider URLs to include */
  includeProviderUrls?: string[];
  /** Skip announced provider URLs on localhost or a private network. Off by
   * default; see ModelManagerConfig.filterLocalNetworkUrls. */
  filterLocalNetworkUrls?: boolean;
  /** Tor mode for onion routing */
  torMode?: boolean;
  /** Force refresh of cached data */
  forceRefresh?: boolean;
  /** Nostr pubkey for routstr review/audit events (kind 38425) */
  routstrPubkey?: string;
  /** Nostr pubkey for routstr-21 models (38423) and model ID mappings (38426). Falls back to routstrPubkey. */
  routstrModelsPubkey?: string;
  /** @deprecated Only `"apikeys"` is accepted. */
  mode?: RoutstrClientMode;

  /** Optional: max tokens for the completion */
  maxTokens?: number;
  /** Optional: thinking level, sent as `reasoning_effort` */
  reasoningEffort?: string;
  /** Optional: request headers to forward upstream */
  headers?: Record<string, string>;
  /**
   * Opt into automatic model-path selection for auto-discovered providers.
   * Defaults to false; explicit path headers still work. Applies to the models
   * the active policy snapshot covers.
   */
  autoModelPath?: boolean;
  /**
   * Optional secret scoping Tinfoil's prompt cache for this request. Prefer a
   * stable, opaque, per-end-user value in multi-user deployments.
   */
  userCacheSecret?: string;
  /** Optional: abort signal to cancel the in-flight request + stream */
  abortSignal?: AbortSignal;

  // ── Adapters (only needed for auto-discovery path) ────────────────
  /** Discovery adapter for model/mint discovery and provider data */
  discoveryAdapter?: DiscoveryAdapter;
  /** Wallet adapter for Cashu operations */
  walletAdapter?: WalletAdapter;
  /** Storage adapter for caching */
  storageAdapter?: StorageAdapter;
  /** Optional: pre-initialized ModelManager (skips bootstrap if provided) */
  modelManager?: ModelManager;
  /** Optional: shared ProviderManager instance for consistent failure tracking */
  providerManager?: ProviderManager;
  /** Optional: explicit usage tracking driver */
  usageTrackingDriver?: UsageTrackingDriver;
  /** Optional: explicit SDK store */
  sdkStore?: SdkStore;
}

interface FetchAIResponseClient {
  routeRequest(params: {
    sessionId?: string;
    logger?: SdkLogger;
    lifecycle?: RequestLifecycleContext;
    requestLifecycleDriver?: RequestLifecycleDriver;
    trackLifecycle?: boolean;
    path: string;
    method: string;
    body?: unknown;
    headers?: Record<string, string>;
    baseUrl: string;
    mintUrl: string;
    modelId?: string;
    userCacheSecret?: string;
    signal?: AbortSignal;
    /** SDK-pinned model path for this request, if any. */
    autoModelPath?: ModelPathPin;
    /** Caller forced a provider: never fail over to another node. */
    pinnedProvider?: boolean;
  }, operation?: EnclavaOperation): Promise<Response>;
  getMode(): RoutstrClientMode;
  beginEnclavaOperation?(): EnclavaOperation;
  isEnclavaPinned?(baseUrl: string): boolean;
  getProviderManager?(): ProviderManager;
  setDebugLevel?: RoutstrClient["setDebugLevel"];
  getRequestLifecycleDriver?(): RequestLifecycleDriver | undefined;
}

export interface FetchAIResponseDeps {
  /**
   * Client for making routed requests.
   *
   * Required when using the pre-resolved path (FetchOptions provides
   * selectedModel/baseUrl/mintUrl). Optional when using auto-discovery
   * (FetchOptions provides modelId + adapters) — a RoutstrClient is
   * created internally.
   */
  client?: FetchAIResponseClient;
  alertLevel: AlertLevel;
  logger: SdkLogger;
  getPendingCashuTokenAmount?: () => number;
}

/**
 * Fetch an AI chat/completions response using RoutstrClient.routeRequest for
 * payment/auth/failover/accounting, then consume the returned SSE stream and
 * drive the legacy streaming callbacks.
 *
 * Supports two operational modes:
 * - **Pre-resolved**: caller passes selectedModel/baseUrl/mintUrl + client in deps
 * - **Auto-discovery**: caller passes modelId + adapters in options; the function
 *   bootstraps discovery, ranks providers, resolves a mint, and creates a client.
 */
export async function fetchAIResponse(
  options: FetchOptions,
  callbacks: StreamingCallbacks,
  deps: FetchAIResponseDeps
): Promise<void> {
  const {
    messageHistory,
    maxTokens,
    reasoningEffort,
    headers,
  } = options;

  const logger = options.logger ?? deps.logger;
  const routingClient = deps.client;
  const discoveryClient = routingClient?.getProviderManager && routingClient.setDebugLevel
    ? routingClient as RoutstrClient : undefined;
  let operation = routingClient?.beginEnclavaOperation?.();
  const lifecycle = options.lifecycle ?? (options.trackLifecycle !== false ? await beginRequestLifecycle({ driver: options.requestLifecycleDriver ?? deps.client?.getRequestLifecycleDriver?.(), method: "POST", path: "/v1/chat/completions", modelId: options.modelId ?? options.selectedModel?.id, stream: true, mode: options.mode, logger }) : undefined);
  try {
    await lifecycle?.updateRequest({ modelId: options.modelId ?? options.selectedModel?.id, stream: true });
    // ── Resolve selectedModel / baseUrl / mintUrl / client ────────────
    let selectedModel: Model;
    let baseUrl: string;
    let mintUrl: string;
    let client: FetchAIResponseClient;
    let modelPath: ResolvedContext["modelPath"];
    // A caller-forced provider is a pin: failover must not leave it.
    let pinnedProvider: boolean | undefined;
    // Identity for cooldown/failover: the requested model, not the chosen
    // provider's native id (undefined for pre-resolved callers, where the
    // client derives it from the selected model).
    let requestedModelId: string | undefined;

    if (options.selectedModel && options.baseUrl && options.mintUrl && routingClient) {
      // Pre-resolved path (backward-compatible)
      selectedModel = options.selectedModel;
      baseUrl = options.baseUrl;
      mintUrl = options.mintUrl;
      client = routingClient;
    } else if (options.modelId) {
      // Auto-discovery path
      if (!logger) {
        throw new Error(
          "fetchAIResponse auto-discovery requires a logger in deps"
        );
      }

      const {
        discoveryAdapter,
        walletAdapter,
        storageAdapter,
      } = options;

      if (!discoveryAdapter || !walletAdapter || !storageAdapter) {
        throw new Error(
          "fetchAIResponse auto-discovery requires discoveryAdapter, walletAdapter, and storageAdapter in FetchOptions"
        );
      }

      const resolved = await awaitWithAbort(resolveRequestContext({
        modelId: options.modelId,
        forcedProvider: options.forcedProvider,
        // The caller's headers carry any x-routstr-model-path selector: it
        // must suppress the SDK's automatic pinning (the caller pinned an
        // upstream explicitly — and never fails over).
        inputHeaders: headers,
        autoModelPath: options.autoModelPath,
        walletAdapter,
        storageAdapter,
        discoveryAdapter,
        includeProviderUrls: options.includeProviderUrls,
        filterLocalNetworkUrls: options.filterLocalNetworkUrls,
        torMode: options.torMode,
        forceRefresh: options.forceRefresh,
        mode: options.mode,
        routstrPubkey: options.routstrPubkey,
        routstrModelsPubkey: options.routstrModelsPubkey,
        logger,
        modelManager: options.modelManager,
        providerManager: options.providerManager,
        client: discoveryClient,
        usageTrackingDriver: options.usageTrackingDriver,
        sdkStore: options.sdkStore,
      }, discoveryClient ? operation : undefined), options.abortSignal);

      selectedModel = resolved.selectedModel;
      baseUrl = resolved.baseUrl;
      mintUrl = resolved.mintUrl;
      client = resolved.client;
      operation = resolved.operation;
      modelPath = resolved.modelPath;
      pinnedProvider = resolved.pinnedProvider;
      requestedModelId = resolved.requestedModelId;
    } else {
      throw new Error(
        "fetchAIResponse requires either (selectedModel + baseUrl + mintUrl + client in deps) or (modelId + discoveryAdapter + walletAdapter + storageAdapter in options)"
      );
    }

    const enclavaMode = operation?.mode ?? "off";
    if (enclavaMode === "required" && !client.isEnclavaPinned?.(baseUrl)) throw new EnclavaNotEligibleError(enclavaMode, "not-pinned", baseUrl);
    if (enclavaMode === "exclude" && client.isEnclavaPinned?.(baseUrl)) throw new EnclavaNotEligibleError(enclavaMode, "pinned-excluded", baseUrl);
    const apiMessages = await convertMessages(messageHistory);

    callbacks.onPaymentProcessing?.(true);

    callbacks.onTokenCreated?.(deps.getPendingCashuTokenAmount?.() ?? 0);

    const body: any = {
      model: selectedModel.id,
      messages: apiMessages,
      stream: true,
    };

    if (maxTokens !== undefined) {
      body.max_tokens = maxTokens;
    }

    if (reasoningEffort !== undefined) {
      body.reasoning_effort = reasoningEffort;
    }

    if (
      selectedModel?.name?.startsWith("OpenAI:") &&
      !selectedModel.architecture?.output_modalities?.includes("image")
    ) {
      body.tools = [{ type: "web_search" }];
    }

    // An SDK auto-pin resolved above is only guaranteed valid on the node
    // that advertised it: attach that node's own selector and mark the
    // request auto-pinned so failover can swap in the next node's selector.
    // A caller-supplied selector passes through untouched (and never fails
    // over).
    const requestHeaders = modelPath
      ? { ...headers, [MODEL_PATH_HEADER]: modelPath.selector }
      : headers;

    const response = await client.routeRequest({
      sessionId: options.sessionId, logger,
      lifecycle,
      requestLifecycleDriver: options.requestLifecycleDriver,
      trackLifecycle: options.trackLifecycle,
      path: "/v1/chat/completions",
      method: "POST",
      body,
      headers: requestHeaders,
      baseUrl,
      mintUrl,
      modelId: requestedModelId ?? selectedModel.id,
      userCacheSecret: options.userCacheSecret,
      signal: options.abortSignal,
      pinnedProvider,
      autoModelPath: modelPath
        ? { selector: modelPath.selector, satsPricing: modelPath.satsPricing }
        : undefined,
    }, operation);

    if (response.status !== 200) {
      // Parse the structured error envelope from routstr-core instead of
      // surfacing a bare "400 Bad Request".
      let bodyText: string | undefined;
      try {
        bodyText = await response.text();
      } catch {
        bodyText = undefined;
      }
      const requestId =
        response.headers.get("x-routstr-request-id") || undefined;
      const parsedError = parseCoreError(bodyText, response.status, requestId);
      throw new Error(summarizeCoreError(parsedError));
    }

    if (!response.body) {
      throw new Error("Response body is not available");
    }

    const streamProcessor = new StreamProcessor();
    const streamingResult = await streamProcessor.process(
      response,
      {
        onContent: callbacks.onStreamingUpdate,
        onThinking: callbacks.onThinkingUpdate,
      },
      selectedModel.id,
      options.abortSignal
    );

    if (streamingResult.error) {
      callbacks.onMessageAppend({ role: "system", content: streamingResult.error });
    } else if (streamingResult.finish_reason === "content_filter") {
      callbacks.onMessageAppend({
        role: "assistant",
        content: "Your request was denied due to content filtering.",
      });
    } else if (
      streamingResult.content ||
      (streamingResult.images && streamingResult.images.length > 0)
    ) {
      const message = await createAssistantMessage(streamingResult);
      callbacks.onMessageAppend(message);
    } else {
      callbacks.onMessageAppend({
        role: "system",
        content: "The provider did not respond to this request.",
      });
    }

    callbacks.onStreamingUpdate("");
    callbacks.onThinkingUpdate("");

    // Preserve callback timing: await accounting after consuming the stream.
    // The SDK UUID is available immediately, independently of upstream IDs.
    const sdkResponse = response as Response & {
      finalize?: () => Promise<number>;
      requestId?: string;
    };
    if (sdkResponse.finalize) {
      await sdkResponse.finalize();
    }

  } catch (error) {
    await lifecycle?.finish({ outcome: options.abortSignal?.aborted || (error instanceof Error && error.name === "AbortError") ? "aborted" : "failed", errorType: error instanceof Error ? error.name : "Error" });
    // User-initiated abort: surface as a clean cancellation, not an error.
    if (error instanceof DOMException && error.name === "AbortError") {
      callbacks.onStreamingUpdate("");
      callbacks.onThinkingUpdate("");
      callbacks.onMessageAppend({
        role: "system",
        content: "Generation stopped.",
      });
      return;
    }
    handleError(error, callbacks, deps.alertLevel, logger);
  } finally {
    if (lifecycle) callbacks.onRequestId?.(lifecycle.requestId);
    callbacks.onPaymentProcessing?.(false);
  }
}

async function convertMessages(messages: Message[]): Promise<any[]> {
  return Promise.all(
    messages
      .map(async (m) => ({
        role: m.role,
        content: typeof m.content === "string" ? m.content : m.content,
      }))
  );
}

async function createAssistantMessage(result: StreamingResult): Promise<Message> {
  if (result.images && result.images.length > 0) {
    const content: any[] = [];

    if (result.content) {
      content.push({
        type: "text",
        text: result.content,
        thinking: result.thinking,
        citations: result.citations,
        annotations: result.annotations,
      });
    }

    for (const img of result.images) {
      content.push({
        type: "image_url",
        image_url: {
          url: img.image_url.url,
        },
      });
    }

    return {
      role: "assistant",
      content,
    };
  }

  return {
    role: "assistant",
    content: result.content || "",
  };
}

function handleError(
  error: unknown,
  callbacks: StreamingCallbacks,
  alertLevel: AlertLevel,
  logger: SdkLogger
): void {
  logger.error("[fetchAIResponse] Error occurred", error);

  if (error instanceof Error) {
    const isStreamError =
      error.message.includes("Error in input stream") ||
      error.message.includes("Load failed");
    const modifiedErrorMsg = isStreamError
      ? "AI stream was cut off, turn on Keep Active or please try again"
      : error.message;

    logger.error(
      `[fetchAIResponse] Error type=${error.constructor.name}, message=${modifiedErrorMsg}, isStreamError=${isStreamError}`
    );

    callbacks.onMessageAppend({
      role: "system",
      content:
        "Uncaught Error: " +
        modifiedErrorMsg +
        (alertLevel === "max" ? " | " + error.stack : ""),
    });
  } else {
    callbacks.onMessageAppend({
      role: "system",
      content: "Unknown Error: Please tag Routstr on Nostr and/or retry.",
    });
  }
}
