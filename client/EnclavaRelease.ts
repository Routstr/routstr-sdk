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

/**
 * AMD ARKs this client anchors SNP chains to, independent of the release
 * signer. The value is the Genoa ARK SHA-256 already reviewed for this
 * deployment (also a `BUILTIN_AMD_ARK_SHA256_PINS` member in
 * enclava-labs/cap v0.1.22, `crates/enclava-snp/src/lib.rs`). A policy may name
 * any subset of this list, never a root outside it. Rotating to a new AMD root
 * (Milan, Turin, or a future ARK) requires an SDK release: that cost is the
 * point of the pin.
 */
export const ENCLAVA_TRUSTED_AMD_ARK_SHA256: readonly string[] = [
  "4c6598d19c18719c5dfd4a7d335f674e5bfe1d8f800cea2cf270c10d103db2f1",
];

/**
 * SEV-SNP guest policy DEBUG bit. `SNP_GUEST_POLICY_DEBUG_BIT = 1 << 19` in
 * enclava-labs/cap v0.1.22 `crates/enclava-snp/src/lib.rs`; the verifier applies
 * `report.guest_policy & policy.amd.guest_policy_mask ==
 * policy.amd.guest_policy_value` (`crates/enclava-verifier/src/lib.rs`,
 * check `amd.guest_policy`). A policy that leaves bit 19 unmasked, or requires
 * it set, permits a debug-enabled guest and is refused here.
 */
const SNP_GUEST_POLICY_DEBUG_BIT = 1n << 19n;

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
 * JSON text scanning that never reserializes. `JSON.parse` followed by
 * `JSON.stringify` rounds every number through a double, so a policy's u64
 * fields (for example `amd.guest_policy_mask`) would reach the verifier as a
 * different value and be rejected as malformed. The policy is carried as the
 * exact signed text instead, and only string/boolean/array members are read
 * from a parsed copy for validation.
 */
const isSpace = (char: string): boolean => char === " " || char === "\t" || char === "\n" || char === "\r";

function skipSpace(text: string, index: number): number {
  while (index < text.length && isSpace(text[index]!)) index++;
  return index;
}

/** Index just past the string starting at `index` (which must be a quote). */
function scanStringEnd(text: string, index: number): number {
  let i = index + 1;
  while (i < text.length) {
    const char = text[i];
    if (char === "\\") { i += 2; continue; }
    if (char === '"') return i + 1;
    i++;
  }
  throw new EnclavaPolicyError("Enclava release content has an unterminated string");
}

function scanScalarEnd(text: string, index: number): number {
  let i = index;
  while (i < text.length && !/[\s,}\]]/.test(text[i]!)) i++;
  if (i === index) throw new EnclavaPolicyError("Enclava release content is not valid JSON");
  return i;
}

/**
 * Skip one JSON value and return its end index. Every object along the way is
 * checked for repeated member names: a duplicate would let the text validated
 * here differ from the text another JSON parser keeps.
 */
function scanValueEnd(text: string, index: number): number {
  const start = skipSpace(text, index);
  const first = text[start];
  if (first === '"') return scanStringEnd(text, start);
  if (first === "{") {
    const seen = new Set<string>();
    let i = skipSpace(text, start + 1);
    if (text[i] === "}") return i + 1;
    for (;;) {
      i = skipSpace(text, i);
      if (text[i] !== '"') throw new EnclavaPolicyError("Enclava release content is not valid JSON");
      const keyEnd = scanStringEnd(text, i);
      const key = JSON.parse(text.slice(i, keyEnd)) as string;
      if (seen.has(key)) throw new EnclavaPolicyError("Enclava release content repeats a member name");
      seen.add(key);
      i = skipSpace(text, keyEnd);
      if (text[i] !== ":") throw new EnclavaPolicyError("Enclava release content is not valid JSON");
      i = scanValueEnd(text, i + 1);
      i = skipSpace(text, i);
      if (text[i] === ",") { i++; continue; }
      if (text[i] === "}") return i + 1;
      throw new EnclavaPolicyError("Enclava release content is not valid JSON");
    }
  }
  if (first === "[") {
    let i = skipSpace(text, start + 1);
    if (text[i] === "]") return i + 1;
    for (;;) {
      i = scanValueEnd(text, i);
      i = skipSpace(text, i);
      if (text[i] === ",") { i++; continue; }
      if (text[i] === "]") return i + 1;
      throw new EnclavaPolicyError("Enclava release content is not valid JSON");
    }
  }
  if (first === undefined) throw new EnclavaPolicyError("Enclava release content is not valid JSON");
  return scanScalarEnd(text, start);
}

/**
 * Return the exact signed text of one top-level member. Exactly one occurrence
 * is required; the caller validated the event signature, so these bytes are
 * authenticated by the release signer.
 */
