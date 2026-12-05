import { verifyEvent, type NostrEvent } from "applesauce-core/helpers";

const HEX_ID = /^[0-9a-f]{64}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REPOSITORY = /^ghcr\.io\/[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$/;
export const ENCLAVA_RELEASE_KIND = 8428;

/**
 * Checks every client requires regardless of what a release policy asks for.
 * A signed policy may add checks; dropping one of these would let a release
 * silently weaken the appraisal, so the SDK enforces this list itself.
 */
export const ENCLAVA_BASELINE_CHECKS = [
  "binding.challenge_nonce", "binding.target_origin", "binding.tls_leaf_certificate", "binding.report_data",
  "amd.certificate_chain", "amd.report_signature", "amd.vcek_binding", "amd.revocation.freshness",
  "amd.measurement", "amd.tcb", "amd.guest_policy", "artifacts.signatures", "artifacts.relationships",
  "artifacts.descriptor_measurement", "supply_chain.image_policy", "supply_chain.portable_integrity",
  "supply_chain.signatures", "platform.runtime_class", "platform.sidecars", "platform.release", "deployment.identity",
] as const;

/** A release carried a policy the client refuses; distinct from a signer/identity mismatch. */
const POLICY_ERROR_CODE = "ENCLAVA_POLICY_INVALID";

export class EnclavaPolicyError extends TypeError {
  readonly code = POLICY_ERROR_CODE;
}

/** Match by code, not `instanceof`: independently bundled entrypoints carry separate classes. */
export function isEnclavaPolicyError(error: unknown): error is EnclavaPolicyError {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === POLICY_ERROR_CODE;
}

export function assertCanonicalOrigin(origin: string): void {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin) throw new TypeError("Expected a canonical HTTPS origin");
}

export function validatePinIdentity(pin: { origin: string; coordinate: string; releasePubkey: string; imageRepository: string }): void {
  assertCanonicalOrigin(pin.origin);
  if (typeof pin.coordinate !== "string" || !/^38421:[0-9a-f]{64}:.+$/.test(pin.coordinate)) throw new TypeError("Invalid Enclava coordinate");
  if (typeof pin.releasePubkey !== "string" || !HEX_ID.test(pin.releasePubkey)) throw new TypeError("Invalid Enclava releasePubkey");
  if (typeof pin.imageRepository !== "string" || !REPOSITORY.test(pin.imageRepository)) throw new TypeError("Invalid Enclava imageRepository");
}

export interface EnclavaListingClaim {
  readonly coordinate: string;
  readonly announcementId: string;
  readonly origin: string;
  readonly releaseId: string;
}

// Don't reuse nostr-tools' signature verdict cached on a mutable input event.
function verifiedSnapshot(event: NostrEvent): NostrEvent {
  const { id, kind, pubkey, sig, created_at, content, tags } = event;
  if (!HEX_ID.test(id) || !HEX_ID.test(pubkey) || !/^[0-9a-f]{128}$/.test(sig) ||
      !Number.isSafeInteger(created_at) || created_at < 0 || created_at > Date.now() / 1000 + 600 ||
      typeof content !== "string" || !Array.isArray(tags) ||
      tags.some(tag => !Array.isArray(tag) || tag.some(value => typeof value !== "string"))) {
    throw new Error("Malformed Nostr event");
  }
  const snapshot = { id, kind, pubkey, sig, created_at, content, tags: tags.map(tag => [...tag]) };
  if (!verifyEvent(snapshot)) throw new Error("Invalid Nostr event signature");
  return snapshot;
}

