import { consoleLogger } from "../core/types";
import type { EnclavaAdmissionPolicy, ModelManager } from "../discovery/ModelManager";
import { isEnclavaIdentityUnconfirmed } from "../discovery/ModelManager";
import type { DiscoveryAdapter } from "../discovery/interfaces";
import { EnclavaProviderPrewriteError, isEnclavaPrewriteError } from "./EnclavaErrors";
import { verifyEnclavaListingClaim } from "./EnclavaIdentityPolicy";
import { isEnclavaPolicyError, validatePinIdentity } from "./EnclavaRelease";
import type { EnclavaMode, EnclavaTransport } from "./EnclavaTrust";
import { createOriginFetch, type ProofHolds, type EnclavaProviderConfig } from "./NodeEnclavaTransport";
import { createBundledEnclavaAppraiser } from "./EnclavaAttest";
import { ambientProviderFetch, ProviderPrewriteError, type ProviderFetch } from "./ProviderFetch";

/**
 * An optional narrowing entry: "this origin, with these transport budgets".
 * The release signer is the SDK's own default (the same key reviews come from)
 * and the listing's coordinate comes from the listing, so neither is
 * configuration. The candidate resolvers are deliberately not part of a pin:
 * identity comes from discovery, and a pin must never be able to substitute a
 * different listing for what the manager reads.
 */
export type EnclavaProviderPin = Omit<
  EnclavaProviderConfig, "resolveIdentity" | "resolveIdentities" | "releasePubkey" | "appraiser"
> & { appraiser?: EnclavaProviderConfig["appraiser"] };

/** A read the relays left unanswered, as opposed to an answer we do not like. */
const isUnconfirmedIdentityFailure = (error: unknown): boolean =>
  isEnclavaPrewriteError(error) && error.code === "ENCLAVA_IDENTITY_UNCONFIRMED";

type EnclavaEntry = {
  fetch: ProviderFetch;
  prime: (forceRefresh: boolean) => Promise<void>;
  readListing: () => ReturnType<typeof verifyEnclavaListingClaim>;
};

/**
 * One vocabulary for every failed identity read, whether it happened while
 * loading evidence or after it.
 *
 * `ENCLAVA_IDENTITY_UNCONFIRMED` is the retryable one: the relays did not answer
 * this pass, so the stored listing is unknown rather than absent. Everything
 * else keeps the codes callers already switch on, because a withdrawal, a
 * policy rejection and a malformed listing are answers, not misses.
 */
