import { verifyEvent, type NostrEvent } from "applesauce-core/helpers";
import { parseEnclavaReleasePlatform, type EnclavaReleasePlatform } from "./EnclavaPlatformPolicy";

const HEX_ID = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REPOSITORY = /^ghcr\.io\/[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$/;
export const ENCLAVA_RELEASE_KIND = 8428;

const POLICY_ERROR_CODE = "ENCLAVA_POLICY_INVALID";

export class EnclavaPolicyError extends TypeError {
  readonly code: string = POLICY_ERROR_CODE;
}

/** Match by code, not `instanceof`: independently bundled entrypoints carry separate classes. */
export function isEnclavaPolicyError(error: unknown): error is EnclavaPolicyError {
  const code = (error as { code?: unknown } | null)?.code;
  return code === POLICY_ERROR_CODE || code === ENCLAVA_RELEASE_NOT_FOUND ||
    code === ENCLAVA_RELEASE_UNAUTHORIZABLE;
}

/**
 * A 38421's address is inside the event: author plus the single `d` tag. The
 * client derives it instead of being told, so no operator restates a value the
 * node already signs.
 */
/** Replaceable address of a 38421: author plus its `d` tag, without a kind prefix. */
export function enclavaAddressOf(event: NostrEvent): string {
  const identifiers = event.tags.filter(tag => tag[0] === "d");
  return `${event.pubkey}:${identifiers.length === 1 ? identifiers[0][1] ?? "" : ""}`;
}

/**
 * The replaceable address a store groups a 38421 under: author plus the
 * *first* `d` tag, matching NIP-01 and `getReplaceableIdentifier`.
 *
 * Storage identity and listing validity are different questions. A newer
 * version with a malformed shape still supersedes the older one — that is what
 * makes a bad update take effect instead of being silently ignored — so groups,
 * pruning and exact fetches key on this, while the strict single-`d` rule lives
 * in {@link enclavaCoordinateOf} and is applied to the winning version.
 */
export function enclavaStorageAddressOf(event: NostrEvent): string {
  return `${event.pubkey}:${event.tags.find(tag => tag[0] === "d")?.[1] ?? ""}`;
}

/**
 * Whether a listing's newest version still claims this origin. A replaceable
 * listing may withdraw by dropping the tags entirely; that version supersedes
 * the earlier one and is not an admission.
 */
export function enclavaListingClaims(event: NostrEvent, origin: string): boolean {
  if (event.kind !== 38421) return false;
  const advertises = event.tags.some(tag => tag[0] === "u" && (tag[1] === origin || tag[1] === `${origin}/`));
  return advertises &&
    event.tags.some(tag => tag[0] === "attestation" && tag[1] === "enclava-tee" && tag[2] === origin);
}

export function enclavaCoordinateOf(event: NostrEvent): string {
  const identifiers = event.tags.filter(tag => tag[0] === "d");
  if (identifiers.length !== 1 || !identifiers[0][1]) throw new Error("Expected exactly one d tag on a 38421 listing");
  return `38421:${event.pubkey}:${identifiers[0][1]}`;
}

export function assertCanonicalOrigin(origin: string): void {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin) throw new TypeError("Expected a canonical HTTPS origin");
}

export function validatePinIdentity(pin: { origin: string }): void {
  assertCanonicalOrigin(pin.origin);
}

/**
 * The signed record names its own image. Consumers no longer supply a
 * repository to compare against: `image` must be a single qualified
 * `repo@sha256:…` reference whose digest equals `image_digest`, so the two
 * fields cannot disagree inside one signature.
 */
function imageOfRecord(image: unknown, imageDigest: unknown): string {
  if (typeof imageDigest !== "string" || !DIGEST.test(imageDigest)) {
    throw new EnclavaPolicyError("The signed release has no lowercase sha256 image_digest");
  }
  if (typeof image !== "string" || image.length > 512) {
    throw new EnclavaPolicyError("The signed release has no image reference");
  }
  const at = image.lastIndexOf("@");
  if (at < 0 || !REPOSITORY.test(image.slice(0, at)) || image.slice(at + 1) !== imageDigest) {
    throw new EnclavaPolicyError("The signed release image must be repo@image_digest");
  }
  return image;
}

