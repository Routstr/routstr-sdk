import type { NostrEvent } from "applesauce-core/helpers";
import { EnclavaPolicyError, verifyEnclavaListing, verifyEnclavaRelease } from "./EnclavaRelease";
import { buildEnclavaVerifierPolicy, ENCLAVA_PLATFORM_REQUIRED_CHECKS, parseEnclavaReleasePlatform } from "./EnclavaPlatformPolicy";

/** Identical preflight for local readiness and admission on the actual paid socket. */
export function verifyEnclavaIdentityPolicy(
  events: { announcement: NostrEvent; release: NostrEvent },
  pin: { coordinate: string; origin: string; releasePubkey: string; imageRepository: string },
) {
  const claim = verifyEnclavaListing(events.announcement, pin.coordinate, pin.origin);
  const { imageDigest, platform } = verifyEnclavaRelease(events.release, claim.releaseId, pin.releasePubkey, pin.imageRepository);
  let policy: string;
  try {
    policy = buildEnclavaVerifierPolicy({ origin: claim.origin, organizationId: claim.organizationId, applicationId: claim.applicationId,
      orgKeyringSha256: claim.orgKeyringSha256, imageDigest, platform: parseEnclavaReleasePlatform(platform) });
  } catch (cause) {
    throw new EnclavaPolicyError("Invalid signed Enclava platform profile", { cause });
  }
  return { claim, imageDigest, policy, required: new Set<string>([...ENCLAVA_PLATFORM_REQUIRED_CHECKS, "transport.tls_channel_spki"]) };
}
