import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildEnclavaVerifierPolicy,
  ENCLAVA_PLATFORM_REQUIRED_CHECKS,
  legacyEnclavaBuilderId,
} from "../../client/EnclavaPlatformPolicy";

const input = {
  origin: "https://node.example",
  organizationId: "01234567-89ab-cdef-0123-456789abcdef",
  applicationId: "12345678-9abc-def0-1234-56789abcdef0",
  orgKeyringSha256: "a".repeat(64),
  imageDigest: `sha256:${"b".repeat(64)}`,
  builderId: "https://github.com/Routstr/routstr-core/actions/runs/123/attempts/1",
};
const archived = JSON.parse(readFileSync(new URL("../fixtures/enclava-routstr-core-policy.json", import.meta.url), "utf8"));
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

describe("effective Enclava verifier policy", () => {
  it("retains every reviewed shared rule and substitutes only authenticated identity and image fields", () => {
    const text = buildEnclavaVerifierPolicy(input);
    // JSON.parse alone cannot distinguish the reviewed u64 from its rounded value.
    expect(text).toMatch(/"guest_policy_mask":\s*18446744073709551615,/);
    const { deployment_ids, ...archivedTarget } = archived.target;
    expect(JSON.parse(text)).toEqual({
      ...archived,
      label: "Routstr SDK / Enclava production-kata431",
      sigstore: { ...archived.sigstore, provenance_builder_id: input.builderId },
      target: {
        ...archivedTarget,
        origins: [input.origin],
        image_digests: [input.imageDigest],
        application_ids: [input.applicationId],
        organization_ids: [input.organizationId],
      },
      trusted_org_keyring_sha256: [input.orgKeyringSha256],
    });
    expect(ENCLAVA_PLATFORM_REQUIRED_CHECKS).toEqual(archived.required_checks);
    expect(Object.isFrozen(ENCLAVA_PLATFORM_REQUIRED_CHECKS)).toBe(true);
    expect(hash(text)).toBe("ad8095c76ff5a74b3a5f472862ba32b27e4a19152017960749a1ee5a94cf05bb");
  });

  it("binds every variable input into the exact bytes that are hashed", () => {
    const hashOne = hash(buildEnclavaVerifierPolicy(input));
    for (const change of [
      { origin: "https://another.example" }, { organizationId: input.applicationId },
      { applicationId: input.organizationId }, { orgKeyringSha256: "c".repeat(64) },
      { imageDigest: `sha256:${"d".repeat(64)}` }, { builderId: `${input.builderId}2` },
    ]) {
      expect(hash(buildEnclavaVerifierPolicy({ ...input, ...change }))).not.toBe(hashOne);
    }
    // Extra fields on an untyped caller cannot replace SDK-owned rules.
    const overridden = { ...input, amd: {}, target: {}, sigstore: {}, transport: {}, required_checks: [] };
    expect(hash(buildEnclavaVerifierPolicy(overridden))).toBe(hashOne);
  });

  it.each([
    ["origin", "https://node.example/"], ["origin", "https://foo@node.example"], ["origin", "http://node.example"],
    ["organizationId", input.organizationId.toUpperCase()], ["applicationId", `\"${input.applicationId}`],
    ["orgKeyringSha256", input.orgKeyringSha256 + "\n"], ["orgKeyringSha256", [input.orgKeyringSha256]],
    ["imageDigest", "a".repeat(64)], ["imageDigest", input.imageDigest.toUpperCase()],
    ["builderId", input.builderId.replace("Routstr/", "another/")],
    ["builderId", input.builderId.replace("/123/", "/0/")], ["builderId", input.builderId + "?a=1"],
    ["builderId", input.builderId.replace("github.com/", "github.com@evil.example/")],
  ])("rejects malformed or out-of-scope %s (%s)", (field, value) => {
    expect(() => buildEnclavaVerifierPolicy({ ...input, [field as string]: value })).toThrow();
  });

  it("recognizes only the archived digest when looking up legacy CI builder IDs", () => {
    expect(legacyEnclavaBuilderId(archived.target.image_digests[0])).toBe(archived.sigstore.provenance_builder_id);
    for (const digest of [input.imageDigest, "", "__proto__", "constructor"]) {
      expect(legacyEnclavaBuilderId(digest)).toBeUndefined();
    }
  });
});
