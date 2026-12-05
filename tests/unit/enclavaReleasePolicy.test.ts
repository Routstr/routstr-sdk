import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { finalizeEvent, getPublicKey } from "applesauce-core/helpers";
import { ENCLAVA_BASELINE_CHECKS, ENCLAVA_TRUSTED_AMD_ARK_SHA256, verifyEnclavaRelease } from "../../client/EnclavaRelease";
import { enclavaTestPolicy, TEST_AMD_ARK } from "../fixtures/enclavaAppraisal";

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

/** Content whose policy member is raw JSON text, not a JS value: the only way
 * a u64 survives, since JSON.stringify would round it in the publisher. */
function releaseWithPolicyText(policyText: string, imageDigest = digest) {
  const content = `{"schema":"routstr.enclava-image-release.v1","scheme":"enclava-tee",` +
    `"image":"${imageRepository}@${imageDigest}","image_digest":"${imageDigest}","policy":${policyText}}`;
  return finalizeEvent({ kind: 8428, created_at: 1, tags: [], content }, signer);
}

const reviewedPolicyText = readFileSync(
  new URL("../fixtures/enclava-routstr-core-policy.json", import.meta.url), "utf8");
const reviewedDigest = JSON.parse(reviewedPolicyText).target.image_digests[0] as string;

describe("the signed policy reaches the appraiser unchanged", () => {
  it("keeps u64 members byte-identical instead of rounding them through a double", () => {
    const event = releaseWithPolicyText(reviewedPolicyText, reviewedDigest);
    const verified = verifyEnclavaRelease(event, event.id, releasePubkey, imageRepository);
    // The exact reviewed text, digits included: JSON.parse/stringify would turn
    // guest_policy_mask into 18446744073709552000 and the verifier would answer
    // MALFORMED_POLICY.
    // Surrounding JSON whitespace is not part of the value; the fixture keeps
    // the reviewed text without its file-level trailing newline for that reason.
    expect(verified.policy).toBe(reviewedPolicyText);
    expect(verified.policy).toContain('"guest_policy_mask": 18446744073709551615');
    expect(createHash("sha256").update(verified.policy).digest("hex"))
      .toBe("036f33bdbcd17749fd5cce87318bd852409899b61caf7013c6aa9d7ec5e59b1e");
    expect(verified.requiredChecks).toEqual(JSON.parse(reviewedPolicyText).required_checks);
  });

  it("extracts a policy whose strings contain escaped quotes, braces and brackets", () => {
    const policy = JSON.parse(enclavaTestPolicy(digest));
    policy.label = 'a "quoted" {brace} [bracket] and a back\\slash';
    const text = JSON.stringify(policy);
    const event = releaseWithPolicyText(text);
    const verified = verifyEnclavaRelease(event, event.id, releasePubkey, imageRepository);
    expect(verified.policy).toBe(text);
    expect(JSON.parse(verified.policy).label).toBe(policy.label);
  });

  it("refuses a content with two top-level policy members", () => {
    const content = `{"schema":"routstr.enclava-image-release.v1","scheme":"enclava-tee",` +
      `"image":"${imageRepository}@${digest}","image_digest":"${digest}",` +
      `"policy":${JSON.parse(enclavaTestPolicy(digest)) ? enclavaTestPolicy(digest) : ""},` +
      `"policy":${enclavaTestPolicy(digest)}}`;
    const event = finalizeEvent({ kind: 8428, created_at: 1, tags: [], content }, signer);
    expect(() => verifyEnclavaRelease(event, event.id, releasePubkey, imageRepository))
      .toThrow(/repeats.*policy|repeats a member name/);
  });

  it("refuses a policy that repeats a member name", () => {
    const policy = JSON.parse(enclavaTestPolicy(digest));
    const text = JSON.stringify(policy).replace('"schema_version":', '"schema_version":"enclava-trust-policy-v1","schema_version":');
    const event = releaseWithPolicyText(text);
    expect(() => verifyEnclavaRelease(event, event.id, releasePubkey, imageRepository))
      .toThrow(/repeats a member name/);
  });
});

describe("hardware floor the signer cannot lower", () => {
  const mutate = (change: (policy: Record<string, any>) => void) => {
    const policy = JSON.parse(enclavaTestPolicy(digest));
    change(policy);
    return () => verify(release(policy));
  };

  it("accepts only AMD roots this SDK pins", () => {
    expect(ENCLAVA_TRUSTED_AMD_ARK_SHA256).toContain(TEST_AMD_ARK);
    for (const root of ["", "not-hex", "a".repeat(64), `${TEST_AMD_ARK},${TEST_AMD_ARK}`]) {
      expect(mutate(policy => { policy.amd.trusted_ark_sha256 = [root]; })).toThrow(/AMD root/);
    }
    // One reviewed root plus one the signer chose is still a widened anchor set.
    expect(mutate(policy => { policy.amd.trusted_ark_sha256 = [TEST_AMD_ARK, "b".repeat(64)]; }))
      .toThrow(/AMD root/);
    expect(mutate(policy => { policy.amd.trusted_ark_sha256 = []; })).toThrow(/AMD root/);
    expect(mutate(policy => { delete policy.amd; })).toThrow(/AMD root/);
  });

  it("refuses a policy whose debug floor would be read from a rounded number", () => {
    // Written as text so the mask really is 2^64-1, as in the reviewed policy.
    const text = reviewedPolicyText.replace('"guest_policy_value": 196608', '"guest_policy_value": 528384');
    const event = releaseWithPolicyText(text, reviewedDigest);
    expect(() => verifyEnclavaRelease(event, event.id, releasePubkey, imageRepository))
      .toThrow(/DEBUG bit/);
  });

  it("refuses a policy that leaves the DEBUG bit unmasked", () => {
    for (const [mask, value] of [[0, 0], [0x7ffff, 0], [0xffffff, 0x80000]] as const) {
      const text = JSON.stringify(JSON.parse(enclavaTestPolicy(digest))).replace(
        /"guest_policy_mask":\d+,"guest_policy_value":\d+/,
        `"guest_policy_mask":${mask},"guest_policy_value":${value}`);
      const event = releaseWithPolicyText(text);
      expect(() => verifyEnclavaRelease(event, event.id, releasePubkey, imageRepository)).toThrow(/DEBUG bit/);
    }
  });

  it("refuses a policy with no readable guest policy", () => {
    for (const text of [
      JSON.stringify(JSON.parse(enclavaTestPolicy(digest))).replace(/,"guest_policy_value":\d+/, ""),
      JSON.stringify(JSON.parse(enclavaTestPolicy(digest))).replace(/"guest_policy_mask":\d+/, '"guest_policy_mask":"524288"'),
      JSON.stringify(JSON.parse(enclavaTestPolicy(digest))).replace(/"guest_policy_mask":\d+/, '"guest_policy_mask":-1'),
    ]) {
      const event = releaseWithPolicyText(text);
      expect(() => verifyEnclavaRelease(event, event.id, releasePubkey, imageRepository))
        .toThrow(/guest_policy_(mask|value)|non-negative integer/);
    }
  });

  it("the reviewed policy passes every added floor", () => {
    const event = releaseWithPolicyText(reviewedPolicyText, reviewedDigest);
    expect(verify(event).imageDigest).toBe(reviewedDigest);
  });
});