function topLevelMemberText(content: string, name: string): string {
  let i = skipSpace(content, 0);
  if (content[i] !== "{") throw new EnclavaPolicyError("Enclava release content must be a JSON object");
  i = skipSpace(content, i + 1);
  const found: string[] = [];
  if (content[i] === "}") {
    i++;
  } else {
    for (;;) {
      i = skipSpace(content, i);
      if (content[i] !== '"') throw new EnclavaPolicyError("Enclava release content is not valid JSON");
      const keyEnd = scanStringEnd(content, i);
      const key = JSON.parse(content.slice(i, keyEnd)) as string;
      i = skipSpace(content, keyEnd);
      if (content[i] !== ":") throw new EnclavaPolicyError("Enclava release content is not valid JSON");
      const valueStart = skipSpace(content, i + 1);
      const valueEnd = scanValueEnd(content, valueStart);
      if (key === name) found.push(content.slice(valueStart, valueEnd));
      i = skipSpace(content, valueEnd);
      if (content[i] === ",") { i++; continue; }
      if (content[i] === "}") { i++; break; }
      throw new EnclavaPolicyError("Enclava release content is not valid JSON");
    }
  }
  if (skipSpace(content, i) !== content.length) {
    throw new EnclavaPolicyError("Enclava release content is not valid JSON");
  }
  if (found.length === 0) throw new EnclavaPolicyError(`Enclava release content has no \`${name}\` member`);
  if (found.length > 1) throw new EnclavaPolicyError(`Enclava release content repeats the \`${name}\` member`);
  return found[0]!;
}

/** Span of one member value in the object starting at `objectStart`. */
function memberSpan(text: string, objectStart: number, name: string): { start: number; end: number } | undefined {
  let i = skipSpace(text, objectStart);
  if (text[i] !== "{") throw new EnclavaPolicyError("Enclava release policy is not a JSON object");
  i = skipSpace(text, i + 1);
  if (text[i] === "}") return undefined;
  for (;;) {
    i = skipSpace(text, i);
    if (text[i] !== '"') throw new EnclavaPolicyError("Enclava release policy is not valid JSON");
    const keyEnd = scanStringEnd(text, i);
    const key = JSON.parse(text.slice(i, keyEnd)) as string;
    i = skipSpace(text, keyEnd);
    if (text[i] !== ":") throw new EnclavaPolicyError("Enclava release policy is not valid JSON");
    const start = skipSpace(text, i + 1);
    const end = scanValueEnd(text, start);
    if (key === name) return { start, end };
    i = skipSpace(text, end);
    if (text[i] === ",") { i++; continue; }
    if (text[i] === "}") return undefined;
    throw new EnclavaPolicyError("Enclava release policy is not valid JSON");
  }
}

/**
 * Read a non-negative integer member as its exact signed digits. The parsed
 * copy cannot be used: values above 2^53 (the guest-policy mask is 2^64-1) are
 * rounded by the JS number type, which would change which bits are tested.
 */
function rawUnsignedMember(text: string, path: readonly string[], label: string): bigint {
  let objectStart = skipSpace(text, 0);
  for (let depth = 0; depth < path.length; depth++) {
    const span = memberSpan(text, objectStart, path[depth]!);
    if (!span) throw new EnclavaPolicyError(`Enclava release policy has no ${label}`);
    if (depth === path.length - 1) {
      const digits = text.slice(span.start, span.end);
      if (!/^(0|[1-9][0-9]*)$/.test(digits)) {
        throw new EnclavaPolicyError(`Enclava release policy ${label} must be a non-negative integer`);
      }
      return BigInt(digits);
    }
    objectStart = span.start;
  }
  throw new EnclavaPolicyError(`Enclava release policy has no ${label}`);
}

/**
 * Accept a policy only if it can bind this exchange to the released image:
 * one image digest matching the release, TLS channel binding, and every
 * baseline check. The digest comparison replaces a local pinned policy: the
 * expectations and the image now travel in the same signed event.
 *
 * `text` is the exact signed JSON text. Only strings, booleans and arrays are
 * read for validation; the text itself is never reserialized.
 */
function parseEnclavaPolicy(text: string, expectedDigest: string): { json: string; requiredChecks: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new EnclavaPolicyError("Enclava release policy must be a JSON object", { cause: error });
  }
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
  // Check names alone only bind the shape of the appraisal. The verifier takes
  // its AMD roots and its guest-policy floor from this policy, so those are
  // pinned here or the signer, not AMD plus this client, sets the hardware bar.
  const amd = policy.amd;
  if (typeof amd !== "object" || amd === null || Array.isArray(amd)) {
    throw new EnclavaPolicyError("Enclava release policy must pin AMD roots");
  }
  const arks = (amd as { trusted_ark_sha256?: unknown }).trusted_ark_sha256;
  if (!Array.isArray(arks) || arks.length === 0 || arks.some(root =>
      typeof root !== "string" || !HEX_ID.test(root) || !ENCLAVA_TRUSTED_AMD_ARK_SHA256.includes(root))) {
    throw new EnclavaPolicyError("Enclava release policy must anchor every trusted AMD root to one this SDK pins");
  }
  const debugBit = SNP_GUEST_POLICY_DEBUG_BIT;
  const policyMask = rawUnsignedMember(text, ["amd", "guest_policy_mask"], "amd.guest_policy_mask");
  const policyValue = rawUnsignedMember(text, ["amd", "guest_policy_value"], "amd.guest_policy_value");
  if ((policyMask & debugBit) !== debugBit || (policyValue & debugBit) !== 0n) {
    throw new EnclavaPolicyError("Enclava release policy must force the SNP DEBUG bit off");
  }
  // The signed text, not a reserialization: numeric members keep their exact
  // precision and policy_sha256 hashes what the signer published.
  return { json: text, requiredChecks: [...checks as string[]] };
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
  // Its exact text is handed on unchanged so u64 members survive the trip.
  const { json, requiredChecks } = parseEnclavaPolicy(topLevelMemberText(event.content, "policy"), record.image_digest);
  return { image: record.image, imageDigest: record.image_digest, policy: json, requiredChecks };
}
