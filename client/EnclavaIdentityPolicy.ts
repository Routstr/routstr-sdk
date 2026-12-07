import type { NostrEvent } from "applesauce-core/helpers";
import { EnclavaPolicyError, verifyEnclavaListing, type EnclavaListingClaim } from "./EnclavaRelease";
import { buildEnclavaVerifierPolicy, ENCLAVA_PLATFORM_REQUIRED_CHECKS, parseEnclavaReleasePlatform } from "./EnclavaPlatformPolicy";

/** Store state an admission decision is derived from; nothing here is fetched. */
export interface EnclavaIdentityEvents {
  readonly announcement: NostrEvent;
  readonly releases: readonly NostrEvent[];
}

/** Validate the signed listing for one pin. Performs no I/O. */
export function verifyEnclavaListingClaim(
  announcement: NostrEvent,
  pin: { coordinate: string; origin: string },
): EnclavaListingClaim {
  return verifyEnclavaListing(announcement, pin.coordinate, pin.origin);
}

/**
 * Compose the verifier policy for the digest the enclave attested, under the
 * release resolved for it. The listing supplies only the node's org/app/keyring
 * claim; expectations come from the team-signed release and SDK constants.
 */
export function buildEnclavaPolicyForDigest(
  claim: EnclavaListingClaim,
  imageDigest: string,
  platform: unknown,
): { policy: string; required: Set<string> } {
  let policy: string;
  try {
    policy = buildEnclavaVerifierPolicy({ origin: claim.origin, organizationId: claim.organizationId,
      applicationId: claim.applicationId, orgKeyringSha256: claim.orgKeyringSha256,
      imageDigest, platform: parseEnclavaReleasePlatform(platform) });
  } catch (cause) {
    throw new EnclavaPolicyError("Invalid signed Enclava platform profile", { cause });
  }
  return { policy, required: new Set<string>([...ENCLAVA_PLATFORM_REQUIRED_CHECKS, "transport.tls_channel_spki"]) };
}
