export type EnclavaMode = "off" | "auto" | "required";

import type { ProviderFetch } from "./ProviderFetch";

/** Pin lookup, readiness and fetch selection receive canonical URL origins (no path or trailing slash). */
export interface EnclavaTransport {
  /** Origins this transport covers: configured pins, or every origin that publishes an enclave claim. */
  pinnedOrigins(): readonly string[];
  /**
   * Whether this origin may be appraised at all. Never "is it in a config
   * list": a node's identity is the listing it signs, so an unpinned transport
   * answers from the discovered claim.
   */
  isPinned(origin: string): boolean;
  /**
   * Whether a request to this origin must go over the attested dispatch in this
   * mode. This is the decision `fetch` makes, published so callers grade an
   * attempt's outcome with the same answer it was dispatched under. Optional:
   * a transport that does not answer it covers exactly its pinned origins
   * outside `off`.
   */
  requiresAttestation?(origin: string, mode: EnclavaMode): boolean;
  fetch(origin: string, mode: EnclavaMode): ProviderFetch;
  assertReady(origin: string, mode: EnclavaMode, signal?: AbortSignal): Promise<void>;
  prime(force: boolean): Promise<Map<string, PromiseSettledResult<void>>>;
}

/** No options means off; transport alone enables auto. Empty options warn and
 * default to off. Required needs a transport. Off retains the transport for a
 * later mode switch. */
export interface EnclavaOptions {
  mode?: EnclavaMode;
  transport?: EnclavaTransport;
}

/**
 * @internal Routing eligibility for one origin. `claims` is what discovery
 * says about it (does it publish an enclave claim), never provider metadata and
 * never operator approval: `required` admits every claiming origin and lets the
 * live appraisal decide, while `auto` and `off` restrict nothing.
 */
export function eligibleForMode(mode: EnclavaMode, claims: boolean): boolean {
  if (mode === "required") return claims;
  return true;
}
