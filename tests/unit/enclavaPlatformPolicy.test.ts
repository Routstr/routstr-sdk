import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readEnclavaReleaseSelector } from "../../client/EnclavaBundle";
import {
  buildEnclavaVerifierPolicy,
  parseEnclavaReleasePlatform,
} from "../../client/EnclavaPlatformPolicy";

// Deliberately not the deployed platform. The team, not the SDK, sets these
// exact image-specific values. The hash and hardware floor are SDK-owned.
const platform = {
  measurement: "1".repeat(96),
  runtime_class: "kata-test-snp",
  platform_release_version: "test-platform.1",
  attestation_proxy_digest: `sha256:${"2".repeat(64)}`,
  caddy_digest: `sha256:${"3".repeat(64)}`,
  policy_signing_pubkey: "4".repeat(64),
  provenance_builder_id: "https://github.com/Routstr/routstr-core/actions/runs/123/attempts/1",
};
const node = {
  origin: "https://node.example", organizationId: "01234567-89ab-cdef-0123-456789abcdef",
  applicationId: "12345678-9abc-def0-1234-56789abcdef0", orgKeyringSha256: "a".repeat(64),
};
const input = { ...node, imageDigest: `sha256:${"5".repeat(64)}`, platform };
const archived = JSON.parse(readFileSync(new URL("../fixtures/enclava-routstr-core-policy.json", import.meta.url), "utf8"));
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

