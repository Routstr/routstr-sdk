import { hasBrand, markError, matchesError } from "../core/errorBrand";

import { ProviderPrewriteError } from "./ProviderFetch";
import type { EnclavaMode } from "./EnclavaTrust";

export class EnclavaProviderPrewriteError extends ProviderPrewriteError {
  constructor(
    readonly code: "ENCLAVA_PROOF_TIMEOUT" | "ENCLAVA_PROOF_NETWORK" | "ENCLAVA_PROOF_HTTP" |
      "ENCLAVA_PROOF_HTTP_TRANSIENT" | "ENCLAVA_PROOF_MALFORMED" | "ENCLAVA_PROOF_UNAVAILABLE" |
      "ENCLAVA_IDENTITY_UNAVAILABLE" | "ENCLAVA_IDENTITY_MISMATCH" |
      "ENCLAVA_POLICY_MISMATCH" | "ENCLAVA_CHANNEL_UNVERIFIED" | "ENCLAVA_RELEASE_UNAUTHORIZABLE",
    message: string,
    cause?: unknown,
  ) {
    super(message, { cause });
    markError(this, "EnclavaProviderPrewriteError");
    this.name = "EnclavaProviderPrewriteError";
  }
}

/** Only a temporary proof-service outage can skip the provider-wide strike. */
export function isTransientProofFailure(error: unknown): boolean {
  return isEnclavaPrewriteError(error) && (error.code === "ENCLAVA_PROOF_TIMEOUT" ||
    error.code === "ENCLAVA_PROOF_NETWORK" || error.code === "ENCLAVA_PROOF_HTTP_TRANSIENT");
}

export type EnclavaNotEligibleReason = "no-eligible-provider" | "no-enclave-claim";

export class EnclavaNotEligibleError extends Error {
  constructor(readonly mode: EnclavaMode, readonly reason: EnclavaNotEligibleReason, readonly baseUrl?: string) {
    super(`Enclava mode ${mode}: ${reason}${baseUrl ? ` (${baseUrl})` : ""}`);
    markError(this, "EnclavaNotEligibleError");
    this.name = "EnclavaNotEligibleError";
  }
}

/** Check this narrower predicate before isProviderPrewriteError when mapping appraisal failures. */
export function isEnclavaPrewriteError(error: unknown): error is EnclavaProviderPrewriteError {
  return hasBrand(error, "EnclavaProviderPrewriteError");
}

export function isEnclavaNotEligibleError(error: unknown): error is EnclavaNotEligibleError {
  return matchesError(error, "EnclavaNotEligibleError");
}
