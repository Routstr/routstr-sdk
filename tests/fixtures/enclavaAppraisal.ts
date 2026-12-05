import { enclavaSha256Hex, type EnclavaAppraiseInput } from "../../client/EnclavaAttest";

const checks = [
  "binding.challenge_nonce", "binding.target_origin", "binding.tls_leaf_certificate", "binding.report_data",
  "amd.certificate_chain", "amd.report_signature", "amd.vcek_binding", "amd.revocation.freshness",
  "amd.measurement", "amd.tcb", "amd.guest_policy", "artifacts.signatures", "artifacts.relationships",
  "artifacts.descriptor_measurement", "supply_chain.image_policy", "supply_chain.portable_integrity",
  "supply_chain.signatures", "platform.runtime_class", "platform.sidecars", "platform.release", "deployment.identity",
];
export const enclavaTestPolicy = (digest: string) => JSON.stringify({ schema_version: "enclava-trust-policy-v1", required_checks: checks,
  target: { image_digests: [digest] }, transport: { require_tls_channel_spki: true } });

/** Signed content for a kind-8428 release: the policy travels inside the event. */
export const enclavaReleaseContent = (image: string, imageDigest: string, policy: string = enclavaTestPolicy(imageDigest)) => JSON.stringify({
  schema: "routstr.enclava-image-release.v1", scheme: "enclava-tee", image, image_digest: imageDigest,
  policy: JSON.parse(policy),
});

export async function passEnclavaTestAppraisal({ bundle, policy, context }: EnclavaAppraiseInput) {
  const spki = context.observed_channel_spki_sha256;
  return {
    verdict: "PASS" as const, bundle_sha256: await enclavaSha256Hex(bundle), policy_sha256: await enclavaSha256Hex(policy),
    challenge_nonce: context.challenge_nonce, target_origin: context.expected_target_origin,
    checks: [...checks.map(id => ({ id, outcome: "PASS" })),
      { id: "transport.tls_channel_spki", outcome: "PASS", observed: spki, expected: spki }],
  };
}
