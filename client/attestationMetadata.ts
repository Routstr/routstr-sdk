import type { AttestationMetadata } from "../core/types";
export type { AttestationMetadata } from "../core/types";

// The public Response property is for API consumers; accounting provenance
// lives here, not in response.body, response.headers, or arbitrary properties.
// Independently bundled public entrypoints must consult the same provenance
// for a Response passed between them. The registry is realm-local, and weak
// keys allow both the Response and its proof to be collected after use.
const registryKey = Symbol.for("@routstr/sdk:verified-response-attestations:v1");
const realm = globalThis as typeof globalThis & {
  [registryKey]?: WeakMap<Response, AttestationMetadata>;
};
const verified = realm[registryKey] ?? new WeakMap<Response, AttestationMetadata>();
if (!realm[registryKey]) Object.defineProperty(realm, registryKey, { value: verified });

function bind(response: Response, attestation: AttestationMetadata): void {
  if (verified.get(response) === attestation) return;
  Object.defineProperty(response, "attestation", {
    value: attestation,
    configurable: false,
    enumerable: false,
    writable: false,
  });
  verified.set(response, attestation);
}

/** Transport-only: attach the successful appraisal for the socket that returned this response. */
export function setAttestationMetadata(response: Response, metadata: AttestationMetadata): void {
  bind(response, Object.freeze({
    bundle_sha256: metadata.bundle_sha256,
    policy_sha256: metadata.policy_sha256,
    channel_spki_sha256: metadata.channel_spki_sha256,
    ...(metadata.listing_id ? { listing_id: metadata.listing_id } : {}),
    ...(metadata.release_id ? { release_id: metadata.release_id } : {}),
  }));
}

export function getAttestationMetadata(response: Response): AttestationMetadata | undefined {
  return verified.get(response);
}

/** Preserve provenance when the SDK wraps an existing response's body or headers. */
export function copyAttestationMetadata(source: Response, target: Response): void {
  const attestation = verified.get(source);
  if (attestation) bind(target, attestation);
}

export function usageAttestationMetadata(response: Response): { attestation?: AttestationMetadata } {
  const attestation = verified.get(response);
  return attestation ? { attestation } : {};
}
