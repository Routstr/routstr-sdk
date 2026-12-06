/**
 * SDK-owned rules for the supported Enclava production-kata431-2026.10.30.1
 * platform, bootstrapped from the 2026-11-30 Routstr appraisal (archived
 * policy sha256 96792bce0a59fc2bdebc72444b56e2c0722f9036c8952e85b181bb7768f602c8).
 * Sigstore keys are the public-good-instance keys. The launch measurement,
 * platform policy signer and sidecars were initially pinned from a known
 * deployment, not independently reproduced from the Routstr image. These
 * pins are an explicit SDK trust decision, not a platform vendor endorsement.
 * Rotate them by updating the SDK, never by copying values out of a live proof.
 * No node, tenant or exact deployment identity belongs in these shared rules.
 */
export interface EnclavaVerifierPolicyInput {
  readonly origin: string;
  readonly organizationId: string;
  readonly applicationId: string;
  readonly orgKeyringSha256: string;
  readonly imageDigest: string;
  readonly builderId: string;
}

// Rust consumes a u64. Do not construct this JSON by serializing JS numbers:
// 2^64-1 would become 18446744073709552000. All bits, including DEBUG, are
// masked; 196608 (0x30000) requires DEBUG off.
const AMD_POLICY_JSON = `{
  "allowed_measurements": [
    "6320ad306e4526b581ce19c818048e99ef90f0b71b6c1f5930bd4cb7fee5b57c053d0bc257e7cdb1c1105c90047fcc0e"
  ],
  "guest_policy_mask": 18446744073709551615,
  "guest_policy_value": 196608,
  "minimum_tcb": {
    "bootloader": 12,
    "fmc": 0,
    "microcode": 88,
    "snp": 28,
    "tee": 0
  },
  "revocation_max_age_seconds": 3888000,
  "trusted_ark_sha256": [
    "4c6598d19c18719c5dfd4a7d335f674e5bfe1d8f800cea2cf270c10d103db2f1"
  ]
}`;

export const ENCLAVA_PLATFORM_REQUIRED_CHECKS: readonly string[] = Object.freeze([
  "binding.challenge_nonce",
  "binding.target_origin",
  "policy.structure",
  "amd.report_structure",
  "amd.endorsements_structure",
  "binding.tls_leaf_certificate",
  "amd.certificate_chain",
  "amd.report_signature",
  "amd.vcek_binding",
  "amd.revocation.freshness",
  "amd.measurement",
  "amd.tcb",
  "amd.guest_policy",
  "binding.report_data",
  "policy.target_origin",
  "artifacts.signatures",
  "artifacts.relationships",
  "artifacts.descriptor_measurement",
  "supply_chain.image_policy",
  "platform.runtime_class",
  "platform.sidecars",
  "platform.release",
  "deployment.identity",
  "supply_chain.portable_integrity",
  "supply_chain.signatures"
]);

const SIGSTORE = {
  "fulcio_roots_der_base64": [
    "MIIB9zCCAXygAwIBAgIUALZNAPFdxHPwjeDloDwyYChAO/4wCgYIKoZIzj0EAwMwKjEVMBMGA1UEChMMc2lnc3RvcmUuZGV2MREwDwYDVQQDEwhzaWdzdG9yZTAeFw0yMTEwMDcxMzU2NTlaFw0zMTEwMDUxMzU2NThaMCoxFTATBgNVBAoTDHNpZ3N0b3JlLmRldjERMA8GA1UEAxMIc2lnc3RvcmUwdjAQBgcqhkjOPQIBBgUrgQQAIgNiAAT7XeFT4rb3PQGwS4IajtLk3/OlnpgangaBclYpsYBr5i+4ynB07ceb3LP0OIOZdxexX69c5iVuyJRQ+Hz05yi+UF3uBWAlHpiS5sh0+H2GHE7SXrk1EC5m1Tr19L9gg92jYzBhMA4GA1UdDwEB/wQEAwIBBjAPBgNVHRMBAf8EBTADAQH/MB0GA1UdDgQWBBRYwB5fkUWlZql6zJChkyLQKsXF+jAfBgNVHSMEGDAWgBRYwB5fkUWlZql6zJChkyLQKsXF+jAKBggqhkjOPQQDAwNpADBmAjEAj1nHeXZp+13NWBNa+EDsDP8G1WWg1tCMWP/WHPqpaVo0jhsweNFZgSs0eE7wYI4qAjEA2WB9ot98sIkoF3vZYdd3/VtWB5b9TNMea7Ix/stJ5TfcLLeABLE4BNJOsQ4vnBHJ"
  ],
  "fulcio_intermediates_der_base64": [
    "MIICGjCCAaGgAwIBAgIUALnViVfnU0brJasmRkHrn/UnfaQwCgYIKoZIzj0EAwMwKjEVMBMGA1UEChMMc2lnc3RvcmUuZGV2MREwDwYDVQQDEwhzaWdzdG9yZTAeFw0yMjA0MTMyMDA2MTVaFw0zMTEwMDUxMzU2NThaMDcxFTATBgNVBAoTDHNpZ3N0b3JlLmRldjEeMBwGA1UEAxMVc2lnc3RvcmUtaW50ZXJtZWRpYXRlMHYwEAYHKoZIzj0CAQYFK4EEACIDYgAE8RVS/ysH+NOvuDZyPIZtilgUF9NlarYpAd9HP1vBBH1U5CV77LSS7s0ZiH4nE7Hv7ptS6LvvR/STk798LVgMzLlJ4HeIfF3tHSaexLcYpSASr1kS0N/RgBJz/9jWCiXno3sweTAOBgNVHQ8BAf8EBAMCAQYwEwYDVR0lBAwwCgYIKwYBBQUHAwMwEgYDVR0TAQH/BAgwBgEB/wIBADAdBgNVHQ4EFgQU39Ppz1YkEZb5qNjpKFWixi4YZD8wHwYDVR0jBBgwFoAUWMAeX5FFpWapesyQoZMi0CrFxfowCgYIKoZIzj0EAwMDZwAwZAIwPCsQK4DYiZYDPIaDi5HFKnfxXx6ASSVmERfsynYBiX2X6SJRnZU84/9DZdnFvvxmAjBOt6QpBlc4J/0DxvkTCqpclvziL6BCCPnjdlIB3Pu3BxsPmygUY7Ii2zbdCdliiow="
  ],
  "trusted_fulcio_root_sha256": [
    "3ba7b6cc4e95469d4d334b49cb257ad8537076fa84b0ca87ff4ecfe6a54680c1"
  ],
  "rekor_spki_der_base64": [
    "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE2G2Y+2tabdTV5BcGiBIx0a9fAFwrkBbmLSGtks4L3qX6yYY0zufBnhC8Ur/iy55GhWP/9A/bY2LhC30M9+RYtw=="
  ],
  "certificate_identity": "https://github.com/Routstr/routstr-core/.github/workflows/enclava-deploy.yml@refs/heads/main",
  "oidc_issuer": "https://token.actions.githubusercontent.com",
  "source_repository": "Routstr/routstr-core",
  "workflow_ref": "Routstr/routstr-core/.github/workflows/enclava-deploy.yml@refs/heads/main"
};

