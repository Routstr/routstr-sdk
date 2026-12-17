export type EnclavaMode = "off" | "auto" | "required";

import type { ProviderFetch } from "./ProviderFetch";

/** Coverage, readiness and fetch selection receive canonical URL origins (no path or trailing slash). */
export interface EnclavaTransport {
  /**
   * Origins this transport covers: an explicit pin list if one was given, or
   * every origin that publishes an enclave claim. Pins are optional narrowing,
   * never the source of a node's identity.
   */
  pinnedOrigins(): readonly string[];
  /**
   * Whether this origin may be appraised at all. Never "is it in a config
   * list": a node's identity is the listing it signs, so a transport with no
   * pin list answers from the discovered claim.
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
  /**
   * Dispatch for wallet and recovery traffic (balance reads, top-ups, refunds,
   * Lightning funding). Optional: when absent callers fall back to `fetch`.
   *
   * A claiming origin is still attested in `auto` and `required`, but its
   * signed listing and live appraisal decide admission: a missing review label
   * must not strand an existing balance. Review labels govern which nodes may
   * be routed to, not whether money can be recovered.
   */
  fetchWallet?(origin: string, mode: EnclavaMode): ProviderFetch;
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
