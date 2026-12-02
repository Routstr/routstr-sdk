import { consoleLogger, type SdkLogger } from "../core/types";
import type { ModelManager } from "../discovery/ModelManager";
import type { DiscoveryAdapter } from "../discovery/interfaces";
import type { WalletAdapter, StorageAdapter } from "../wallet/interfaces";
import { verifyEnclavaRelease } from "./EnclavaRelease";
import type { EnclavaMode, EnclavaTransport } from "./EnclavaTrust";
import { createEnclavaProviderFetch, EnclavaProviderPrewriteError, type EnclavaProviderConfig } from "./NodeEnclavaTransport";
import { ambientProviderFetch, ProviderPrewriteError, type ProviderFetch } from "./ProviderFetch";
import { RoutstrClient, type AlertLevel, type RoutstrClientConfig, type RoutstrClientMode } from "./RoutstrClient";

export type EnclavaProviderPin = Omit<EnclavaProviderConfig, "resolveIdentity">;

export interface NodeRoutstrClientConfig extends Omit<RoutstrClientConfig, "enclava"> {
  /** Trust pins, not a separate provider registry. Discover providers normally. */
  enclava?: readonly EnclavaProviderPin[];
  /** The manager used for normal discovery, on the same adapter as the client. */
  modelManager?: ModelManager;
}

type EnclavaEntry = {
  fetch: ProviderFetch;
  prime: (forceRefresh: boolean) => Promise<void>;
  readIdentity: ReturnType<typeof makeIdentityReader>;
};

function makeIdentityReader(manager: ModelManager, pin: EnclavaProviderPin) {
  const { coordinate, origin, releasePubkey, imageRepository, policy } = pin;
  // The transport validates this policy before an identity read is reachable.
  const expectedDigest = JSON.parse(typeof policy === "string" ? policy : new TextDecoder().decode(policy))?.target?.image_digests?.[0];
  return () => {
    let identity: ReturnType<ModelManager["readEnclavaIdentity"]>;
    try {
      identity = manager.readEnclavaIdentity(coordinate, origin);
    } catch (cause) {
      throw new EnclavaProviderPrewriteError("ENCLAVA_IDENTITY_UNAVAILABLE", `Enclava identity is not ready for ${origin}`, cause);
    }
    let imageDigest: string;
    try {
      ({ imageDigest } = verifyEnclavaRelease(identity.release, identity.releaseId, releasePubkey, imageRepository));
    } catch (cause) {
      throw new EnclavaProviderPrewriteError("ENCLAVA_IDENTITY_MISMATCH", `Enclava release does not match pins for ${origin}`, cause);
    }
    if (imageDigest !== expectedDigest) {
      throw new EnclavaProviderPrewriteError("ENCLAVA_POLICY_MISMATCH", `Enclava release digest requires a policy re-pin for ${origin}`);
    }
    return identity;
  };
}

function originFor(baseUrl: string): string | undefined {
  try { return new URL(baseUrl).origin; }
  catch { return undefined; }
}

function buildEnclavaTransport(
  pins: readonly EnclavaProviderPin[] | undefined,
  modelManager: ModelManager | undefined,
  discoveryAdapter: DiscoveryAdapter,
  logger: SdkLogger,
): EnclavaTransport | undefined {
  if (pins === undefined) return;
  if (!Array.isArray(pins)) throw new TypeError("enclava must be an array of provider pins");
  if (pins.length === 0) return;
  if (!modelManager || !modelManager.usesDiscoveryAdapter(discoveryAdapter)) {
    throw new TypeError("Enclava configuration requires the shared ModelManager with this client's discovery adapter");
  }
  const providers = new Map<string, EnclavaEntry>();
  const isRegistered = (origin: string) => discoveryAdapter.getBaseUrlsList().some(base => originFor(base) === origin);
  for (const pin of pins) {
    const { coordinate, origin } = pin;
    if (!/^38421:[0-9a-f]{64}:.+$/.test(coordinate) || !origin.startsWith("https://") || originFor(origin) !== origin) {
      throw new TypeError("Enclava provider requires a pinned coordinate and canonical HTTPS origin");
    }
    if (providers.has(origin)) throw new TypeError(`Duplicate Enclava provider pin: ${origin}`);
    const readIdentity = makeIdentityReader(modelManager, pin);
    providers.set(origin, {
      fetch: createEnclavaProviderFetch({
        ...pin,
        resolveIdentity: () => modelManager.readEnclavaIdentity(coordinate, origin),
      }),
      async prime(forceRefresh) {
        await modelManager.primeEnclavaIdentity(coordinate, origin, forceRefresh);
        readIdentity();
      },
      readIdentity,
    });
    modelManager.trackEnclavaCoordinate(coordinate);
  }
  for (const origin of providers.keys()) {
    if (!isRegistered(origin)) logger.warn(`Enclava pin ${origin} has no discovered provider yet`);
  }

  const entryFor = (baseUrl: string) => {
    const origin = originFor(baseUrl);
    return origin === undefined ? undefined : providers.get(origin);
  };
  const usesPins = (mode: EnclavaMode) => mode === "auto" || mode === "required";
  return {
    pinnedOrigins: () => [...providers.keys()],
    isPinned: baseUrl => entryFor(baseUrl) !== undefined,
    fetch(baseUrl, mode) {
      return (usesPins(mode) ? entryFor(baseUrl)?.fetch : undefined) ?? ambientProviderFetch(baseUrl);
    },
    async assertReady(baseUrl, mode, signal) {
      if (!usesPins(mode)) return;
      signal?.throwIfAborted();
      const origin = originFor(baseUrl);
      const entry = origin === undefined ? undefined : providers.get(origin);
      if (!entry || !origin || !isRegistered(origin)) {
        throw new ProviderPrewriteError("No TEE provider discovered for this request");
      }
      entry.readIdentity();
    },
    async prime(forceRefresh) {
      const entries = [...providers.entries()];
      const results = await Promise.allSettled(entries.map(([, entry]) => entry.prime(forceRefresh)));
      return new Map(entries.map(([origin], index) => [origin, results[index]]));
    },
  };
}

/** Node client that applies pinned Enclava transport to inference and wallet I/O. */
export class NodeRoutstrClient extends RoutstrClient {
  constructor(
    walletAdapter: WalletAdapter,
    storageAdapter: StorageAdapter,
    discoveryAdapter: DiscoveryAdapter,
    alertLevel: AlertLevel,
    mode: RoutstrClientMode = "apikeys",
    options: NodeRoutstrClientConfig = {},
  ) {
    const { enclava, modelManager, ...clientOptions } = options;
    const transport = buildEnclavaTransport(enclava, modelManager, discoveryAdapter, clientOptions.logger ?? consoleLogger);
    super(walletAdapter, storageAdapter, discoveryAdapter, alertLevel, mode, transport
      ? { ...clientOptions, enclava: { mode: "auto", transport } }
      : clientOptions);
  }
}
