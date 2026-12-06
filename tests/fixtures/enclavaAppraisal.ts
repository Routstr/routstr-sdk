import { enclavaSha256Hex, type EnclavaAppraiseInput } from "../../client/EnclavaAttest";
import { ENCLAVA_PLATFORM_REQUIRED_CHECKS, buildEnclavaVerifierPolicy } from "../../client/EnclavaPlatformPolicy";

// Synthetic values for injected appraisers, NOT an approved production profile.
export const testPlatform = {
  measurement: "1".repeat(96), runtime_class: "kata-qemu-snp", platform_release_version: "test-platform-1",
  attestation_proxy_digest: `sha256:${"2".repeat(64)}`, caddy_digest: `sha256:${"3".repeat(64)}`,
  policy_signing_pubkey: "4".repeat(64),
  provenance_builder_id: "https://github.com/Routstr/routstr-core/actions/runs/1234/attempts/1",
};
export const testNode = {
  organizationId: "00000000-0000-4000-8000-000000000001", applicationId: "00000000-0000-4000-8000-000000000002",
  orgKeyringSha256: "c".repeat(64),
};
export const nodeTag = (origin: string, node = testNode) =>
  ["enclava-node-v1", origin, node.organizationId, node.applicationId, node.orgKeyringSha256];
export const enclavaTestPolicy = (imageDigest: string, origin = "https://enclava.example") =>
  buildEnclavaVerifierPolicy({ imageDigest, origin, platform: testPlatform, ...testNode });

export const enclavaReleaseContent = (image: string, imageDigest: string, extras: Record<string, unknown> = {}) => JSON.stringify({
  schema: "routstr.enclava-image-release.v2", scheme: "enclava-tee", image, image_digest: imageDigest,
  platform: testPlatform, ...extras,
});

export async function passEnclavaTestAppraisal({ bundle, policy, context }: EnclavaAppraiseInput) {
  const spki = context.observed_channel_spki_sha256;
  return {
    verdict: "PASS" as const, bundle_sha256: await enclavaSha256Hex(bundle), policy_sha256: await enclavaSha256Hex(policy),
    challenge_nonce: context.challenge_nonce, target_origin: context.expected_target_origin,
    checks: [...ENCLAVA_PLATFORM_REQUIRED_CHECKS.map(id => ({ id, outcome: "PASS" })),
      { id: "transport.tls_channel_spki", outcome: "PASS", observed: spki, expected: spki }],
  };
}

/** Three-element attestation tag: the listing names the enclave, not a release. */
export const listingTag = (origin: string) => ["attestation", "enclava-tee", origin];

/** CE-v1: 2-byte BE label length, label, 4-byte BE value length, value. */
export function ceV1Bytes(records: readonly (readonly [string, string | Uint8Array])[]): Uint8Array {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  for (const [label, value] of records) {
    const labelBytes = encoder.encode(label);
    const valueBytes = typeof value === "string" ? encoder.encode(value) : value;
    const labelLength = new Uint8Array(2);
    new DataView(labelLength.buffer).setUint16(0, labelBytes.byteLength);
    const valueLength = new Uint8Array(4);
    new DataView(valueLength.buffer).setUint32(0, valueBytes.byteLength);
    parts.push(labelLength, labelBytes, valueLength, valueBytes);
  }
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.byteLength; }
  return out;
}

/** Synthetic CE-v1 records for lookup tests; the rest of the report is NOT genuine evidence. */
export function enclavaProofBundle(imageDigest: string, origin = "https://enclava.example", nonce = new Uint8Array(32)): Uint8Array {
  const report = new Uint8Array(1184);
  report[0] = 3;
  report.set(Buffer.from(testPlatform.measurement, "hex"), 0x90);
  return ceV1Bytes([
    ["purpose", "enclava-proof-bundle"], ["schema_version", "1"], ["target_origin", origin],
    ["challenge_nonce", nonce], ["created_at_unix_seconds", "0"], ["snp_report", report],
    ["tls_leaf_der", "leaf"], ["proxy_receipt_public_key", "key"], ["amd_endorsements", "endorsements"],
    ["cc_init_data_toml", ""], ["workload_artifacts_json", JSON.stringify({ descriptor_payload: { image_digest: imageDigest } })],
    ["trustee_policy_json", "{}"], ["sigstore_material", "{}"], ["provenance_oci_material", "{}"],
  ]);
}