export function verifyEnclavaListing(
  announcement: NostrEvent,
  expectedCoordinate: string,
  origin: string,
): EnclavaListingClaim {
  assertCanonicalOrigin(origin);
  const event = verifiedSnapshot(announcement);
  const identifiers = event.tags.filter(tag => tag[0] === "d");
  if (event.kind !== 38421 || identifiers.length !== 1 || !identifiers[0][1] ||
      `38421:${event.pubkey}:${identifiers[0][1]}` !== expectedCoordinate ||
      !event.tags.some(tag => tag[0] === "u" && (tag[1] === origin || tag[1] === `${origin}/`))) {
    throw new Error("Announcement does not match the pinned provider coordinate and origin");
  }
  const claims = event.tags.filter(tag => tag[0] === "attestation" && tag[2] === origin);
  if (claims.length !== 1 || claims[0].length !== 4 || claims[0][1] !== "enclava-tee" || !HEX_ID.test(claims[0][3])) {
    throw new Error("Expected one Enclava release reference for the selected origin");
  }
  return { coordinate: expectedCoordinate, announcementId: event.id, origin, releaseId: claims[0][3] };
}

export interface VerifiedEnclavaRelease {
  readonly image: string;
  readonly imageDigest: string;
  /** The signed policy as JSON text: exactly what an appraiser is given. */
  readonly policy: string;
  /** Checks the signed policy requires; always a superset of the client baseline. */
  readonly requiredChecks: readonly string[];
}

/**
 * Accept a policy only if it can bind this exchange to the released image:
 * one image digest matching the release, TLS channel binding, and every
 * baseline check. The digest comparison replaces a local pinned policy: the
 * expectations and the image now travel in the same signed event.
 */
function parseEnclavaPolicy(raw: unknown, expectedDigest: string): { json: string; requiredChecks: string[] } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new EnclavaPolicyError("Enclava release policy must be an object");
  }
  const policy = raw as Record<string, unknown>;
  if (policy.schema_version !== "enclava-trust-policy-v1") {
    throw new EnclavaPolicyError("Enclava release policy must use schema enclava-trust-policy-v1");
  }
  if ((policy.transport as { require_tls_channel_spki?: unknown } | undefined)?.require_tls_channel_spki !== true) {
    throw new EnclavaPolicyError("Enclava release policy must require TLS channel binding");
  }
  const digests = (policy.target as { image_digests?: unknown } | undefined)?.image_digests;
  if (!Array.isArray(digests) || digests.length !== 1 || typeof digests[0] !== "string" ||
      !DIGEST.test(digests[0]) || digests[0] !== expectedDigest) {
    throw new EnclavaPolicyError("Enclava release policy must name exactly the released image digest");
  }
  const checks = policy.required_checks;
  if (!Array.isArray(checks) || checks.some(check => typeof check !== "string") ||
      ENCLAVA_BASELINE_CHECKS.some(check => !checks.includes(check))) {
    throw new EnclavaPolicyError("Enclava release policy must require every baseline check");
  }
  return { json: JSON.stringify(policy), requiredChecks: [...checks as string[]] };
}

export function verifyEnclavaRelease(
  release: NostrEvent,
  expectedId: string,
  releasePubkey: string,
  imageRepository: string,
): VerifiedEnclavaRelease {
  const event = verifiedSnapshot(release);
  if (event.kind !== ENCLAVA_RELEASE_KIND || event.id !== expectedId || event.pubkey !== releasePubkey || event.tags.length !== 0) {
    throw new Error("Release does not match the referenced kind, ID and pinned signer");
  }
  const record = JSON.parse(event.content);
  if (!record || record.schema !== "routstr.enclava-image-release.v1" || record.scheme !== "enclava-tee" ||
      !REPOSITORY.test(imageRepository) || typeof record.image_digest !== "string" || !DIGEST.test(record.image_digest) ||
      record.image !== `${imageRepository}@${record.image_digest}`) {
    throw new Error("Invalid Enclava image release or unexpected repository");
  }
  // The policy is part of the signed content: its expectations are authenticated
  // by the same release key as the image digest, not read from a local file.
  const { json, requiredChecks } = parseEnclavaPolicy(record.policy, record.image_digest);
  return { image: record.image, imageDigest: record.image_digest, policy: json, requiredChecks };
}