export interface EnclavaListingClaim {
  readonly coordinate: string;
  readonly announcementId: string;
  readonly organizationId: string;
  readonly applicationId: string;
  readonly orgKeyringSha256: string;
  readonly origin: string;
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
  // A listing names the enclave scheme and origin only. It does not name a
  // release: the client resolves one from the image digest and hardware measurement in its proof.
  const claims = event.tags.filter(tag => tag[0] === "attestation" && tag[2] === origin);
  if (claims.length !== 1 || claims[0].length !== 3 || claims[0][1] !== "enclava-tee") {
    const legacy = claims.some(tag => tag.length !== 3);
    throw new Error(legacy
      ? `Legacy 4-element attestation tag is not accepted for ${origin}; use ["attestation","enclava-tee",origin]`
      : `Expected exactly one ["attestation","enclava-tee",origin] tag for ${origin}`);
  }
  // This is the operator's statement about its node, not an endorsement of
  // the tenant by the release signer. Only use the selected origin's tuple.
  const tuples = event.tags.filter(tag => tag[0] === "enclava-node-v1" && tag[1] === origin);
  if (tuples.length !== 1 || tuples[0].length !== 5) {
    throw new EnclavaPolicyError(`Expected exactly one 5-element enclava-node-v1 tag for ${origin}`);
  }
  const [, , organizationId, applicationId, orgKeyringSha256] = tuples[0];
  if (!UUID.test(organizationId) || !UUID.test(applicationId) || !HEX_ID.test(orgKeyringSha256)) {
    throw new EnclavaPolicyError("enclava-node-v1 requires canonical lowercase org/app UUIDs and a lowercase SHA-256 keyring fingerprint");
  }
  return { coordinate: expectedCoordinate, announcementId: event.id, origin,
    organizationId, applicationId, orgKeyringSha256 };
}

// The v2 wire object contains only strings and objects, apart from
// the optional UNIX expiry. Reject duplicate decoded keys and validate numeric
// tokens before they can be rounded by JS (e.g. 1790000000.00000000001).
function strictReleaseRecord(content: string): Record<string, unknown> {
  const invalid = () => new EnclavaPolicyError("Malformed or ambiguous kind-8428 release JSON");
  if (content.length > 65536) throw invalid();
  let value: unknown;
  try { value = JSON.parse(content); } catch { throw invalid(); }
  if (typeof value !== "object" || !value || Array.isArray(value)) throw invalid();
  // JSON.parse has checked the grammar. Strings are single tokens, including
  // escaped quotes. Track each object's keys regardless of how they are escaped.
  const tokens = content.match(/"(?:[^"\\]|\\.)*"|[^\s{}\[\],:"]+|[{}\[\],:]/g)!;
  const scopes: (Set<string> | null)[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "{") scopes.push(new Set());
    else if (token === "[") scopes.push(null);
    else if (token === "}" || token === "]") scopes.pop();
    else if (tokens[i + 1] === ":") {
      const key = JSON.parse(token) as string;
      const keys = scopes.at(-1)!;
      if (keys.has(key)) throw invalid();
      keys.add(key);
      if (scopes.length === 1 && key === "not_after" && !/^(?:0|[1-9][0-9]*)$/.test(tokens[i + 2])) {
        throw new EnclavaPolicyError("not_after must be integer Unix seconds");
      }
    }
  }
  return value as Record<string, unknown>;
}

export function verifyEnclavaRelease(
  release: NostrEvent, expectedId: string, releasePubkey: string,
  now: () => number = Date.now,
) {
  const event = verifiedSnapshot(release);
  if (event.kind !== ENCLAVA_RELEASE_KIND || event.id !== expectedId || event.pubkey !== releasePubkey || event.tags.length !== 0) {
    throw new Error("Release does not match the referenced kind, ID and release signer");
  }
  const record = strictReleaseRecord(event.content);
  if (record.schema !== "routstr.enclava-image-release.v2" || record.scheme !== "enclava-tee") {
    throw new EnclavaPolicyError("Expected a team-signed routstr.enclava-image-release.v2 with a portable platform profile");
  }
  const required = ["schema", "scheme", "image", "image_digest", "platform"];
  if (!required.every(key => Object.hasOwn(record, key))) throw new EnclavaPolicyError("Missing signed image or platform fields");
  if (Object.keys(record).some(key => key !== "not_after" && !required.includes(key))) {
    throw new EnclavaPolicyError("Unknown release field; verifier policy and deployment pins do not belong in an image release");
  }
  const imageDigest = record.image_digest;
  imageOfRecord(record.image, imageDigest);
  const expiry = record.not_after;
  if (expiry !== undefined) {
    // Through the last second of year 9999. In particular milliseconds from
    // Date.now() are not accidentally accepted as tens of thousands of years.
    if (typeof expiry !== "number" || !Number.isSafeInteger(expiry) || expiry < 0 || expiry > 253402300799) {
      throw new EnclavaPolicyError("not_after must be Unix seconds (not milliseconds)");
    }
    if (Math.floor(now() / 1000) >= expiry) throw new EnclavaPolicyError("The signed kind-8428 release has expired (not_after)");
  }
  return { imageDigest: imageDigest as string, platform: record.platform, notAfter: expiry };
}

