import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildEnclavaVerifierPolicy,
  parseEnclavaReleasePlatform,
  PORTABLE_ENCLAVA_POLICY_SCHEMA,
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
const input = { origin: "https://node.example", imageDigest: `sha256:${"5".repeat(64)}`, platform };
const archived = JSON.parse(readFileSync(new URL("../fixtures/enclava-routstr-core-policy.json", import.meta.url), "utf8"));
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

describe("portable verifier policy", () => {
  it("sets only image-specific facts from the team; no tenant pins or unrestricted policy override", () => {
    const text = buildEnclavaVerifierPolicy(input);
    expect(JSON.parse(text)).toEqual({
      schema_version: PORTABLE_ENCLAVA_POLICY_SCHEMA,
      label: expect.any(String),
      amd: { ...archived.amd, allowed_measurements: [platform.measurement] },
      sigstore: { ...archived.sigstore, provenance_builder_id: platform.provenance_builder_id },
      transport: { require_tls_channel_spki: true },
      trusted_policy_signing_pubkeys: [platform.policy_signing_pubkey],
      target: {
        origins: [input.origin], image_digests: [input.imageDigest],
        runtime_classes: [platform.runtime_class], platform_release_versions: [platform.platform_release_version],
        attestation_proxy_digests: [platform.attestation_proxy_digest], caddy_digests: [platform.caddy_digest],
      },
      required_checks: archived.required_checks.map((id: string) =>
        id === "deployment.identity" ? "deployment.platform_authorization" : id),
    });
    expect(text).toContain('"guest_policy_mask":18446744073709551615,');
    expect(hash(text)).toBe("a6eeb6271607acb851c69329345085270825f03d2e2367862b04e73ee9eb535f");
    const withAttribution = { ...input, organizationId: "anything", orgKeyringSha256: "anything", deploymentId: "anything" };
    expect(buildEnclavaVerifierPolicy(withAttribution)).toBe(text);
  });

  it("two different nodes may point at exactly the same team release", () => {
    const a = JSON.parse(buildEnclavaVerifierPolicy(input));
    const b = JSON.parse(buildEnclavaVerifierPolicy({ ...input, origin: "https://other.example" }));
    expect(b.target.origins).toEqual(["https://other.example"]);
    expect({ ...b, target: { ...b.target, origins: a.target.origins } }).toEqual(a);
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

  it("the shipped verifier rejects the new portable policy schema; no synthetic tenant fallback", async () => {
    const dir = new URL("../../vendor/enclava/", import.meta.url);
    const { initSync, verify_bundle } = await import(new URL("enclava_verifier_wasm.js", dir).href);
    initSync({ module: readFileSync(new URL("enclava_verifier_wasm_bg.wasm", dir)) });
    const policy = buildEnclavaVerifierPolicy(input);
    // Bundle validity is independent of parsing the policy: ask specifically
    // for the WASM's policy.structure verdict, not merely an overall failure.
    const got = JSON.parse(verify_bundle(new Uint8Array(), new TextEncoder().encode(policy), JSON.stringify({
      challenge_nonce: "0".repeat(64), expected_target_origin: input.origin, now_unix_seconds: 1,
      observed_channel_spki_sha256: "1".repeat(64),
    })));
    expect(got.verdict).toBe("FAIL");
    expect(got.policy_sha256).toBe(hash(policy));
    expect(got.checks).toContainEqual(expect.objectContaining({
      id: "policy.structure", outcome: "FAIL", reason_code: "MALFORMED_POLICY",
    }));
  });
});
