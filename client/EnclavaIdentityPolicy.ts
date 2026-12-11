import type { NostrEvent } from "applesauce-core/helpers";
import { enclavaCoordinateOf, EnclavaPolicyError, verifyEnclavaListing, type EnclavaListingClaim } from "./EnclavaRelease";
import { buildEnclavaVerifierPolicy, ENCLAVA_PLATFORM_REQUIRED_CHECKS, parseEnclavaReleasePlatform } from "./EnclavaPlatformPolicy";

/** Store state an admission decision is derived from; nothing here is fetched. */
export interface EnclavaIdentityEvents {
  readonly announcement: NostrEvent;
  readonly releases: readonly NostrEvent[];
}

/**
 * Validate the signed listing for one origin. Performs no I/O.
 *
 * The coordinate is derived from the announcement itself, so the binding under
 * test is the node's own signature over author + d + origin, not a value the
 * client was configured with.
 */
export function verifyEnclavaListingClaim(
  announcement: NostrEvent,
  pin: { origin: string },
): EnclavaListingClaim {
  return verifyEnclavaListing(announcement, enclavaCoordinateOf(announcement), pin.origin);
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
