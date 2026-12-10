import { consoleLogger } from "../core/types";
import type { ModelManager } from "../discovery/ModelManager";
import type { DiscoveryAdapter } from "../discovery/interfaces";
import { EnclavaProviderPrewriteError, isEnclavaPrewriteError } from "./EnclavaErrors";
import { verifyEnclavaListingClaim } from "./EnclavaIdentityPolicy";
import { isEnclavaPolicyError, validatePinIdentity } from "./EnclavaRelease";
import type { EnclavaMode, EnclavaTransport } from "./EnclavaTrust";
import { createEnclavaProviderFetch, type EnclavaProviderConfig } from "./NodeEnclavaTransport";
import { createBundledEnclavaAppraiser } from "./EnclavaAttest";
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
export function createEnclavaTransport({ pins, modelManager, discoveryAdapter, releasePubkey, appraiser }: {
  /**
   * Optional per-origin transport overrides. Empty means "every discovered
   * origin that publishes an admitted listing", which is what attested-only
   * routing should mean: the operator signs its own claim, and the team-signed
   * release decides whether the live proof is acceptable.
   */
  pins: readonly EnclavaProviderPin[];
  modelManager: ModelManager;
  discoveryAdapter: DiscoveryAdapter;
  /** Release signer to admit. Defaults to the SDK's Routstr pubkey. */
  releasePubkey?: string;
  /**
   * Appraiser for origins with no per-pin override. Defaults to the verifier
   * bundled with this SDK build, which is what a pin used to carry.
   */
  appraiser?: EnclavaProviderConfig["appraiser"];
}): EnclavaTransport {
  if (!Array.isArray(pins)) throw new TypeError("pins must be an array");
  if (!modelManager || !modelManager.usesDiscoveryAdapter(discoveryAdapter)) {
    throw new TypeError("Enclava configuration requires the shared ModelManager with this client's discovery adapter");
  }
  const signer = releasePubkey ?? modelManager.getReleasePubkey();
  const defaultAppraiser = appraiser ?? (pins.length === 0 ? createBundledEnclavaAppraiser() : undefined);
  const providers = new Map<string, EnclavaEntry>();
  const overrides = new Map<string, EnclavaProviderPin>();
  const isRegistered = (origin: string) => discoveryAdapter.getBaseUrlsList().some(base => originFor(base) === origin);
  for (const pin of pins) {
    const { origin } = pin;
    validatePinIdentity(pin);
    if (overrides.has(origin)) throw new TypeError(`Duplicate Enclava provider pin: ${origin}`);
    overrides.set(origin, pin);
  }
  if (overrides.size === 0) {
    // Nothing pinned: cover every origin that advertises the enclave scheme,
    // discovered or later added. The listing and its proof still decide.
    for (const base of discoveryAdapter.getBaseUrlsList()) {
      const origin = originFor(base);
      if (!origin) continue;
      modelManager.trackEnclavaOrigin(origin);
    }
  }
  const build = (origin: string): EnclavaEntry => {
    const readListingForOrigin = () => readListing(modelManager, origin, signer);
    const override = overrides.get(origin);
    return {
      fetch: createEnclavaProviderFetch({
        ...override,
        origin,
        releasePubkey: signer,
        appraiser: override?.appraiser ?? defaultAppraiser ?? (() => {
          throw new Error("An appraiser is required to route unpinned Enclava origins");
        }),
        resolveIdentity: () => modelManager.readEnclavaIdentity(origin, signer),
      }),
      async prime(forceRefresh) {
        try {
          await modelManager.primeEnclavaIdentity(origin, signer, forceRefresh);
        } catch (cause) {
          // Same mapping as a read miss, so callers see one vocabulary whether
          // the failure happened while loading or after.
          throw new EnclavaProviderPrewriteError(
            isEnclavaPolicyError(cause) ? "ENCLAVA_POLICY_MISMATCH" : "ENCLAVA_IDENTITY_UNAVAILABLE",
            isEnclavaPolicyError(cause)
              ? `Enclava policy for ${origin}: ${cause instanceof Error ? cause.message : String(cause)}`
              : `Enclava identity is not ready for ${origin}`,
            cause,
          );
        }
        readListingForOrigin();
      },
      readListing: readListingForOrigin,
    };
  };
  for (const origin of overrides.keys()) {
    providers.set(origin, build(origin));
    modelManager.trackEnclavaOrigin(origin);
  }
  /** An origin with no override is covered when nothing was configured at all. */
  const entryForOrigin = (origin: string): EnclavaEntry | undefined => {
    const existing = providers.get(origin);
    if (existing) return existing;
    if (overrides.size > 0) return undefined;
    const built = build(origin);
    providers.set(origin, built);
    return built;
  };

  const entryFor = (baseUrl: string) => {
    const origin = originFor(baseUrl);
    return origin === undefined ? undefined : entryForOrigin(origin);
  };
  const usesPins = (mode: EnclavaMode) => mode === "auto" || mode === "required";
  return {
    /**
     * Coverage, not configuration: with no pins every discovered origin is a
     * candidate, and each still has to pass its own appraisal before a byte is
     * written. A pin narrows this; an empty pin list does not mean "nothing".
     */
    pinnedOrigins: () => (overrides.size === 0
      ? discoveryAdapter.getBaseUrlsList().map(originFor).filter((origin): origin is string => origin !== undefined)
      : [...providers.keys()]),
    isPinned: baseUrl => overrides.size === 0 || entryFor(baseUrl) !== undefined,
    fetch(baseUrl, mode) {
      return (usesPins(mode) ? entryFor(baseUrl)?.fetch : undefined) ?? ambientProviderFetch(baseUrl);
    },
    async assertReady(baseUrl, mode, signal) {
      if (!usesPins(mode)) return;
      signal?.throwIfAborted();
      const origin = originFor(baseUrl);
      const entry = origin === undefined ? undefined : entryForOrigin(origin);
      if (!entry || !origin || !isRegistered(origin)) {
        throw new ProviderPrewriteError("No TEE provider discovered for this request");
      }
      try {
        entry.readListing();
      } catch (error) {
        // With no pins nothing was primed at startup, so the first request to
        // an origin loads that origin's own evidence once. A pinned origin
        // keeps its startup behaviour: this only re-primes on a miss.
        if (overrides.size > 0) throw error;
        signal?.throwIfAborted();
        await entry.prime(false);
        signal?.throwIfAborted();
        entry.readListing();
      }
    },
    async prime(forceRefresh) {
      // Unpinned priming is per origin, on demand (`assertReady`); sweeping
      // every discovered origin here would query relays for hundreds of nodes
      // the client may never contact.
      const entries = [...providers.entries()];
      const results = await Promise.allSettled(entries.map(([, entry]) => entry.prime(forceRefresh)));
      return new Map(entries.map(([origin], index) => [origin, results[index]]));
    },
  };
}
