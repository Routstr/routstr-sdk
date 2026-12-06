import { describe, expect, it, vi } from "vitest";
import { finalizeEvent, getPublicKey } from "applesauce-core/helpers";
import { verifyEnclavaIdentityPolicy } from "../../client/EnclavaIdentityPolicy";
import { createBundledEnclavaAppraiser } from "../../client/EnclavaAttest";
import { enclavaReleaseContent, passEnclavaTestAppraisal, testPlatform } from "../fixtures/enclavaAppraisal";

const teamKey = new Uint8Array(32).fill(7), nodeKey = new Uint8Array(32).fill(8);
const imageRepository = "ghcr.io/routstr/core", digest = `sha256:${"a".repeat(64)}`;
const content = (extras: Record<string, unknown> = {}) => enclavaReleaseContent(`${imageRepository}@${digest}`, digest, extras);
const sign = (raw = content()) => finalizeEvent({ kind: 8428, created_at: 1, tags: [], content: raw }, teamKey);
const pin = { origin: "https://one.example", coordinate: `38421:${getPublicKey(nodeKey)}:n`,
  releasePubkey: getPublicKey(teamKey), imageRepository, appraiser: passEnclavaTestAppraisal };
const list = (id: string, origin = pin.origin, key = nodeKey, tags: string[][] = []) => finalizeEvent({
  kind: 38421, created_at: 1, tags: [["d", "n"], ["u", origin], ["attestation", "enclava-tee", origin, id], ...tags], content: "",
}, key);
function verify(raw: string, override = {}) {
  const release = sign(raw);
  return verifyEnclavaIdentityPolicy({ release, announcement: list(release.id) }, { ...pin, ...override });
}

describe("portable release preflight (injected appraiser, no live appraisal)", () => {
  it("two independent node operators reference one team signature, without org/app/keyring pins", () => {
    const release = sign();
    const otherKey = new Uint8Array(32).fill(9), origin = "https://two.example";
    const first = verifyEnclavaIdentityPolicy({ announcement: list(release.id), release }, pin);
    const other = verifyEnclavaIdentityPolicy({ announcement: list(release.id, origin, otherKey, [["enclava-node-v1", origin, "arbitrary attribution"]]), release },
      { ...pin, origin, coordinate: `38421:${getPublicKey(otherKey)}:n` });
    expect(first.claim.releaseId).toBe(other.claim.releaseId);
    expect(first.imageDigest).toBe(digest);
    const p = JSON.parse(first.policy), q = JSON.parse(other.policy);
    expect(p.target.origins).toEqual([pin.origin]);
    expect(q.target.origins).toEqual([origin]);
    expect({ ...q.target, origins: p.target.origins }).toEqual(p.target);
    expect(q.target).not.toHaveProperty("organization_ids");
    expect(q).not.toHaveProperty("trusted_org_keyring_sha256");
    expect(q.trusted_policy_signing_pubkeys).toEqual([testPlatform.policy_signing_pubkey]);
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

  it("explicitly refuses the shipped v0.1.22 for operator-independent admission", () => {
    expect(() => verify(content(), { appraiser: createBundledEnclavaAppraiser() })).toThrow(/v0.1.22 requires per-organization keyring/);
  });
});
