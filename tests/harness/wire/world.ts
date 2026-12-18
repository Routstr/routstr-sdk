import { RoutstrClient } from "../../../client/RoutstrClient";
import { ProviderManager } from "../../../client/ProviderManager";
import {
  createDiscoveryAdapterFromStore,
  createMemoryDriver,
  createSdkStore,
  createStorageAdapterFromStore,
} from "../../../storage";
import type { Model } from "../../../core/types";
import type { WalletAdapter } from "../../../wallet/interfaces";
import { MODEL_PATH_HEADER } from "../../../utils/modelPaths";
import { SURFACE_PATH, type Net, type Surface } from "./net";

/** A mint URL that is never actually contacted: the wallet is an adapter. */
export const MINT = "https://mint.test";

/** A logger that swallows the SDK's noise. */
const silent: any = {
  log() {},
  warn() {},
  error() {},
  debug() {},
  info() {},
  child() {
    return this;
  },
};

export interface WorldOptions {
  /** Seeded key balance per node. Defaults to 1_000_000 sats. */
  keyBalance?: number;
  /** Balance the fake wallet reports. Defaults to 100_000 sats. */
  walletBalance?: number;
  /** Mints each node is advertised as supporting. */
  mints?: string[];
}

export interface SendOptions {
  surface?: Surface;
  /** Which node to send to: name, host or URL. Defaults to the first node. */
  to?: string;
  /** Caller-supplied model-path selector, sent as `x-routstr-model-path`. */
  selector?: string;
  /** Also let the SDK auto-pin the selector (DeepSeek only). */
  auto?: boolean;
  /** Force the provider: a pin, so the request must never fail over. */
  pinnedProvider?: boolean;
  body?: unknown;
  headers?: Record<string, string>;
  path?: string;
  method?: string;
  signal?: AbortSignal;
}

/** Anthropic-shaped bodies for `/v1/messages`; OpenAI-shaped for the rest. */
function defaultBody(surface: Surface, modelId: string): unknown {
  if (surface === "messages") {
    return { model: modelId, max_tokens: 16, messages: [{ role: "user", content: "hi" }] };
  }
  if (surface === "responses") return { model: modelId, input: "hi" };
  return { model: modelId, messages: [{ role: "user", content: "hi" }] };
}

/**
 * A real `RoutstrClient` + `ProviderManager` + `BalanceManager` wired to the
 * node topology a {@link Net} serves. Discovery is seeded from the same spec, so
 * the SDK's view of the fleet cannot drift from the mocked network. Storage is
 * an in-memory driver — no better-sqlite3, no relay, no network.
 */
export async function createWorld(net: Net, options: WorldOptions = {}) {
  const modelId = net.modelId;
  const { store, hydrate } = createSdkStore({ driver: createMemoryDriver() });
  await hydrate;

  const discovery = createDiscoveryAdapterFromStore(store);
  const storage = createStorageAdapterFromStore(store);
  const model = {
    id: modelId,
    name: modelId,
    sats_pricing: { prompt: 0.001, completion: 0.001, max_cost: 5 },
  } as unknown as Model;

  const nodeUrls = net.nodes.map((n) => n.url);
  const mints = options.mints ?? [MINT];
  discovery.setCachedModels(Object.fromEntries(nodeUrls.map((url) => [url, [model]])));
  discovery.setCachedMints(Object.fromEntries(nodeUrls.map((url) => [url, mints])));
  for (const n of net.nodes) {
    storage.setApiKey(n.url, `sk-${n.name}`);
    storage.updateApiKeyBalance(n.url, options.keyBalance ?? 1_000_000, 0);
  }

  /** Tokens handed back to the wallet by `receiveToken` (refunds, top-ups). */
  const received: string[] = [];
  const wallet: WalletAdapter = {
    getBalances: async () => Object.fromEntries(mints.map((mint) => [mint, options.walletBalance ?? 100_000])),
    getMintUnits: () => Object.fromEntries(mints.map((mint) => [mint, "sat" as const])),
    getActiveMintUrl: () => MINT,
    sendToken: async () => "cashuBfaketoken",
    receiveToken: async (token: string) => {
      received.push(token);
      return { success: true, amount: 5, unit: "sat" as const };
    },
  };

  const providerManager = new ProviderManager(discovery, store, silent);
  const client = new RoutstrClient(wallet, storage, discovery, "min", "apikeys", {
    providerManager,
    logger: silent,
    sdkStore: store,
  });

  /**
   * Send one routed request through the real client — the SDK entry point a
   * proxy would use. `to` picks the node; everything else is realistic default.
   */
  async function send(o: SendOptions = {}): Promise<Response> {
    const surface = o.surface ?? "chat";
    const target = net.node(o.to ?? net.nodes[0].name);
    return client.routeRequest({
      path: o.path ?? `/${SURFACE_PATH[surface]}`,
      method: o.method ?? "POST",
      body: o.body ?? defaultBody(surface, modelId),
      headers: {
        ...(o.selector ? { [MODEL_PATH_HEADER]: o.selector } : {}),
        ...o.headers,
      },
      baseUrl: target.url,
      mintUrl: MINT,
      modelId,
      autoModelPath: o.auto && o.selector ? { selector: o.selector } : undefined,
      pinnedProvider: o.pinnedProvider,
      signal: o.signal,
    });
  }

  return { client, providerManager, storage, discovery, store, model, modelId, received, send };
}

export type World = Awaited<ReturnType<typeof createWorld>>;