const PLATFORM_TARGET = {
  "attestation_proxy_digests": [
    "sha256:6c43310ec0abcede1b0c4678d05983b28f2210b0d139d9f0e68a85f1ce44ff48"
  ],
  "caddy_digests": [
    "sha256:e4ab07ae747da4299053b180048b4645d4ecfbd76de06894c22aedc83c075ef6"
  ],
  "platform_release_versions": [
    "production-kata431-2026.10.30.1"
  ],
  "runtime_classes": [
    "kata-qemu-snp"
  ]
};

const PLATFORM_POLICY_SIGNER = "a30aa9b38838966d9c977cc6be20d3aa6049af3f5ee85ac9d1e29575c84953f7";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEYRING_HASH = /^[0-9a-f]{64}$/;
const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/;
const BUILDER_ID = /^https:\/\/github\.com\/Routstr\/routstr-core\/actions\/runs\/[1-9][0-9]*\/attempts\/[1-9][0-9]*$/;

export function isEnclavaBuilderId(value: unknown): value is string {
  return typeof value === "string" && BUILDER_ID.test(value);
}

/** Compatibility for the one reviewed image-only 8428. An unknown image must
 * supply its exact build run from the release authority, never the node. */
export function legacyEnclavaBuilderId(imageDigest: string): string | undefined {
  return imageDigest === "sha256:5148ebaa299b475be70dea25fe588ff5214f7d88b73666693f78ad6b8a092096"
    ? "https://github.com/Routstr/routstr-core/actions/runs/46343071604/attempts/1"
    : undefined;
}

/** Deterministic effective policy text. Only these six authenticated inputs
 * vary; the live proof cannot set *any* of its own acceptance criteria. */
export function buildEnclavaVerifierPolicy({
  origin, organizationId, applicationId, orgKeyringSha256, imageDigest, builderId,
}: EnclavaVerifierPolicyInput): string {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin) throw new TypeError("Expected a canonical HTTPS origin");
  if (typeof organizationId !== "string" || !UUID.test(organizationId)) throw new TypeError("Invalid Enclava organization ID");
  if (typeof applicationId !== "string" || !UUID.test(applicationId)) throw new TypeError("Invalid Enclava application ID");
  if (typeof orgKeyringSha256 !== "string" || !KEYRING_HASH.test(orgKeyringSha256)) throw new TypeError("Invalid Enclava keyring hash");
  if (typeof imageDigest !== "string" || !IMAGE_DIGEST.test(imageDigest)) throw new TypeError("Invalid Enclava image digest");
  if (!isEnclavaBuilderId(builderId)) throw new TypeError("Invalid Routstr CI builder ID");

  const rest = JSON.stringify({
    schema_version: "enclava-trust-policy-v1",
    label: "Routstr SDK / Enclava production-kata431",
    required_checks: ENCLAVA_PLATFORM_REQUIRED_CHECKS,
    sigstore: { ...SIGSTORE, provenance_builder_id: builderId },
    target: {
      ...PLATFORM_TARGET,
      origins: [origin],
      image_digests: [imageDigest],
      organization_ids: [organizationId],
      application_ids: [applicationId],
      // Omitted, not []: a replacement deployment of the same approved app is eligible.
      // With the v1 verifier an explicit empty deployment_ids list admits nothing.
    },
    transport: { require_tls_channel_spki: true },
    trusted_org_keyring_sha256: [orgKeyringSha256],
    trusted_policy_signing_pubkeys: [PLATFORM_POLICY_SIGNER],
  });
  // AMD_POLICY_JSON is trusted literal JSON; JSON.stringify escaped *all* variable data.
  return `{"amd":${AMD_POLICY_JSON},${rest.slice(1)}`;
}
