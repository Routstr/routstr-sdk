import { describe, expect, it } from "vitest";
import { finalizeEvent, getPublicKey } from "applesauce-core/helpers";
import { buildEnclavaPolicyForDigest, verifyEnclavaListingClaim } from "../../client/EnclavaIdentityPolicy";
import { isEnclavaPolicyError, resolveEnclavaRelease, verifyEnclavaListing } from "../../client/EnclavaRelease";
import { enclavaReleaseContent, listingTag, nodeTag, testNode, testPlatform } from "../fixtures/enclavaAppraisal";

/**
 * A listing names the enclave, not a release. The client picks the release that
 * authorizes the digest the enclave attests, so these tests cover tag shape,
 * release selection and the policy composed from listing + release + SDK rules.
 */

const teamKey = new Uint8Array(32).fill(7), nodeKey = new Uint8Array(32).fill(8), otherKey = new Uint8Array(32).fill(9);
const imageRepository = "ghcr.io/routstr/core";
const digest = `sha256:${"a".repeat(64)}`;
const otherDigest = `sha256:${"b".repeat(64)}`;
const releasePubkey = getPublicKey(teamKey);

const release = (imageDigest = digest, extras: Record<string, unknown> = {}, created_at = 1, key = teamKey) =>
  finalizeEvent({ kind: 8428, created_at, tags: [],
    content: enclavaReleaseContent(`${imageRepository}@${imageDigest}`, imageDigest, extras) }, key);

const listing = (origin = "https://one.example", key = nodeKey, tags: string[][] = [nodeTag(origin)], attestation = listingTag(origin)) =>
  finalizeEvent({ kind: 38421, created_at: 1, tags: [["d", "n"], ["u", origin], ...tags, attestation], content: "" }, key);

const pin = { origin: "https://one.example", coordinate: `38421:${getPublicKey(nodeKey)}:n`, releasePubkey };
const resolve = (releases: ReturnType<typeof release>[], imageDigest = digest, now?: () => number, measurement = testPlatform.measurement) =>
  resolveEnclavaRelease({ releases, releasePubkey, imageDigest, measurement, ...(now ? { now } : {}) });

describe("listing attestation tag", () => {
  it("accepts exactly the 3-element enclave tag for the selected origin", () => {
    const claim = verifyEnclavaListingClaim(listing(), pin);
    expect(claim).toMatchObject({ origin: pin.origin, coordinate: pin.coordinate, ...testNode });
    expect(claim).not.toHaveProperty("releaseId");
  });

  it("rejects the legacy 4-element tag that named a release id", () => {
    const event = listing("https://one.example", nodeKey, [nodeTag("https://one.example")],
      ["attestation", "enclava-tee", "https://one.example", "c".repeat(64)]);
    expect(() => verifyEnclavaListing(event, pin.coordinate, pin.origin)).toThrow(/Legacy 4-element attestation tag/);
  });

  it("rejects a missing, duplicated or foreign-origin tag", () => {
    const none = finalizeEvent({ kind: 38421, created_at: 1, content: "",
      tags: [["d", "n"], ["u", pin.origin], nodeTag(pin.origin)] }, nodeKey);
    expect(() => verifyEnclavaListing(none, pin.coordinate, pin.origin)).toThrow(/exactly one/);
    const twice = finalizeEvent({ kind: 38421, created_at: 1, content: "",
      tags: [["d", "n"], ["u", pin.origin], nodeTag(pin.origin), listingTag(pin.origin), listingTag(pin.origin)] }, nodeKey);
    expect(() => verifyEnclavaListing(twice, pin.coordinate, pin.origin)).toThrow(/exactly one/);
    const foreign = listing("https://one.example", nodeKey, [nodeTag("https://one.example")], listingTag("https://other.example"));
    expect(() => verifyEnclavaListing(foreign, pin.coordinate, pin.origin)).toThrow(/exactly one/);
  });
});