/** The attested digest has no signed release from the release signer. */
export const ENCLAVA_RELEASE_NOT_FOUND = "ENCLAVA_RELEASE_NOT_FOUND";

/**
 * The store holds records from the signer, but none is a release that could
 * authorize any proof: a legacy `v1` record, an expired release, or a record
 * that fails `verifyEnclavaRelease`. This is deliberately a different answer
 * from `ENCLAVA_RELEASE_NOT_FOUND`: "no release matches this digest" points at
 * the image that shipped, while "nothing stored can authorize" points at the
 * evidence the client is holding.
 */
export const ENCLAVA_RELEASE_UNAUTHORIZABLE = "ENCLAVA_RELEASE_UNAUTHORIZABLE";

export class EnclavaReleaseMissingError extends EnclavaPolicyError {
  readonly code = ENCLAVA_RELEASE_NOT_FOUND;
  readonly imageDigest: string;
  readonly measurement: string;

  constructor(imageDigest: string, measurement: string) {
    super(`No signed kind-8428 release from the release signer matches the attested image digest ${imageDigest} and SNP measurement ${measurement}`);
    this.imageDigest = imageDigest;
    this.measurement = measurement;
  }
}

export function isEnclavaReleaseMissingError(error: unknown): error is EnclavaReleaseMissingError {
  return typeof error === "object" && error !== null &&
    (error as { code?: unknown }).code === ENCLAVA_RELEASE_NOT_FOUND;
}

export class EnclavaReleaseUnauthorizableError extends EnclavaPolicyError {
  readonly code = ENCLAVA_RELEASE_UNAUTHORIZABLE;

  constructor(readonly releasePubkey: string) {
    super(`The stored kind-8428 records signed by ${releasePubkey} cannot authorize a proof: ` +
      "none is an unexpired routstr.enclava-image-release.v2 with a valid platform profile");
    this.name = "EnclavaReleaseUnauthorizableError";
  }
}

export function isEnclavaReleaseUnauthorizableError(error: unknown): error is EnclavaReleaseUnauthorizableError {
  return typeof error === "object" && error !== null &&
    (error as { code?: unknown }).code === ENCLAVA_RELEASE_UNAUTHORIZABLE;
}

export interface ResolvedEnclavaRelease {
  readonly event: NostrEvent;
  readonly imageDigest: string;
  readonly platform: EnclavaReleasePlatform;
  readonly notAfter?: number;
}

/**
 * Pick the release that authorizes an image digest AND hardware measurement, from local
 * discovery state only. Newest `created_at` wins; an identical timestamp is
 * broken deterministically by the lowest event id. Expired, malformed or
 * foreign-signed events are not evidence for the digest and are skipped.
 *
 * Both values come from the unverified proof bundle: this only selects
 * which signed expectations apply. The effective policy pins both the image
 * digest and the hardware measurement from the verified release.
 */
export function resolveEnclavaRelease(input: {
  releases: readonly NostrEvent[];
  releasePubkey: string;
  imageDigest: string;
  measurement: string;
  now?: () => number;
}): ResolvedEnclavaRelease {
  const { releases, releasePubkey, imageDigest, measurement } = input;
  const now = input.now ?? Date.now;
  if (!DIGEST.test(imageDigest)) throw new EnclavaPolicyError("The attested image digest is not a lowercase sha256 digest");
  if (!/^[0-9a-f]{96}$/.test(measurement)) throw new EnclavaPolicyError("Invalid SNP measurement selector");
  const candidates: ResolvedEnclavaRelease[] = [];
  // Whether *any* stored record could authorize a proof, even for a different
  // digest. Holding only legacy `v1` records is a different failure from
  // holding a valid release for an image this node is not running.
  let authorizable = false;
  for (const event of releases) {
    if (event?.kind !== ENCLAVA_RELEASE_KIND || event.pubkey !== releasePubkey) continue;
    try {
      const verified = verifyEnclavaRelease(event, event.id, releasePubkey, now);
      const platform = parseEnclavaReleasePlatform(verified.platform);
      authorizable = true;
      if (verified.imageDigest !== imageDigest) continue;
      if (platform.measurement !== measurement) continue;
      candidates.push({ event, imageDigest: verified.imageDigest, platform, notAfter: verified.notAfter });
    } catch {
      // Expired or malformed releases are not authorization for this digest.
    }
  }
  candidates.sort((a, b) => b.event.created_at - a.event.created_at ||
    (a.event.id < b.event.id ? -1 : a.event.id > b.event.id ? 1 : 0));
  const [chosen] = candidates;
  if (!chosen) {
    if (!authorizable) throw new EnclavaReleaseUnauthorizableError(releasePubkey);
    throw new EnclavaReleaseMissingError(imageDigest, measurement);
  }
  return chosen;
}
