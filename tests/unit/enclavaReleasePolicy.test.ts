import { describe, expect, it, vi } from "vitest";
import { finalizeEvent, getPublicKey } from "applesauce-core/helpers";
import { verifyEnclavaIdentityPolicy } from "../../client/EnclavaIdentityPolicy";
import { enclavaReleaseContent, nodeTag, testNode, testPlatform } from "../fixtures/enclavaAppraisal";

const teamKey = new Uint8Array(32).fill(7), nodeKey = new Uint8Array(32).fill(8);
const imageRepository = "ghcr.io/routstr/core", digest = `sha256:${"a".repeat(64)}`;
const content = (extras: Record<string, unknown> = {}) => enclavaReleaseContent(`${imageRepository}@${digest}`, digest, extras);
const sign = (raw = content()) => finalizeEvent({ kind: 8428, created_at: 1, tags: [], content: raw }, teamKey);
const pin = { origin: "https://one.example", coordinate: `38421:${getPublicKey(nodeKey)}:n`,
  releasePubkey: getPublicKey(teamKey), imageRepository };
const list = (id: string, origin = pin.origin, key = nodeKey, tags: string[][] = [nodeTag(origin)]) => finalizeEvent({
  kind: 38421, created_at: 1, tags: [["d", "n"], ["u", origin], ["attestation", "enclava-tee", origin, id], ...tags], content: "",
}, key);
function verify(raw: string, override = {}) {
  const release = sign(raw);
  return verifyEnclavaIdentityPolicy({ release, announcement: list(release.id) }, { ...pin, ...override });
}

describe("portable release preflight (stored signed events, no live appraisal)", () => {
  it("two independent operators reference the same team release but pin different tenant claims", () => {
    const release = sign();
    const otherKey = new Uint8Array(32).fill(9), origin = "https://two.example";
    const node = { organizationId: testNode.applicationId, applicationId: testNode.organizationId, orgKeyringSha256: "f".repeat(64) };
    const first = verifyEnclavaIdentityPolicy({ announcement: list(release.id), release }, pin);
    const other = verifyEnclavaIdentityPolicy({ announcement: list(release.id, origin, otherKey, [nodeTag(origin, node), nodeTag(pin.origin)]), release },
      { ...pin, origin, coordinate: `38421:${getPublicKey(otherKey)}:n` });
    expect(first.claim.releaseId).toBe(other.claim.releaseId);
    const p = JSON.parse(first.policy), q = JSON.parse(other.policy);
    expect(p.target).toMatchObject({ origins: [pin.origin], application_ids: [testNode.applicationId] });
    expect(q.target).toMatchObject({ origins: [origin], organization_ids: [node.organizationId], application_ids: [node.applicationId] });
    expect(q.trusted_org_keyring_sha256).toEqual([node.orgKeyringSha256]);
    expect(q.target).not.toHaveProperty("deployment_ids");
    for (const policy of [p, q]) {
      expect(policy.target.image_digests).toEqual([digest]);
      expect(policy.trusted_policy_signing_pubkeys).toEqual([testPlatform.policy_signing_pubkey]);
    }
  });

  it("rejects missing, duplicate, malformed and cross-origin node claims", () => {
    const release = sign(), tag = nodeTag(pin.origin);
    for (const tags of [[], [tag, tag], [tag.slice(0, 4)], [[...tag, "extra"]], [nodeTag(pin.origin + "/")],
      [nodeTag("https://other.example")], [nodeTag(pin.origin, { ...testNode, organizationId: "org" })],
      [nodeTag(pin.origin, { ...testNode, applicationId: "app" })], [nodeTag(pin.origin, { ...testNode, orgKeyringSha256: "A".repeat(64) })]]) {
      expect(() => verifyEnclavaIdentityPolicy({ release, announcement: list(release.id, pin.origin, nodeKey, tags) }, pin)).toThrow(/enclava-node-v1/);
    }
  });

  it("requires exact signed listing, reference, release signer and repository", () => {
    const release = sign(), announcement = list(release.id);
    expect(() => verify(content(), { coordinate: `38421:${pin.releasePubkey}:n` })).toThrow(/coordinate/);
    expect(() => verify(content(), { releasePubkey: getPublicKey(nodeKey) })).toThrow(/signer/);
    expect(() => verify(content(), { imageRepository: "ghcr.io/not/core" })).toThrow(/repository/);
    expect(() => verifyEnclavaIdentityPolicy({ release, announcement: list("f".repeat(64)) }, pin)).toThrow(/referenced/);
    expect(() => verifyEnclavaIdentityPolicy({ release, announcement: { ...announcement, tags: [...announcement.tags, ["other"]] } }, pin)).toThrow(/signature/);
    expect(() => verify(content(), { origin: "https://other.example" })).toThrow(/origin/);
  });

  it("requires v2 signed platform and exact CI provenance (no v1 or proof-derived fallbacks)", () => {
    expect(() => verify(content({ schema: "routstr.enclava-image-release.v1", platform: undefined }))).toThrow(/v2/);
    for (const platform of [null, {}, { ...testPlatform, provenance_builder_id: undefined },
      { ...testPlatform, runtime_class: "*" }, { ...testPlatform, trusted_org_keyring_sha256: ["1".repeat(64)] }]) {
      expect(() => verify(content({ platform }))).toThrow(/platform/);
    }
    expect(() => verify(content({ policy: { required_checks: [] } }))).toThrow(/Unknown release field/);
    expect(() => verify(content({ not_after: 123 }).replace('"not_after":123', '"not_after":123,"not_afte\\u0072":123'))).toThrow(/ambiguous/);
    expect(() => verify(content().replace('"platform":{', '"platform":{"runtime_class":"other",'))).toThrow(/ambiguous/);
  });

  it("rejects unsafe expiry formats; at the signed second (not one second later) the release is unusable", () => {
    const now = 1_800_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue((now - 1) * 1000 + 999);
    try {
      expect(verify(content({ not_after: now })).imageDigest).toBe(digest);
      clock.mockReturnValue(now * 1000);
      expect(() => verify(content({ not_after: now }))).toThrow(/expired/);
      for (const token of ['"1800000001"', "1800000001.00000000001", "1.8e9", "true", "null", "-1", "1800000000000", "9007199254740993"]) {
        expect(() => verify(content({ not_after: now }).replace(`"not_after":${now}`, `"not_after":${token}`))).toThrow(/not_after/);
      }
      expect(verify(content()).imageDigest).toBe(digest);
    } finally { clock.mockRestore(); }
  });

});
