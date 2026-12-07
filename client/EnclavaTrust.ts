export type EnclavaMode = "off" | "auto" | "required" | "exclude";

import type { ProviderFetch } from "./ProviderFetch";

/** Pin lookup, readiness and fetch selection receive canonical URL origins (no path or trailing slash). */
export interface EnclavaTransport {
  pinnedOrigins(): readonly string[];
  isPinned(origin: string): boolean;
  fetch(origin: string, mode: EnclavaMode): ProviderFetch;
  assertReady(origin: string, mode: EnclavaMode, signal?: AbortSignal): Promise<void>;
  prime(force: boolean): Promise<Map<string, PromiseSettledResult<void>>>;
}

/** No options means off; transport alone enables auto. Empty options warn and
 * default to off. Required needs a transport. Auto/exclude without one warn
 * and route normally. Off retains the transport for a later mode switch. */
export interface EnclavaOptions {
  mode?: EnclavaMode;
  transport?: EnclavaTransport;
}

/** @internal Routing eligibility uses configured pins, never provider metadata. */
export function eligibleForMode(mode: EnclavaMode, pinned: boolean): boolean {
  if (mode === "required") return pinned;
  if (mode === "exclude") return !pinned;
  return true;
}
