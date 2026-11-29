import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { NodeRoutstrClient } from "../client/NodeRoutstrClient";
import { RoutstrClient } from "../client/RoutstrClient";
import type { DiscoveryAdapter } from "../discovery/interfaces";
import type { StorageAdapter, WalletAdapter } from "../wallet/interfaces";
import { createSdkStore } from "../storage";
import { createSqliteDriver } from "../storage/node";
import {
  createDiscoveryAdapterFromStore,
  createStorageAdapterFromStore,
} from "../storage";
import { spawn } from "child_process";
import { getTokenMetadata } from "@cashu/cashu-ts";

async function runWalletCommand(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("cocod", args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => reject(error));
    child.on("close", (code) => {
      if (code && code !== 0) {
        reject(
          new Error(stderr.trim() || stdout.trim() || "Wallet CLI failed")
        );
        return;
      }
      resolve(stdout.trim());
    });
  });
}

function parseBalances(output: string): Record<string, number> {
  const trimmed = output.trim();
  if (!trimmed) return {};

  try {
    const parsed = JSON.parse(trimmed) as Record<
      string,
      { sats?: number } | number
    >;
    if (parsed && typeof parsed === "object") {
      return Object.fromEntries(
        Object.entries(parsed).map(([mintUrl, value]) => {
          if (typeof value === "number") {
            return [mintUrl, value];
          }
          if (value && typeof value === "object" && "sats" in value) {
            return [mintUrl, Number(value.sats ?? 0)];
          }
          return [mintUrl, 0];
        })
      );
    }
  } catch {
    // Fall back to line parsing.
  }

  const balances: Record<string, number> = {};
  trimmed
    .split("\n")
    .map((line) => line.trim())
    .forEach((line) => {
      const match = line.match(/^(\S+):\s+(\d+)\s+s$/);
      if (match) {
        balances[match[1]] = Number.parseInt(match[2], 10);
      }
    });
  return balances;
}

export const REFUND_ALL_USAGE = `Usage: refund-all.ts (--allow-unpinned | --client-factory <local-path>) [--xcashu] [mint-url]
  --allow-unpinned       Explicitly allow ordinary HTTP(S) without TEE attestation.
  --client-factory       Load operator-trusted local code exporting createRefundClient.
  --xcashu               Sweep only the outgoing-token ledger.`;

export interface RefundClientFactoryContext {
  /** Use this constructor to share the CLI's SDK module instance. */
  NodeRoutstrClient: typeof NodeRoutstrClient;
  walletAdapter: WalletAdapter;
  storageAdapter: StorageAdapter;
  discoveryAdapter: DiscoveryAdapter;
}

export type RefundClientFactory = (context: RefundClientFactoryContext) => NodeRoutstrClient | Promise<NodeRoutstrClient>;

type TransportChoice = { kind: "ambient" } | { kind: "factory"; path: string };

function parseArgs(args: string[]): { mintUrl: string; xcashu: boolean; transport: TransportChoice } | undefined {
  if (args.length === 1 && args[0] === "--help") return;
  let mintUrl: string | undefined;
  let xcashu = false;
  let transport: TransportChoice | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--xcashu") {
      if (xcashu) throw new Error("Duplicate --xcashu");
      xcashu = true;
    } else if (arg === "--allow-unpinned" || arg === "--client-factory") {
      if (transport) throw new Error("Specify exactly one of --allow-unpinned and --client-factory");
      if (arg === "--allow-unpinned") {
        transport = { kind: "ambient" };
      } else {
        const path = args[++index];
        if (!path?.trim() || path.startsWith("-") || /^[a-z][a-z\d+.-]*:/i.test(path)) {
          throw new Error("--client-factory requires a local filesystem path");
        }
        transport = { kind: "factory", path };
      }
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      if (mintUrl !== undefined) throw new Error("Specify at most one mint URL");
      let url: URL;
      try { url = new URL(arg); }
      catch { throw new Error("Expected an HTTP(S) mint URL"); }
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
        throw new Error("Expected an HTTP(S) mint URL without credentials");
      }
      mintUrl = arg;
    }
  }
  if (!transport) throw new Error("Specify --client-factory (attested sweep) or explicitly opt into --allow-unpinned");
  return { mintUrl: mintUrl ?? "https://mint.minibits.cash/Bitcoin", xcashu, transport };
}

async function loadLocalFactory(path: string): Promise<unknown> {
  const module = await import(pathToFileURL(resolve(path)).href);
  return module.createRefundClient;
}

async function createAttestedSweepClient(
  context: RefundClientFactoryContext,
  factory: unknown,
  targets: string[],
): Promise<NodeRoutstrClient> {
  if (typeof factory !== "function") throw new Error("Factory module must export createRefundClient");
  const client = await (factory as RefundClientFactory)(context);
  if (!(client instanceof NodeRoutstrClient)) throw new Error("createRefundClient must return a NodeRoutstrClient");
  const origins = new Set(targets.map(baseUrl => new URL(baseUrl).origin));
  // Factory mode never silently sweeps an origin that did not get a pin.
  for (const origin of origins) {
    if (!client.supportsEnclavaProvider(origin)) throw new Error(`No Enclava pin for refund target ${origin}`);
  }
  const results = await client.primeEnclavaProviders(true);
  for (const origin of origins) {
    const result = results.get(origin);
    if (result?.status !== "fulfilled") {
      throw new Error(`Could not prime Enclava identity for refund target ${origin}`, { cause: result?.reason });
    }
  }
  return client;
}

