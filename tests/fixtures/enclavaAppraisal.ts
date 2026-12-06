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
