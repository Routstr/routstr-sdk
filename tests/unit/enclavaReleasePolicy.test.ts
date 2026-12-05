import { describe, expect, it } from "vitest";
import { finalizeEvent, getPublicKey } from "applesauce-core/helpers";
import { ENCLAVA_BASELINE_CHECKS, verifyEnclavaRelease } from "../../client/EnclavaRelease";
import { enclavaTestPolicy } from "../fixtures/enclavaAppraisal";

/**
 * The release event is the only place a policy comes from now, so it has to be
 * held to the client's own floor: a signer may add checks, never remove them,
 * and may never name an image other than the one it signed.
 */

const signer = new Uint8Array(32).fill(7);
const releasePubkey = getPublicKey(signer);
const imageRepository = "ghcr.io/routstr/core";
const digest = `sha256:${"a".repeat(64)}`;

function releaseWithoutPolicy(imageDigest = digest) {
  return finalizeEvent({
    kind: 8428, created_at: 1, tags: [],
    content: JSON.stringify({
      schema: "routstr.enclava-image-release.v1", scheme: "enclava-tee",
      image: `${imageRepository}@${imageDigest}`, image_digest: imageDigest,
    }),
  }, signer);
}

function release(policy: unknown = JSON.parse(enclavaTestPolicy(digest)), imageDigest = digest) {
  return finalizeEvent({
    kind: 8428, created_at: 1, tags: [],
    content: JSON.stringify({
      schema: "routstr.enclava-image-release.v1", scheme: "enclava-tee",
      image: `${imageRepository}@${imageDigest}`, image_digest: imageDigest, policy,
    }),
  }, signer);
}

const verify = (event: ReturnType<typeof release>) =>
  verifyEnclavaRelease(event, event.id, releasePubkey, imageRepository);

describe("verifyEnclavaRelease policy", () => {
  it("returns the signed policy and its checks for the released image", () => {
    const event = release();
    const verified = verify(event);
    expect(verified.imageDigest).toBe(digest);
    expect(JSON.parse(verified.policy)).toMatchObject({ target: { image_digests: [digest] } });
    expect(verified.requiredChecks).toEqual([...ENCLAVA_BASELINE_CHECKS]);
  });

  it("keeps checks a release adds beyond the baseline", () => {
    const policy = JSON.parse(enclavaTestPolicy(digest));
    policy.required_checks = [...policy.required_checks, "amd.snp.report_version"];
    expect(verify(release(policy)).requiredChecks).toContain("amd.snp.report_version");
  });

  it("refuses a release that carries no policy at all", () => {
    expect(() => verify(releaseWithoutPolicy())).toThrow(/policy/i);
  });

  it.each([
    ["not an object", "enclava-trust-policy-v1"],
    ["an array", []],
    ["the wrong schema", { ...JSON.parse(enclavaTestPolicy(digest)), schema_version: "v2" }],
  ])("refuses a policy that is %s", (_label, policy) => {
    expect(() => verify(release(policy))).toThrow(/policy/i);
  });

  it("refuses a policy that would accept an image other than the signed one", () => {
    const other = `sha256:${"b".repeat(64)}`;
    expect(() => verify(release(JSON.parse(enclavaTestPolicy(other))))).toThrow(/released image digest/);
    // Two digests is ambiguity, not a widened allowlist.
    const two = JSON.parse(enclavaTestPolicy(digest));
    two.target.image_digests = [digest, other];
    expect(() => verify(release(two))).toThrow(/released image digest/);
  });

  it("refuses a policy that drops TLS channel binding", () => {
    const policy = JSON.parse(enclavaTestPolicy(digest));
    policy.transport.require_tls_channel_spki = false;
    expect(() => verify(release(policy))).toThrow(/TLS channel binding/);
  });

  it.each(ENCLAVA_BASELINE_CHECKS)("refuses a policy that drops the baseline check %s", dropped => {
    const policy = JSON.parse(enclavaTestPolicy(digest));
    policy.required_checks = policy.required_checks.filter((check: string) => check !== dropped);
    expect(() => verify(release(policy))).toThrow(/baseline check/);
  });

  it("refuses a policy whose required_checks is not a string list", () => {
    for (const required_checks of [null, {}, [...ENCLAVA_BASELINE_CHECKS, 7]]) {
      const policy = { ...JSON.parse(enclavaTestPolicy(digest)), required_checks };
      expect(() => verify(release(policy))).toThrow(/baseline check|policy/i);
    }
  });

  it("refuses a release signed by anyone but the pinned signer before reading its policy", () => {
    const event = release();
    expect(() => verifyEnclavaRelease(event, event.id, getPublicKey(new Uint8Array(32).fill(9)), imageRepository))
      .toThrow(/pinned signer/);
  });
});