export async function runRefundAll(
  args: string[],
  loadFactory: (path: string) => Promise<unknown> = loadLocalFactory,
): Promise<void> {
  const options = parseArgs(args);
  if (!options) {
    console.log(REFUND_ALL_USAGE);
    return;
  }
  const { mintUrl, xcashu, transport } = options;

  const { store, hydrate } = createSdkStore({ driver: createSqliteDriver() });
  await hydrate;
  const storageAdapter = createStorageAdapterFromStore(store);
  const discoveryAdapter = createDiscoveryAdapterFromStore(store);

  const cachedReceiveTokens = storageAdapter.getCachedReceiveTokens();
  const apiKeysStored = storageAdapter.getApiKeyDistribution();
  const xcashuTokensStored = storageAdapter.getXcashuTokens();
  const xcashuTokenCount = Object.values(xcashuTokensStored).reduce(
    (sum, tokens) => sum + tokens.length,
    0
  );

  if (xcashu) {
    // --xcashu mode: only refund xcashu tokens
    if (xcashuTokenCount === 0) {
      console.log("No xcashu tokens to refund");
      return;
    }

    console.log(`Found ${xcashuTokenCount} xcashu tokens:`);
    for (const [baseUrl, tokens] of Object.entries(xcashuTokensStored)) {
      for (const entry of tokens) {
        const tokenPreview = entry.token.substring(0, 20) + "...";
        console.log(
          `  - ${baseUrl}: ${tokenPreview} (tries: ${entry.tryCount})`
        );
      }
    }
  } else {
    // default mode: refund API keys
    if (cachedReceiveTokens.length === 0 && apiKeysStored.length === 0) {
      console.log("No pending tokens to refund");
      return;
    }

    console.log(`Found ${cachedReceiveTokens.length} cached receive tokens:`);
    for (const pending of cachedReceiveTokens) {
      const tokenPreview = pending.token.substring(0, 20) + "...";
      console.log(`  - ${tokenPreview}: ${pending.amount} sats (${pending.unit})`);
    }

    console.log(`Found ${apiKeysStored.length} apikeys:`);
    for (const apikey of apiKeysStored) {
      console.log(`  - ${apikey.baseUrl}: ${apikey.amount} sats`);
    }
  }

  let mintUnits: Record<string, "sat" | "msat"> = {};

  const walletAdapter: WalletAdapter = {
    async getBalances(): Promise<Record<string, number>> {
      const output = await runWalletCommand(["balance"]);
      const balances = parseBalances(output);
      mintUnits = Object.fromEntries(
        Object.keys(balances).map((mintUrl) => [mintUrl, "sat"])
      );
      return balances;
    },
    getMintUnits(): Record<string, "sat" | "msat"> {
      return mintUnits;
    },
    getActiveMintUrl(): string | null {
      return null;
    },
    async sendToken(mintUrl: string, amount: number): Promise<string> {
      const output = await runWalletCommand([
        "send",
        "cashu",
        String(amount),
        "--mint-url",
        mintUrl,
      ]);
      const lines = output.split("\n");
      const tokenLine = lines.find((line) => line.includes("cashu"));
      if (!tokenLine) {
        throw new Error("Wallet CLI did not return a token.");
      }
      return tokenLine.trim();
    },
    async receiveToken(
      token: string
    ): Promise<{ success: boolean; amount: number; unit: "sat" | "msat" }> {
      await runWalletCommand(["receive", "cashu", token]);
      const { amount, unit } = getTokenMetadata(token);
      return { success: true, amount: amount.toNumber(), unit: unit === "msat" ? "msat" : "sat" };
    },
  };

  const client = transport.kind === "ambient"
    ? new RoutstrClient(walletAdapter, storageAdapter, discoveryAdapter, "min", "apikeys")
    : await createAttestedSweepClient(
        { NodeRoutstrClient, walletAdapter, storageAdapter, discoveryAdapter },
        await loadFactory(transport.path),
        xcashu
          ? Object.entries(xcashuTokensStored).filter(([, tokens]) => tokens.length > 0).map(([baseUrl]) => baseUrl)
          : apiKeysStored.map(({ baseUrl }) => baseUrl),
      );

  const spender = client.getCashuSpender();

  console.log(`\nRefunding to mint: ${mintUrl}`);

  if (xcashu) {
    // Refund xcashu tokens
    const results = await spender.refundXcashuTokens(mintUrl);

    console.log("\nXcashu refund results:");
    for (const result of results) {
      const tokenPreview = result.token.substring(0, 20) + "...";
      console.log(
        `  - ${result.baseUrl} / ${tokenPreview}: ${result.success ? "success" : "failed"}${result.error ? ` (${result.error})` : ""}`
      );
    }
  } else {
    // Recover locally-held proofs before asking providers for API-key refunds.
    const cachedResults = await spender.recoverCachedReceiveTokens();
    console.log(`Cached receive recovery: ${cachedResults.filter((r) => r.success).length}/${cachedResults.length} succeeded`);

    // Refund API keys (apikeys mode)
    const results = await spender.refundProviders(mintUrl, true);

    console.log("\nRefund results:");
    for (const result of results) {
      console.log(
        `  - ${result.baseUrl}: ${result.success ? "success" : "failed"}`
      );
    }
  }
}
