import type { UsageTrackingEntry } from "./types";

/** Old rows are NULL. A malformed value shouldn't make the rest of the usage row unreadable. */
export function readAttestationMetadata(value: unknown): Pick<UsageTrackingEntry, "attestation"> {
  if (typeof value !== "string") return {};
  try {
    const row: unknown = JSON.parse(value);
    if (!row || typeof row !== "object") return {};
    const { bundle_sha256, policy_sha256, channel_spki_sha256, release_id, listing_id } = row as Record<string, unknown>;
    const isSha256 = (digest: unknown): digest is string =>
      typeof digest === "string" && /^[a-f0-9]{64}$/i.test(digest);
    if (isSha256(bundle_sha256) && isSha256(policy_sha256) && isSha256(channel_spki_sha256)) {
      // Rows written before the authorizing release id existed stay readable.
      return { attestation: { bundle_sha256, policy_sha256, channel_spki_sha256,
        ...(isSha256(listing_id) ? { listing_id } : {}),
        ...(isSha256(release_id) ? { release_id } : {}) } };
    }
  } catch {
    // Invalid persisted JSON has no usable appraisal provenance.
  }
  return {};
}
