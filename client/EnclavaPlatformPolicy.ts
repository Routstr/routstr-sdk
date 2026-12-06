/** Six node-independent platform facts and the exact CI run, approved once
 * as part of the Routstr team's signed, versioned image release. */
export interface EnclavaReleasePlatform {
  readonly measurement: string;
  readonly runtime_class: string;
  readonly platform_release_version: string;
  readonly attestation_proxy_digest: string;
  readonly caddy_digest: string;
  readonly policy_signing_pubkey: string;
  readonly provenance_builder_id: string;
}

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

// SDK global security baseline. Initial Genoa ARK, guest policy, TCB, CRL age
// and Sigstore public-good keys are recorded in the 2026-11-30 policy, sha256
// 96792bce0a59fc2bdebc72444b56e2c0722f9036c8952e85b181bb7768f602c8. The
// numbers are admission choices, not a claim to track new AMD advisories.
const AMD_BASELINE = {
  trusted_ark_sha256: ["4c6598d19c18719c5dfd4a7d335f674e5bfe1d8f800cea2cf270c10d103db2f1"],
  minimum_tcb: { bootloader: 12, fmc: 0, microcode: 88, snp: 28, tee: 0 },
  revocation_max_age_seconds: 3888000,
  guest_policy_value: 196608, // 0x30000; DEBUG off, full u64 mask below.
};

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const PLATFORM_FIELDS = {
  measurement: /^[0-9a-f]{96}$/,
  runtime_class: /^[a-z0-9][a-z0-9._-]{0,127}$/,
  platform_release_version: /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/,
  attestation_proxy_digest: DIGEST,
  caddy_digest: DIGEST,
  policy_signing_pubkey: /^[0-9a-f]{64}$/,
  provenance_builder_id: /^https:\/\/github\.com\/Routstr\/routstr-core\/actions\/runs\/[1-9][0-9]*\/attempts\/[1-9][0-9]*$/,
} satisfies Record<keyof EnclavaReleasePlatform, RegExp>;

/** A narrow wire format, not a place to splice in an arbitrary verifier policy. */
export function parseEnclavaReleasePlatform(value: unknown): EnclavaReleasePlatform {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Missing Enclava release platform");
  if (Object.keys(value).some(key => !Object.hasOwn(PLATFORM_FIELDS, key))) throw new TypeError("Unknown Enclava release platform field");
  const parsed = {} as Record<keyof EnclavaReleasePlatform, string>;
  for (const key of Object.keys(PLATFORM_FIELDS) as (keyof EnclavaReleasePlatform)[]) {
    const field = Object.getOwnPropertyDescriptor(value, key)?.value;
    if (typeof field !== "string" || !PLATFORM_FIELDS[key].test(field)) throw new TypeError(`Invalid Enclava release platform.${key}`);
    parsed[key] = field;
  }
  return Object.freeze(parsed);
}

export const ENCLAVA_POLICY_SCHEMA = "enclava-trust-policy-v1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEYRING_HASH = /^[0-9a-f]{64}$/;

/** Node scope comes exclusively from the pinned operator's signed listing,
 * never from the bundle to be appraised. The image release remains reusable
 * across node operators. Deploy IDs intentionally don't participate. */
export function buildEnclavaVerifierPolicy({ origin, imageDigest, platform, organizationId, applicationId, orgKeyringSha256 }: {
  readonly origin: string;
  readonly imageDigest: string;
  readonly platform: EnclavaReleasePlatform;
  readonly organizationId: string;
  readonly applicationId: string;
  readonly orgKeyringSha256: string;
}): string {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin) throw new TypeError("Expected a canonical HTTPS origin");
  if (typeof imageDigest !== "string" || !DIGEST.test(imageDigest)) throw new TypeError("Invalid Enclava image digest");
  if (typeof organizationId !== "string" || !UUID.test(organizationId)) throw new TypeError("Invalid Enclava organization ID");
  if (typeof applicationId !== "string" || !UUID.test(applicationId)) throw new TypeError("Invalid Enclava application ID");
  if (typeof orgKeyringSha256 !== "string" || !KEYRING_HASH.test(orgKeyringSha256)) throw new TypeError("Invalid Enclava keyring fingerprint");
  const p = parseEnclavaReleasePlatform(platform);
  const amd = JSON.stringify({ ...AMD_BASELINE, allowed_measurements: [p.measurement] });
  const rest = JSON.stringify({
    schema_version: ENCLAVA_POLICY_SCHEMA,
    label: "Routstr SDK / Enclava image release",
    required_checks: ENCLAVA_PLATFORM_REQUIRED_CHECKS,
    sigstore: { ...SIGSTORE, provenance_builder_id: p.provenance_builder_id },
    target: {
      origins: [origin],
      organization_ids: [organizationId],
      application_ids: [applicationId],
      image_digests: [imageDigest],
      runtime_classes: [p.runtime_class],
      platform_release_versions: [p.platform_release_version],
      attestation_proxy_digests: [p.attestation_proxy_digest],
      caddy_digests: [p.caddy_digest],
    },
    transport: { require_tls_channel_spki: true },
    trusted_org_keyring_sha256: [orgKeyringSha256],
    trusted_policy_signing_pubkeys: [p.policy_signing_pubkey],
  });
  // 2^64-1 as literal digits: a JS number would round the mask and break Rust
  // u64 parsing. All variable values were escaped separately by JSON.stringify.
  return `{"amd":{"guest_policy_mask":18446744073709551615,${amd.slice(1)},${rest.slice(1)}`;
}
