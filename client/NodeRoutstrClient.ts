import { consoleLogger } from "../core/types";
import type { ModelManager } from "../discovery/ModelManager";
import type { DiscoveryAdapter } from "../discovery/interfaces";
import type { WalletAdapter, StorageAdapter } from "../wallet/interfaces";
import { verifyEnclavaRelease } from "./EnclavaRelease";
import { createEnclavaProviderFetch, EnclavaProviderPrewriteError, type EnclavaProviderConfig } from "./NodeEnclavaTransport";
import { ProviderPrewriteError, type ProviderFetch } from "./ProviderFetch";
import { RoutstrClient, type AlertLevel, type RoutstrClientConfig, type RoutstrClientMode } from "./RoutstrClient";

export type EnclavaProviderPin = Omit<EnclavaProviderConfig, "resolveIdentity">;

export interface NodeRoutstrClientConfig extends RoutstrClientConfig {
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

/** Node client that applies pinned Enclava transport to inference and wallet I/O. */
export class NodeRoutstrClient extends RoutstrClient {
  private readonly enclavaProviders = new Map<string, EnclavaEntry>();

  constructor(
    walletAdapter: WalletAdapter,
    storageAdapter: StorageAdapter,
    private readonly nodeDiscoveryAdapter: DiscoveryAdapter,
    alertLevel: AlertLevel,
    mode: RoutstrClientMode = "apikeys",
    options: NodeRoutstrClientConfig = {}
  ) {
    const { enclava, modelManager, ...clientOptions } = options;
    super(walletAdapter, storageAdapter, nodeDiscoveryAdapter, alertLevel, mode, clientOptions);
    if (enclava === undefined) return;
    if (!Array.isArray(enclava)) throw new TypeError("enclava must be an array of provider pins");
    if (enclava.length === 0) return;
    if (!modelManager || !modelManager.usesDiscoveryAdapter(nodeDiscoveryAdapter)) {
      throw new TypeError("Enclava configuration requires the shared ModelManager with this client's discovery adapter");
    }
    for (const pin of enclava) {
      const { coordinate, origin } = pin;
      if (!/^38421:[0-9a-f]{64}:.+$/.test(coordinate) || !origin.startsWith("https://") || originFor(origin) !== origin) {
        throw new TypeError("Enclava provider requires a pinned coordinate and canonical HTTPS origin");
      }
      if (this.enclavaProviders.has(origin)) throw new TypeError(`Duplicate Enclava provider pin: ${origin}`);
      const readIdentity = makeIdentityReader(modelManager, pin);
      this.enclavaProviders.set(origin, {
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
    for (const origin of this.enclavaProviders.keys()) {
      if (!this.isRegistered(origin)) {
        (clientOptions.logger ?? consoleLogger).warn(`Enclava pin ${origin} has no discovered provider yet`);
      }
    }
  }

  /** Call before routing and as part of discovery refresh, not from the paid request path. */
  async primeEnclavaProviders(forceRefresh = false): Promise<Map<string, PromiseSettledResult<void>>> {
    const entries = [...this.enclavaProviders.entries()];
    const results = await Promise.allSettled(entries.map(([, entry]) => entry.prime(forceRefresh)));
    return new Map(entries.map(([origin], index) => [origin, results[index]]));
  }

  private enclavaEntry(baseUrl: string): EnclavaEntry | undefined {
    const origin = originFor(baseUrl);
    return origin === undefined ? undefined : this.enclavaProviders.get(origin);
  }

  private isRegistered(origin: string): boolean {
    return this.nodeDiscoveryAdapter.getBaseUrlsList().some(base => originFor(base) === origin);
  }

  protected override isEnclavaProvider(baseUrl: string): boolean {
    return this.enclavaEntry(baseUrl) !== undefined;
  }

  protected override providerFetch(baseUrl: string): ProviderFetch {
    return this.enclavaEntry(baseUrl)?.fetch ?? super.providerFetch(baseUrl);
  }

  protected override async assertEnclavaReady(baseUrl: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const origin = originFor(baseUrl);
    const entry = this.enclavaEntry(baseUrl);
    if (!entry || !origin || !this.isRegistered(origin)) {
      throw new ProviderPrewriteError("No TEE provider discovered for this request");
    }
    entry.readIdentity();
  }
}