describe("release resolution by attested digest", () => {
  it("selects the release whose signed digest matches, independent of creation order", () => {
    const first = release(otherDigest, {}, 1);
    const second = release(digest, {}, 2);
    expect(resolve([first, second]).event.id).toBe(second.id);
  });

  it("resolves distinct SNP measurements of the same image independently", () => {
    const measurementB = "b".repeat(96);
    const a = release(digest, {}, 10);
    const b = release(digest, { platform: { ...testPlatform, measurement: measurementB } }, 20);
    expect(resolve([a, b]).event.id).toBe(a.id);
    expect(resolve([a, b], digest, undefined, measurementB).event.id).toBe(b.id);
    expect(() => resolve([b])).toThrow(/No signed kind-8428/);
  });

  it("prefers the newest matching release", () => {
    const older = release(digest, {}, 10);
    const newer = release(digest, { not_after: 253402300799 }, 20);
    expect(resolve([older, newer]).event.id).toBe(newer.id);
  });

  it("breaks an identical created_at by the lowest event id, deterministically", () => {
    const one = release(digest, {}, 5);
    const two = release(digest, { not_after: 253402300799 }, 5);
    const lowest = [one, two].sort((a, b) => (a.id < b.id ? -1 : 1))[0]!;
    expect(resolve([one, two]).event.id).toBe(lowest.id);
    expect(resolve([two, one]).event.id).toBe(lowest.id);
  });

  it("ignores an expired release and falls back to a live one", () => {
    const now = () => 1_000_000_000; // ms; not_after is Unix seconds
    const expired = release(digest, { not_after: 999_999 }, 20);
    const live = release(digest, {}, 10);
    expect(resolve([expired, live], digest, now).event.id).toBe(live.id);
  });

  it("fails closed with a typed error when no stored record could authorize anything", () => {
    // Empty, legacy v1, expired, and foreign-signed records all fail the same
    // way at the evidence level: nothing the release signer published can
    // authorize a proof. That is a different answer from a digest mismatch.
    const legacy = finalizeEvent({ kind: 8428, created_at: 1, tags: [],
      content: enclavaReleaseContent(`${imageRepository}@${digest}`, digest,
        { schema: "routstr.enclava-image-release.v1", platform: undefined }),
    }, teamKey);
    const expired = release(digest, { not_after: 1 }, 1);
    for (const releases of [[], [legacy], [expired], [release(digest, {}, 1, otherKey)]]) {
      try {
        resolve(releases);
        throw new Error("expected resolution to fail");
      } catch (error) {
        expect(isEnclavaPolicyError(error)).toBe(true);
        expect((error as { code?: string }).code).toBe("ENCLAVA_RELEASE_UNAUTHORIZABLE");
        expect((error as Error).message).toMatch(/cannot authorize a proof/);
      }
    }
  });

  it("fails closed with a digest mismatch when authorizable releases name another image", () => {
    for (const releases of [[release(otherDigest)], [release(digest, { platform: { ...testPlatform, measurement: "b".repeat(96) } })]] as const) {
      try {
        resolve([...releases]);
        throw new Error("expected resolution to fail");
      } catch (error) {
        expect(isEnclavaPolicyError(error)).toBe(true);
        expect((error as { code?: string }).code).toBe("ENCLAVA_RELEASE_NOT_FOUND");
        expect((error as Error).message).toBe(
          `No signed kind-8428 release from the release signer matches the attested image digest ${digest} and SNP measurement ${testPlatform.measurement}`);
      }
    }
  });
});

describe("composed verifier policy", () => {
  const composed = (imageDigest = digest, claimOrigin = pin.origin) => {
    const claim = verifyEnclavaListingClaim(listing(claimOrigin), { coordinate: pin.coordinate, origin: claimOrigin });
    const resolved = resolve([release(imageDigest)], imageDigest);
    return { claim, ...buildEnclavaPolicyForDigest(claim, resolved.imageDigest, resolved.platform) };
  };

  it("pins the selected digest, platform profile and node claim", () => {
    const { policy } = composed();
    const parsed = JSON.parse(policy);
    expect(parsed.target).toMatchObject({
      origins: [pin.origin], image_digests: [digest], application_ids: [testNode.applicationId],
      runtime_classes: [testPlatform.runtime_class], platform_release_versions: [testPlatform.platform_release_version],
    });
    expect(parsed.amd.allowed_measurements).toEqual([testPlatform.measurement]);
    expect(parsed.trusted_org_keyring_sha256).toEqual([testNode.orgKeyringSha256]);
    expect(parsed.trusted_policy_signing_pubkeys).toEqual([testPlatform.policy_signing_pubkey]);
    expect(parsed.transport.require_tls_channel_spki).toBe(true);
    // The u64 mask survives as literal digits, not a rounded double.
    expect(policy).toContain('"guest_policy_mask":18446744073709551615');
  });

  it("two nodes, same release, different listings: tenancy comes from the listing", () => {
    const origin = "https://two.example";
    const node = { organizationId: testNode.applicationId, applicationId: testNode.organizationId, orgKeyringSha256: "f".repeat(64) };
    const shared = release();
    const first = composed();
    const secondClaim = verifyEnclavaListingClaim(
      listing(origin, otherKey, [nodeTag(origin, node)]), { coordinate: `38421:${getPublicKey(otherKey)}:n`, origin });
    const second = buildEnclavaPolicyForDigest(secondClaim, digest, resolve([shared]).platform);
    const p = JSON.parse(first.policy), q = JSON.parse(second.policy);
    expect(p.target.origins).toEqual([pin.origin]);
    expect(q.target.origins).toEqual([origin]);
    expect(q.target.application_ids).toEqual([node.applicationId]);
    expect(q.trusted_org_keyring_sha256).toEqual([node.orgKeyringSha256]);
    expect(p.target.image_digests).toEqual(q.target.image_digests);
  });
});
