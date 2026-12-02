import {
  loadEnclavaTrust, validateEnclavaTrustSpec, type EnclavaTrustSpec,
  createNodeModelManager,
  RoutstrClient, createEnclavaTransport,
  routeRequests,
  type DiscoveryAdapter,
  type ModelManagerConfig,
  type StorageAdapter,
  type WalletAdapter,
} from "@routstr/sdk/node";

export interface EnclavaExampleOptions {
  discoveryAdapter: DiscoveryAdapter;
  walletAdapter: WalletAdapter;
  storageAdapter: StorageAdapter;
  discoveryConfig?: ModelManagerConfig;
  trust: EnclavaTrustSpec;
}

// Calling this performs discovery I/O, but does not call wallet or inference
// endpoints. Importing this module alone does nothing.
export async function prepareEnclavaExample(options: EnclavaExampleOptions) {
  const { discoveryAdapter, walletAdapter, storageAdapter } = options;
  const pins = await loadEnclavaTrust(validateEnclavaTrustSpec(options.trust));
  const pin = pins[0];
  if (!pin) throw new TypeError("The example needs at least one approved provider pin");

  const modelManager = createNodeModelManager(discoveryAdapter, options.discoveryConfig);
  const providers = await modelManager.bootstrapProviders(false);
  await modelManager.fetchModels(providers);
  const client = new RoutstrClient(walletAdapter, storageAdapter, discoveryAdapter, "min", "apikeys", {
    enclava: { mode: "required", transport: createEnclavaTransport({
      modelManager, discoveryAdapter, pins,
    }) },
    enclavaMaxDepositSats: 0,
  });
  const result = (await client.primeEnclavaProviders()).get(pin.origin);
  if (!result) throw new Error(`No priming result for ${pin.origin}`);
  if (result.status === "rejected") throw result.reason;

  return {
    client,
    modelManager,
    // Call ONLY when ready to pay from an existing provider balance. No new
    // automatic deposits are allowed; this is not a free inference probe.
    runPaidSmoke: (modelId: string, signal?: AbortSignal) => routeRequests({
      client, modelManager, discoveryAdapter, walletAdapter, storageAdapter,
      forcedProvider: pin.origin,
      modelId,
      requestBody: {
        model: modelId,
        messages: [{ role: "user", content: "Reply with OK." }],
        max_tokens: 16,
        stream: false,
      },
      signal,
    }),
  };
}
