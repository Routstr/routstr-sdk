import { consoleLogger } from "../core/types";
import type { ModelManager } from "../discovery/ModelManager";
import type { DiscoveryAdapter } from "../discovery/interfaces";
import { EnclavaProviderPrewriteError, isEnclavaPrewriteError } from "./EnclavaErrors";
import { verifyEnclavaListingClaim } from "./EnclavaIdentityPolicy";
import { isEnclavaPolicyError, validatePinIdentity } from "./EnclavaRelease";
import type { EnclavaMode, EnclavaTransport } from "./EnclavaTrust";
import { createEnclavaProviderFetch, type EnclavaProviderConfig } from "./NodeEnclavaTransport";
import { ambientProviderFetch, ProviderPrewriteError, type ProviderFetch } from "./ProviderFetch";

/**
 * A pin is now just "this origin, with these optional transport budgets". The
 * release signer is the SDK's own default (the same key reviews come from) and
 * the listing's coordinate comes from the listing, so neither is configuration.
 */
export type EnclavaProviderPin = Omit<EnclavaProviderConfig, "resolveIdentity" | "coordinate" | "releasePubkey">;

type EnclavaEntry = {
  fetch: ProviderFetch;
  prime: (forceRefresh: boolean) => Promise<void>;
  readListing: () => ReturnType<typeof verifyEnclavaListingClaim>;
};

function readListing(manager: ModelManager, origin: string, releasePubkey: string) {
  let announcement: ReturnType<ModelManager["readEnclavaIdentity"]>["announcement"];
  try {
    announcement = manager.readEnclavaIdentity(origin, releasePubkey).announcement;
  } catch (cause) {
    if (isEnclavaPolicyError(cause)) {
      throw new EnclavaProviderPrewriteError("ENCLAVA_POLICY_MISMATCH", `Enclava policy for ${origin}: ${cause.message}`, cause);
    }
    throw new EnclavaProviderPrewriteError("ENCLAVA_IDENTITY_UNAVAILABLE", `Enclava identity is not ready for ${origin}`, cause);
  }
  try {
    return verifyEnclavaListingClaim(announcement, { origin });
  } catch (cause) {
    throw new EnclavaProviderPrewriteError(
      isEnclavaPolicyError(cause) ? "ENCLAVA_POLICY_MISMATCH" : "ENCLAVA_IDENTITY_MISMATCH",
      isEnclavaPolicyError(cause)
        ? `Enclava policy for ${origin}: ${cause.message}`
        : `Enclava listing for ${origin} is not admissible`,
      cause,
    );
  }
}

export type EnclavaPinIdentityCheck =
  | { ok: true; origin: string; listingId: string }
  | { ok: false; origin: string;
      code: "ENCLAVA_IDENTITY_UNAVAILABLE" | "ENCLAVA_IDENTITY_MISMATCH" | "ENCLAVA_POLICY_MISMATCH";
      reason: string };

/**
 * Check that an origin has a stored, review-admitted signed listing with a
 * valid `enclava-node-v1` claim. This is not release verification: which
 * release applies depends on the proof's image digest and SNP measurement, so
 * it is resolved and enforced at the first request. No I/O or appraisal here.
 */
export function checkEnclavaPinListing(
  modelManager: ModelManager, origin: string, releasePubkey: string,
): EnclavaPinIdentityCheck {
  try {
    return { ok: true, origin, listingId: readListing(modelManager, origin, releasePubkey).announcementId };
  } catch (error) {
    const code = isEnclavaPrewriteError(error) && error.code !== "ENCLAVA_CHANNEL_UNVERIFIED"
      ? error.code : "ENCLAVA_IDENTITY_UNAVAILABLE";
    return { ok: false, origin, code, reason: error instanceof Error ? error.message : String(error) };
  }
}

/** @deprecated Name predates digest-based release resolution; use `checkEnclavaPinListing`. */
export const checkEnclavaPinIdentity = checkEnclavaPinListing;

function originFor(baseUrl: string): string | undefined {
  try { return new URL(baseUrl).origin; }
  catch { return undefined; }
}

/**
 * Bind a host-approved origin to the discovery state used for routing.
 *
 * There is nothing else to bind. The release signer is the SDK default and the
 * listing supplies its own coordinate, so a caller names an origin and the
 * client establishes the rest from signed evidence and live proof.
 */
export function createEnclavaTransport({ pins, modelManager, discoveryAdapter, releasePubkey }: {
  pins: readonly EnclavaProviderPin[];
  modelManager: ModelManager;
  discoveryAdapter: DiscoveryAdapter;
  /** Release signer to admit. Defaults to the SDK's Routstr pubkey. */
  releasePubkey?: string;
}): EnclavaTransport {
  if (!Array.isArray(pins)) throw new TypeError("pins must be an array");
  if (!modelManager || !modelManager.usesDiscoveryAdapter(discoveryAdapter)) {
    throw new TypeError("Enclava configuration requires the shared ModelManager with this client's discovery adapter");
  }
  const signer = releasePubkey ?? modelManager.getReleasePubkey();
  const providers = new Map<string, EnclavaEntry>();
  const isRegistered = (origin: string) => discoveryAdapter.getBaseUrlsList().some(base => originFor(base) === origin);
  for (const pin of pins) {
    const { origin } = pin;
    validatePinIdentity(pin);
    if (providers.has(origin)) throw new TypeError(`Duplicate Enclava provider pin: ${origin}`);
    const readListingForPin = () => readListing(modelManager, origin, signer);
    providers.set(origin, {
      fetch: createEnclavaProviderFetch({
        ...pin,
        releasePubkey: signer,
        resolveIdentity: () => modelManager.readEnclavaIdentity(origin, signer),
      }),
      async prime(forceRefresh) {
        await modelManager.primeEnclavaIdentity(origin, signer, forceRefresh);
        readListingForPin();
      },
      readListing: readListingForPin,
    });
    modelManager.trackEnclavaOrigin(origin);
  }
  for (const origin of providers.keys()) {
    if (!isRegistered(origin)) consoleLogger.warn(`Enclava pin ${origin} has no discovered provider yet`);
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
      entry.readListing();
    },
    async prime(forceRefresh) {
      const entries = [...providers.entries()];
      const results = await Promise.allSettled(entries.map(([, entry]) => entry.prime(forceRefresh)));
      return new Map(entries.map(([origin], index) => [origin, results[index]]));
    },
  };
}