function identityFailure(cause: unknown, origin: string): EnclavaProviderPrewriteError {
  if (isEnclavaPolicyError(cause)) {
    return new EnclavaProviderPrewriteError(
      "ENCLAVA_POLICY_MISMATCH",
      `Enclava policy for ${origin}: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    );
  }
  // The refusal reason rides in the message: the wrapper is what operators and
  // bug reports see, and "not ready" alone cannot tell a mute relay from a
  // withdrawn deployment.
  const reason = cause instanceof Error && cause.message ? `: ${cause.message}` : "";
  return new EnclavaProviderPrewriteError(
    isEnclavaIdentityUnconfirmed(cause) ? "ENCLAVA_IDENTITY_UNCONFIRMED" : "ENCLAVA_IDENTITY_UNAVAILABLE",
    `Enclava identity is not ready for ${origin}${reason}`,
    cause,
  );
}

function readListing(
  manager: ModelManager, origin: string, releasePubkey: string, policy: EnclavaAdmissionPolicy,
) {
  let announcement: ReturnType<ModelManager["readEnclavaIdentity"]>["announcement"];
  try {
    announcement = manager.readEnclavaIdentity(origin, releasePubkey, policy).announcement;
  } catch (cause) {
    throw identityFailure(cause, origin);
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
 * Check that an origin has a stored, admitted signed listing with a valid
 * `enclava-node-v1` claim. Admission is by the signed claim, not by a review
 * label, so this asks the `attested` policy the transport uses. This is not
 * release verification: which release applies depends on the proof's image
 * digest and SNP measurement, so it is resolved and enforced at the first
 * request. No I/O or appraisal here.
 */
export function checkEnclavaPinListing(
  modelManager: ModelManager, origin: string, releasePubkey: string,
  policy: EnclavaAdmissionPolicy = "attested",
): EnclavaPinIdentityCheck {
  try {
    return { ok: true, origin, listingId: readListing(modelManager, origin, releasePubkey, policy).announcementId };
  } catch (error) {
    // Listing checks never raise the release-authorization code; the identity
    // vocabulary here is the narrower one callers switch on.
    const code = isEnclavaPrewriteError(error) &&
        (error.code === "ENCLAVA_IDENTITY_MISMATCH" || error.code === "ENCLAVA_POLICY_MISMATCH")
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
 * Canonical HTTPS origin, or undefined. Appraisal is TLS-bound, so an `http:`
 * provider (onion, loopback dev node) can never be appraised; it must not stop
 * the transport from covering the origins that can.
 */
function attestableOriginOf(baseUrl: string): string | undefined {
  const origin = originFor(baseUrl);
  if (!origin) return undefined;
  try {
    const url = new URL(origin);
    return url.protocol === "https:" && url.origin === origin ? origin : undefined;
  } catch { return undefined; }
}

/** A dispatch that refuses before any byte is written. */
function refuseDispatch(message: string): ProviderFetch {
  return async () => { throw new ProviderPrewriteError(message); };
}

/**
 * Bind a host-approved origin to the discovery state used for routing.
 *
 * There is nothing else to bind. The release signer is the SDK default and the
 * listing supplies its own coordinate, so a caller names an origin and the
 * client establishes the rest from signed evidence and live proof.
 */
export function createEnclavaTransport({ pins = [], modelManager, discoveryAdapter, releasePubkey, appraiser, ca }: {
  /**
   * Optional narrowing list: per-origin transport budgets. Omitted (or empty)
   * means "every origin discovery admits", which is what attested-only routing
   * should mean: the operator signs its own claim, and the team-signed release
   * decides whether the live proof is acceptable. A pin never narrows trust.
   */
  pins?: readonly EnclavaProviderPin[];
  modelManager: ModelManager;
  discoveryAdapter: DiscoveryAdapter;
  /** Release signer to admit. Defaults to the SDK's Routstr pubkey. */
  releasePubkey?: string;
  /**
   * Appraiser for every origin without a per-pin override. Defaults to the
   * verifier bundled with this SDK build.
   */
  appraiser?: EnclavaProviderConfig["appraiser"];
  /**
   * Trust anchor for every origin without a per-pin override. Loopback and
   * private enclaves have no public chain to validate against, so an unpinned
   * deployment that must reach them supplies its CA here rather than by
   * pinning each origin just to carry one.
   */
  ca?: EnclavaProviderConfig["ca"];
}): EnclavaTransport {
  if (!Array.isArray(pins)) throw new TypeError("pins must be an array");
  if (!modelManager || !modelManager.usesDiscoveryAdapter(discoveryAdapter)) {
    throw new TypeError("Enclava configuration requires the shared ModelManager with this client's discovery adapter");
  }
  const signer = releasePubkey ?? modelManager.getReleasePubkey();
  const proofHolds: ProofHolds = new Map();
  const defaultAppraiser = appraiser ?? createBundledEnclavaAppraiser();
  /**
   * The one admission policy for an enclave origin, in every active mode.
   *
   * Review labels decide whether a node belongs in the ordinary provider list;
   * an origin that publishes an enclave claim is admitted by its signed listing
   * and its live appraisal instead. A missing review label is not a refusal in
   * `auto` or `required`, so neither wallet traffic nor inference can be
   * stranded on a node that proves itself.
   */
  const ADMISSION: EnclavaAdmissionPolicy = "attested";
  /** One entry per origin: admission no longer varies by mode. */
  const providers = new Map<string, EnclavaEntry>();
  const overrides = new Map<string, EnclavaProviderPin>();
  // Cold priming is once per origin per transport, tracked here rather than
  // inferred from the store. Inferring it from "the signer has some release"
  // is what let a legacy v1-only store skip the one prime that would fetch the
  // v2 release. Origin, not policy: both policies load the same evidence.
  const primedOrigins = new Set<string>();
  const primingOrigins = new Map<string, Promise<void>>();
  const primeOnce = (origin: string, entry: EnclavaEntry): Promise<void> => {
    // Concurrent requests to a cold origin share one prime. Without this, the
    // first burst would issue the same relay queries several times over.
    const inFlight = primingOrigins.get(origin);
    if (inFlight) return inFlight;
    const attempt = entry.prime(false)
      .then(() => { primedOrigins.add(origin); })
      .finally(() => { primingOrigins.delete(origin); });
    primingOrigins.set(origin, attempt);
    return attempt;
  };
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
    // Registration is per *attestable* origin: a mixed directory that also
    // lists an `http:` provider must not fail the whole transport.
    for (const base of discoveryAdapter.getBaseUrlsList()) {
      const origin = attestableOriginOf(base);
      if (!origin) continue;
      modelManager.trackEnclavaOrigin(origin);
    }
  }
  const build = (origin: string): EnclavaEntry => {
    const readListingForOrigin = () => readListing(modelManager, origin, signer, ADMISSION);
    const override = overrides.get(origin);
    return {
      fetch: createOriginFetch({
        ...(override ?? (ca === undefined ? {} : { ca })),
        origin,
        releasePubkey: signer,
        appraiser: override?.appraiser ?? defaultAppraiser ?? (() => {
          throw new Error("An appraiser is required to route Enclava origins");
        }),
        // Both resolvers are manager-owned and assigned after the spread: a
        // pin carries transport budgets, never the listing a node is admitted
        // by. An override here could substitute candidates for what discovery
        // policy actually admitted.
        resolveIdentity: () => modelManager.readEnclavaIdentity(origin, signer, ADMISSION),
        resolveIdentities: () => modelManager.readEnclavaCandidates(origin, signer, ADMISSION)
          .map(candidate => ({ announcement: candidate.announcement, releases: candidate.releases })),
      }, proofHolds),
      async prime(forceRefresh) {
        try {
          await modelManager.primeEnclavaIdentity(origin, signer, forceRefresh, ADMISSION);
        } catch (cause) {
          // Same mapping as a read miss, so callers see one vocabulary whether
          // the failure happened while loading or after.
          throw identityFailure(cause, origin);
        }
        readListingForOrigin();
      },
      readListing: readListingForOrigin,
    };
  };
  for (const origin of overrides.keys()) modelManager.trackEnclavaOrigin(origin);
  /** An origin with no override is covered when nothing was configured at all. */
  const entryForOrigin = (origin: string): EnclavaEntry | undefined => {
    const existing = providers.get(origin);
    if (existing) return existing;
    if (overrides.size > 0 && !overrides.has(origin)) return undefined;
    const built = build(origin);
    providers.set(origin, built);
    return built;
  };

  // A configured origin is covered before it is ever contacted: priming and a
  // readiness check must be able to reach it without a request first.
  for (const origin of overrides.keys()) entryForOrigin(origin);
  /** Does this origin publish a listing claiming the enclave scheme? */
  const claimed = (origin: string): boolean => {
    if (overrides.has(origin)) return true;
    return modelManager.enclavaClaimedOrigins().has(origin);
  };
  const usesPins = (mode: EnclavaMode) => mode === "auto" || mode === "required";
  /**
   * The one coverage decision: does this transport own this origin at all?
   *
   * Admission, readiness and dispatch must agree, or a caller is told a node
   * will be appraised and then gets ambient HTTPS (or the reverse). A pin list
   * narrows coverage to the listed origins; without one, coverage is exactly
   * the origins that publish an enclave claim. Never "everything": a plain
   * provider is not an enclave merely because no pins were configured.
   */
  const covers = (origin: string | undefined): origin is string =>
    origin !== undefined && (overrides.size > 0 ? overrides.has(origin) : claimed(origin));
  return {
    /**
     * Coverage, not configuration: every origin that publishes an enclave claim
     * is a candidate, and each still has to pass its own appraisal before a
     * byte is written. A pin narrows this list; an empty pin list does not mean
     * "nothing", and it never means "everything either".
     */
    pinnedOrigins: () => (overrides.size === 0
      ? discoveryAdapter.getBaseUrlsList().map(originFor)
        .filter((origin): origin is string => origin !== undefined && claimed(origin))
      : [...overrides.keys()]),
    isPinned: baseUrl => covers(originFor(baseUrl)),
    requiresAttestation: (baseUrl, mode) => usesPins(mode) && covers(originFor(baseUrl)),
    fetch(baseUrl, mode) {
      if (!usesPins(mode)) return ambientProviderFetch(baseUrl);
      const origin = originFor(baseUrl);
      const covered = covers(origin);
      const entry = covered ? entryForOrigin(origin) : undefined;
      if (entry) return entry.fetch;
      // Uncovered. A *claiming* origin that this transport does not cover (a pin
      // list that excludes it, an attestable-origin mismatch) must never fall
      // back to plain HTTPS: the node advertises an enclave, so the only honest
      // answers are "attested" or "refused". Wallet and refund calls dispatch
      // through here without the routing guard, so this is the last place that
      // can keep a claimant attested.
      if (claimed(origin ?? "") && mode === "required") {
        return refuseDispatch(`No attested transport covers ${baseUrl} under required mode`);
      }
      // An ordinary origin is not an enclave. `auto` routes it normally, and so
      // do wallet and refund operations in every mode: the mode governs which
      // nodes may serve inference, not whether an existing balance can be
      // recovered from a node that does not attest.
      return ambientProviderFetch(baseUrl);
    },
    async assertReady(baseUrl, mode, signal) {
      if (!usesPins(mode)) return;
      signal?.throwIfAborted();
      const origin = originFor(baseUrl);
      // An origin this transport does not cover is not an enclave. `auto`
      // routes it normally rather than appraising it; `required` refuses it.
      // Neither appraises a node just because it is reachable.
      if (!covers(origin)) {
        if (mode === "auto") return;
        throw new ProviderPrewriteError("No TEE provider discovered for this request");
      }
      const entry = entryForOrigin(origin);
      if (!entry || !isRegistered(origin)) {
        throw new ProviderPrewriteError("No TEE provider discovered for this request");
      }
      // Readiness is the admitted listing; release resolution stays a request
      // time decision (readiness knows no digest). What must not happen is a
      // cold start that never loads the signer's releases: bootstrap can
      // populate listings and reviews without any kind-8428, and a listing
      // alone then fails appraisal for want of a matching release. So every
      // origin is primed once, on its first request. A store that already
      // holds *a* release is not evidence that priming ran: only a v2 record
      // can authorize a proof, and a v1-only store used to satisfy that check
      // and suppress the prime for good.
      if (overrides.size > 0) {
        entry.readListing();
        return;
      }
      // Readiness is per pass, not per process. Priming once is what keeps the
      // first request from loading evidence on every call, but the latch must
      // not outlive the evidence: a background prime that failed after this
      // origin was primed leaves its stored listing unconfirmed, and a latch
      // that never releases turns one unanswered relay pass into a refusal that
      // lasts until the next background pass happens to succeed. So a latched
      // origin that reads as unconfirmed re-primes here, once, and the retry
      // cannot loop because `alreadyPrimed` records the latch we consumed.
      const alreadyPrimed = primedOrigins.has(origin);
      if (!alreadyPrimed) {
        signal?.throwIfAborted();
        await primeOnce(origin, entry);
        signal?.throwIfAborted();
      }
      try {
        entry.readListing();
      } catch (error) {
        if (!alreadyPrimed || !isUnconfirmedIdentityFailure(error)) throw error;
        primedOrigins.delete(origin);
        signal?.throwIfAborted();
        await primeOnce(origin, entry);
        signal?.throwIfAborted();
        entry.readListing();
      }
      // One prime is all this transport does. If the store still holds no
      // release that could authorize any proof, name that here, before a
      // byte is written, instead of letting the proof fail later with "no
      // signed release matches the attested digest", which blames the image.
      if (!modelManager.hasAuthorizableEnclavaRelease(signer)) {
        throw new EnclavaProviderPrewriteError("ENCLAVA_RELEASE_UNAUTHORIZABLE",
          `No routstr.enclava-image-release.v2 signed by ${signer} could be loaded; ` +
          "legacy, expired or malformed kind-8428 records cannot authorize a proof");
      }
    },
    async prime(forceRefresh) {
      // Unpinned priming is per origin, on demand (`assertReady`); sweeping
      // every discovered origin here would query relays for hundreds of nodes
      // the client may never contact. Primed entries are exactly the origins
      // this client already contacted (or pinned explicitly).
      const entries = [...providers.entries()];
      const results = await Promise.allSettled(entries.map(([, entry]) =>
        entry.prime(forceRefresh)));
      // A successful prime here *is* the cold prime for that origin, so the
      // first request after it must not repeat the relay work.
      results.forEach((result, index) => {
        if (result.status === "fulfilled") primedOrigins.add(entries[index]![0]);
      });
      return new Map(entries.map(([origin], index) => [origin, results[index]]));
    },
  };
}
