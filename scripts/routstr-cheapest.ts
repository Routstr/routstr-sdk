import type { Message } from "@routstr/sdk";
import {
  ModelManager,
  MintDiscovery,
  ProviderManager,
  RoutstrClient,
  fetchAIResponse,
  consoleLogger,
} from "@routstr/sdk";
import { getTokenMetadata } from "@cashu/cashu-ts";
import { createSdkStore } from "@routstr/sdk/storage";
import { createSqliteDriver } from "@routstr/sdk/storage/node";
import {
  createDiscoveryAdapterFromStore,
  createStorageAdapterFromStore,
} from "@routstr/sdk/storage";
import { spawn } from "child_process";

function parseArgs(argv: string[]): {
  modelId: string | null;
  text: string;
  provider: string | null;
} {
  const providerFlagIndex = argv.findIndex(
    (arg) => arg === "--provider" || arg === "-p"
  );
  let provider: string | null = null;
  const cleanedArgs = [...argv];

  if (providerFlagIndex !== -1) {
    provider = argv[providerFlagIndex + 1]?.trim() || null;
    cleanedArgs.splice(providerFlagIndex, 2);
  }

  const modelId = cleanedArgs[2]?.trim() || null;
  const text = cleanedArgs.slice(3).join(" ").trim();

  return { modelId, text, provider };
}

const { modelId, text, provider } = parseArgs(process.argv);
console.log(modelId);

if (!modelId || !text) {
  console.error(
    "Usage: npx tsx scripts/routstr-cheapest.ts <model-id> <text> [--provider <base-url>]"
  );
  process.exit(1);
}

const resolvedModelId = modelId || "";
const resolvedText = text;
const forcedProvider = provider;

const mintToAdd = "https://mint.minibits.cash/Bitcoin";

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

