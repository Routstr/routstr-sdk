import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createNodeEnclavaAppraiser,
  createNodeModelManager,
  RoutstrClient, createEnclavaTransport,
  routeRequests,
  type DiscoveryAdapter,
  type EnclavaProviderPin,
  type EnclavaWasmVerifier,
  type ModelManagerConfig,
  type StorageAdapter,
  type WalletAdapter,
} from "@routstr/sdk/node";

type PinnedFile = { path: string; sha256: string };

// Use immutable local files. Verify BOTH release artifacts before importing JS.
// Expected hashes must come from your trusted release/approval process.
async function verifiedFile(file: PinnedFile) {
  const url = pathToFileURL(resolve(file.path));
  const bytes = await readFile(url);
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== file.sha256) throw new Error(`SHA-256 mismatch for ${url.pathname}`);
  return bytes;
}

export interface EnclavaExampleOptions {
  discoveryAdapter: DiscoveryAdapter;
  walletAdapter: WalletAdapter;
  storageAdapter: StorageAdapter;
  discoveryConfig?: ModelManagerConfig;
  pin: Omit<EnclavaProviderPin, "policy" | "appraiser">;
  policy: PinnedFile;
  verifierJs: PinnedFile;
  verifierWasm: PinnedFile;
}

// Calling this performs discovery I/O, but does not call wallet or inference
// endpoints. Importing this module alone does nothing.
export async function prepareEnclavaExample(options: EnclavaExampleOptions) {
  const { discoveryAdapter, walletAdapter, storageAdapter, pin } = options;
  const [js, wasm, policy] = await Promise.all([
    verifiedFile(options.verifierJs),
    verifiedFile(options.verifierWasm),
    verifiedFile(options.policy),
  ]);
  // The published standalone web loader takes explicit WASM bytes. Execute
  // the checked snapshot, not a path which could change after the hash check.
  const verifier = (await import(`data:text/javascript;base64,${js.toString("base64")}`)) as EnclavaWasmVerifier;
  const appraiser = createNodeEnclavaAppraiser(verifier, wasm);

  const modelManager = createNodeModelManager(discoveryAdapter, options.discoveryConfig);
  const providers = await modelManager.bootstrapProviders(false);
  await modelManager.fetchModels(providers);
  const client = new RoutstrClient(walletAdapter, storageAdapter, discoveryAdapter, "min", "apikeys", {
    enclava: { mode: "required", transport: createEnclavaTransport({
      modelManager, discoveryAdapter, pins: [{ ...pin, policy, appraiser }],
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