describe("verifier policy built from release, node listing and SDK baseline", () => {
  it("pins team image facts and node identity independently without an exact deployment pin", () => {
    const text = buildEnclavaVerifierPolicy(input);
    expect(JSON.parse(text)).toEqual({
      schema_version: "enclava-trust-policy-v1",
      label: expect.any(String),
      amd: { ...archived.amd, allowed_measurements: [platform.measurement] },
      sigstore: { ...archived.sigstore, provenance_builder_id: platform.provenance_builder_id },
      transport: { require_tls_channel_spki: true },
      trusted_org_keyring_sha256: [input.orgKeyringSha256],
      trusted_policy_signing_pubkeys: [platform.policy_signing_pubkey],
      target: {
        organization_ids: [input.organizationId], application_ids: [input.applicationId],
        origins: [input.origin], image_digests: [input.imageDigest],
        runtime_classes: [platform.runtime_class], platform_release_versions: [platform.platform_release_version],
        attestation_proxy_digests: [platform.attestation_proxy_digest], caddy_digests: [platform.caddy_digest],
      },
      required_checks: archived.required_checks,
    });
    expect(text).toContain('"guest_policy_mask":18446744073709551615,');
    expect(hash(text)).toBe("fdd4633d07da81a4645ad5c130ed52e92df5ad576c4a679e0f38f4f30c441688");
  });

  it("two synthetic node scopes can select one release; no proof of a second live node is implied", () => {
    const other = { origin: "https://other.example", organizationId: node.applicationId,
      applicationId: node.organizationId, orgKeyringSha256: "b".repeat(64) };
    const a = JSON.parse(buildEnclavaVerifierPolicy(input));
    const b = JSON.parse(buildEnclavaVerifierPolicy({ ...input, ...other }));
    expect(b).toEqual({ ...a,
      trusted_org_keyring_sha256: [other.orgKeyringSha256],
      target: { ...a.target, origins: [other.origin], organization_ids: [other.organizationId], application_ids: [other.applicationId] },
    });
  });

  it.each([
    ["organizationId", node.organizationId.toUpperCase()], ["applicationId", node.applicationId + "x"],
    ["applicationId", ""], ["orgKeyringSha256", node.orgKeyringSha256 + "\n"], ["orgKeyringSha256", [node.orgKeyringSha256]],
  ])("rejects malformed or missing %s", (field, value) => {
    expect(() => buildEnclavaVerifierPolicy({ ...input, [field as string]: value })).toThrow();
  });

  it.each(Object.keys(platform))("requires platform.%s", key => {
    const missing = { ...platform };
    delete missing[key as keyof typeof platform];
    expect(() => parseEnclavaReleasePlatform(missing)).toThrow(key);
  });
  it.each([
    ["measurement", "sha256:" + "a".repeat(64)], ["measurement", "A".repeat(96)],
    ["runtime_class", ["kata"]], ["platform_release_version", "../../etc"],
    ["attestation_proxy_digest", "[]"], ["caddy_digest", platform.policy_signing_pubkey],
    ["policy_signing_pubkey", platform.policy_signing_pubkey + "\n"],
    ["provenance_builder_id", platform.provenance_builder_id.replace("Routstr/", "another/")],
    ["provenance_builder_id", platform.provenance_builder_id.replace("/123/", "/0/")],
    ["provenance_builder_id", platform.provenance_builder_id + "?a=1"],
    ["amd", { trusted_ark_sha256: ["1".repeat(64)] }], ["trusted_org_keyring_sha256", ["1".repeat(64)]],
    ["organization_ids", []], ["required_checks", []], ["transport", { require_tls_channel_spki: false }],
  ])("rejects malformed or out-of-scope release platform field %s", (field, value) => {
    expect(() => buildEnclavaVerifierPolicy({ ...input, platform: { ...platform, [field as string]: value } })).toThrow();
  });
  it("binds a canonical HTTPS origin and exact image digest", () => {
    for (const origin of ["http://node.example", "https://node.example/", "https://node.example/x", "https://a@node.example"]) {
      expect(() => buildEnclavaVerifierPolicy({ ...input, origin })).toThrow();
    }
    expect(() => buildEnclavaVerifierPolicy({ ...input, imageDigest: "sha256:foo" })).toThrow();
  });

  // The production bundle is external to this repo. Replay exactly the archived capture
  // at its verification time (not a fresh/live attestation). No mocks, policy overrides
  // or tenant IDs from evidence. Run: ENCLAVA_REPLAY_BUNDLE=.../20261130T061507Z.bundle
  // pnpm vitest run tests/unit/enclavaPlatformPolicy.test.ts
  const replay = process.env.ENCLAVA_REPLAY_BUNDLE;
  it.skipIf(!replay)("appraises one archived production node and rejects independent changes of authority", async () => {
    const bundle = readFileSync(replay!);
    expect(createHash("sha256").update(bundle).digest("hex")).toBe("b88485df29dc2f91a63ac0ed92119c1db90131df3bd3d454051241b61ba58da6");
    const dir = new URL("../../vendor/enclava/", import.meta.url);
    const { initSync, verify_bundle } = await import(new URL("enclava_verifier_wasm.js", dir).href);
    initSync({ module: readFileSync(new URL("enclava_verifier_wasm_bg.wasm", dir)) });
    const real: typeof input = {
      origin: "https://enclava.redsh1ft.com",
      organizationId: archived.target.organization_ids[0], applicationId: archived.target.application_ids[0],
      orgKeyringSha256: archived.trusted_org_keyring_sha256[0], imageDigest: archived.target.image_digests[0],
      platform: {
        measurement: archived.amd.allowed_measurements[0], runtime_class: archived.target.runtime_classes[0],
        platform_release_version: archived.target.platform_release_versions[0],
        attestation_proxy_digest: archived.target.attestation_proxy_digests[0], caddy_digest: archived.target.caddy_digests[0],
        policy_signing_pubkey: archived.trusted_policy_signing_pubkeys[0], provenance_builder_id: archived.sigstore.provenance_builder_id,
      },
    };
    expect(readEnclavaReleaseSelector(bundle)).toEqual({ imageDigest: real.imageDigest, measurement: real.platform.measurement });
    const context = JSON.stringify({
      challenge_nonce: "26b79b3d771eac08af8ce191379b56fdee189a202eb7e4fc04e62cb894e633e8",
      expected_target_origin: real.origin, now_unix_seconds: 1796019307,
      observed_channel_spki_sha256: "618dd96567b97d3820f80a9b8200b4a303718acb6e773d072a86d84664862662",
    });
    function appraise(input: typeof real) {
      const policy = buildEnclavaVerifierPolicy(input);
      const result = JSON.parse(verify_bundle(bundle, new TextEncoder().encode(policy), context));
      expect(result.policy_sha256).toBe(hash(policy));
      return result;
    }
    const result = appraise(real);
    expect(result.verdict).toBe("PASS");
    expect(result.checks).toHaveLength(27);
    for (const check of result.checks) expect(check.outcome).toBe("PASS");
    const controls: [Partial<typeof real>, string][] = [
      [{ organizationId: node.organizationId }, "DEPLOYMENT_IDENTITY_REJECTED"],
      [{ applicationId: node.applicationId }, "DEPLOYMENT_IDENTITY_REJECTED"],
      [{ orgKeyringSha256: node.orgKeyringSha256 }, "CUSTOMER_AUTHORITY_UNTRUSTED"],
      [{ imageDigest: input.imageDigest }, "IMAGE_DIGEST_REJECTED"],
      [{ platform: { ...real.platform, measurement: platform.measurement } }, "SNP_MEASUREMENT_REJECTED"],
      [{ platform: { ...real.platform, policy_signing_pubkey: platform.policy_signing_pubkey } }, "POLICY_SIGNER_UNTRUSTED"],
    ];
    for (const [change, reason] of controls) {
      const denied = appraise({ ...real, ...change });
      expect(denied.verdict).toBe("FAIL");
      expect(denied.checks).toContainEqual(expect.objectContaining({ outcome: "FAIL", reason_code: reason }));
    }
  });
});