function parseMints(output: string): Array<{ url: string; trusted: boolean }> {
  return output
    .split("\n")
    .map((line) => line.trim())
    .map((line) => {
      const urlMatch = line.match(/https?:\/\/\S+/i);
      if (!urlMatch) return null;
      const trustedMatch = line.match(/trusted:\s*(true|false)/i);
      return {
        url: urlMatch[0],
        trusted: trustedMatch
          ? trustedMatch[1].toLowerCase() === "true"
          : false,
      };
    })
    .filter((entry): entry is { url: string; trusted: boolean } =>
      Boolean(entry)
    );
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

function pickTokenLine(output: string): string {
  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return lines[lines.length - 1] || "";
}

async function main(): Promise<void> {
  const { store, hydrate } = createSdkStore({ driver: createSqliteDriver() });
  await hydrate;
  const discoveryAdapter = createDiscoveryAdapterFromStore(store);
  const storageAdapter = createStorageAdapterFromStore(store);

  const modelManager = new ModelManager(discoveryAdapter, {
    includeProviderUrls: forcedProvider ? [forcedProvider] : [],
  });
  const providers = await modelManager.bootstrapProviders(false);
  await modelManager.fetchModels(providers);

  const mintDiscovery = new MintDiscovery(discoveryAdapter);
  await mintDiscovery.discoverMints(providers);

  const providerManager = new ProviderManager(discoveryAdapter);
  let baseUrl = "";
  let selectedModel = null as
    | ReturnType<
        ProviderManager["getProviderPriceRankingForModel"]
      >[number]["model"]
    | null;

  if (forcedProvider) {
    const normalizedProvider = forcedProvider.endsWith("/")
      ? forcedProvider
      : `${forcedProvider}/`;

    // Honor disabled providers list even for forced providers
    const disabledProviders = discoveryAdapter.getDisabledProviders();
    if (disabledProviders.includes(normalizedProvider)) {
      console.error(
        `Provider ${normalizedProvider} is disabled. Use 'routstrd providers enable' to re-enable it.`
      );
      process.exit(1);
    }

    const cachedModels = modelManager.getAllCachedModels();
    const models = cachedModels[normalizedProvider] || [];
    const match = models.find((model) => model.id === resolvedModelId);
    if (!match) {
      console.error(
        `Provider ${normalizedProvider} does not offer model: ${resolvedModelId}`
      );
      process.exit(1);
    }
    baseUrl = normalizedProvider;
    selectedModel = match;
    console.error(`Using provider (forced): ${baseUrl}`);
  } else {
    const ranking =
      providerManager.getProviderPriceRankingForModel(resolvedModelId);
    if (ranking.length === 0) {
      console.error(`No providers found for model: ${resolvedModelId}`);
      process.exit(1);
    }

    const cheapest = ranking[0];
    baseUrl = cheapest.baseUrl;
    selectedModel = cheapest.model;

    console.error(`Using provider: ${baseUrl}`);
    const { breakdown, rates, basket } = cheapest;
    if (cheapest.pictureSats !== undefined) {
      console.error(
        `Cost ${cheapest.pictureSats.toFixed(2)} sats for one picture at its default size and quality`
      );
    } else {
      console.error(
        `Cost ${cheapest.cost.toFixed(2)} sats for ${basket.promptTokens} prompt @ ` +
          `${(basket.cacheHitRate * 100).toFixed(0)}% cache hit / ` +
          `${(basket.cacheWriteRate * 100).toFixed(0)}% cache write + ${basket.outputTokens} output ` +
          `(fresh=${breakdown.freshInputSats.toFixed(2)} cache-read=${breakdown.cacheReadSats.toFixed(2)} ` +
          `cache-write=${breakdown.cacheWriteSats.toFixed(2)} out=${breakdown.outputSats.toFixed(2)}); ` +
          `rates prompt=${rates.prompt} cache-read=${rates.cacheRead} (${rates.cacheReadSource}) ` +
          `cache-write=${rates.cacheWrite} (${rates.cacheWriteSource}) completion=${rates.completion} ` +
          `request=${breakdown.requestSats.toFixed(2)} (reserved, not billed)`
      );
    }
  }

  if (!selectedModel) {
    console.error(`No model resolved for: ${resolvedModelId}`);
    process.exit(1);
  }

  let activeMintUrl: string | null = null;
  let mintUnits: Record<string, "sat" | "msat"> = {};

  const walletAdapter = {
    async getBalances(): Promise<Record<string, number>> {
      const output = await runWalletCommand(["balance"]);
      const balances = parseBalances(output);
      mintUnits = Object.fromEntries(
        Object.keys(balances).map((mintUrl) => [mintUrl, "sat"])
      );
      if (!activeMintUrl) {
        activeMintUrl = Object.keys(balances)[0] || null;
      }
      return balances;
    },
    getMintUnits(): Record<string, "sat" | "msat"> {
      return mintUnits;
    },
    getActiveMintUrl(): string | null {
      return activeMintUrl;
    },
    async sendToken(mintUrl: string, amount: number): Promise<string> {
      const output = await runWalletCommand([
        "send",
        "cashu",
        String(amount),
        "--mint-url",
        mintUrl,
      ]);
      const token = pickTokenLine(output);
      if (!token) {
        throw new Error("Wallet CLI did not return a token.");
      }
      return token;
    },
    async receiveToken(
      token: string
    ): Promise<{ success: boolean; amount: number; unit: "sat" | "msat" }> {
      await runWalletCommand(["receive", "cashu", token]);
      const { amount, unit } = getTokenMetadata(token);
      return { success: true, amount: amount.toNumber(), unit: unit === "msat" ? "msat" : "sat" };
    },
    isUsingNip60(): boolean {
      return false;
    },
  };

  const mintsOutput = await runWalletCommand(["mints", "list"]);
  const mints = parseMints(mintsOutput);
  const hasMint = mints.some((mint) => mint.url === mintToAdd);
  if (!hasMint) {
    await runWalletCommand(["mints", "add", mintToAdd]);
  }
  activeMintUrl =
    mints.find((mint) => mint.trusted)?.url || mints[0]?.url || null;

  try {
    const balances: Record<string, number> = await walletAdapter.getBalances();
    const totalBalance = (Object.values(balances) as number[]).reduce(
      (sum, value) => sum + value,
      0
    );

    const storedProviderKey = storageAdapter.getApiKey(baseUrl);
    if (totalBalance <= 0 && !storedProviderKey) {
      console.error(
        "Wallet balance is empty. Add a mint and fund it before running this script."
      );
      process.exit(1);
    }

    const providerMints = discoveryAdapter.getCachedMints()[baseUrl] || [];
    const mintUrl =
      walletAdapter.getActiveMintUrl() ||
      providerMints[0] ||
      Object.keys(balances)[0];

    if (!mintUrl) {
      console.error(
        "No mint configured in wallet. Add a mint with the cashu wallet CLI."
      );
      process.exit(1);
    }

    const isDev = process.env.NODE_ENV === "development";
    const isBeta =
      typeof window !== "undefined" &&
      (window.location.origin === "https://beta.chat.routstr.com" ||
        window.location.origin === "https://alpha.chat.routstr.com");
    const alertLevel = isDev || isBeta ? "max" : "min";

    const client = new RoutstrClient(
      walletAdapter,
      storageAdapter,
      discoveryAdapter,
      alertLevel,
      "apikeys"
    );
    const logger = consoleLogger.child("routstr-cheapest");

    const messageHistory: Message[] = [{ role: "user", content: resolvedText }];
    let finalMessage = "";
    let errorMessage = "";

    try {
      await fetchAIResponse(
        {
          messageHistory,
          selectedModel,
          baseUrl,
          mintUrl,
          // maxTokens: 1000,
        },
        {
          onStreamingUpdate: () => {},
          onThinkingUpdate: () => {},
          onMessageAppend: (message) => {
            if (message.role === "assistant") {
              finalMessage =
                typeof message.content === "string"
                  ? message.content
                  : JSON.stringify(message.content);
              console.log("=== FULL ASSISTANT MESSAGE ===");
              console.dir(message, { depth: null, colors: true });
              console.log("=== END ASSISTANT MESSAGE ===");
            }
            if (message.role === "system") {
              errorMessage =
                typeof message.content === "string"
                  ? message.content
                  : JSON.stringify(message.content);
              console.log("=== FULL SYSTEM MESSAGE ===");
              console.dir(message, { depth: null, colors: true });
              console.log("=== END SYSTEM MESSAGE ===");
            }
          },
          onBalanceUpdate: () => {},
          onTransactionUpdate: () => {},
          onTokenCreated: () => {},
          onPaymentProcessing: (isProcessing) => {
            if (isProcessing) {
              console.error("Processing payment...");
            }
          },
          onLastMessageSatsUpdate: (satsSpent, estimatedCosts) => {
            if (typeof satsSpent === "number") {
              console.error(`Sats spent: ${satsSpent.toFixed(3)}`);
            }
            if (typeof estimatedCosts === "number") {
              console.error(`Estimated costs: ${estimatedCosts.toFixed(3)}`);
            }
          },
        },
        {
          client,
          alertLevel,
          logger,
        }
      );
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      console.error(errorMsg);
      process.exit(1);
    }

    if (finalMessage) {
      console.log(finalMessage);
      return;
    }

    if (errorMessage) {
      console.error(errorMessage);
      process.exit(1);
    }

    console.log("No response content received.");
  } finally {
    // Wallet CLI manages its own cleanup per command.
  }
}

main().catch((error) => {
  console.error("Failed to run cheapest-provider request:", error);
  process.exit(1);
});
