import { isEnclavaPrewriteError } from "./EnclavaErrors";

/** A nonzero hold replaces the general provider strike for temporary proof outages. */
export function proofBackoffMs(error: unknown, retryAfterMs?: number): number {
  if (!isEnclavaPrewriteError(error)) return 0;
  switch (error.code) {
    case "ENCLAVA_PROOF_NETWORK": return 10_000;
    case "ENCLAVA_PROOF_TIMEOUT": return 15_000;
    case "ENCLAVA_PROOF_HTTP_TRANSIENT":
      return retryAfterMs === undefined ? 15_000 : Math.min(60_000, Math.max(1_000, retryAfterMs));
    default: return 0;
  }
}
