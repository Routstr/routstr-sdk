import { EnclavaPolicyError } from "./EnclavaRelease";

const MAX_BUNDLE_BYTES = 1_048_576;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
/** CE-v1 record that carries the signed deployment descriptor. */
const DESCRIPTOR_RECORD = "workload_artifacts_json";

/**
 * Read the image digest a proof bundle's signed descriptor claims.
 *
 * This is a **selector only**: it decides which team-signed release to look up,
 * and it is untrusted input. Everything the appraisal expects still comes from
 * the selected release, whose policy pins `target.image_digests` to this digest,
 * so a bundle that claims an unapproved or mismatched digest fails
 * `supply_chain.image_policy` or `amd.measurement`.
 */
export function readEnclavaBundleImageDigest(bundle: Uint8Array): string {
  if (bundle.byteLength > MAX_BUNDLE_BYTES) {
    throw new EnclavaPolicyError("Proof bundle exceeds the CE-v1 size limit");
  }
  const descriptor = readCeV1Record(bundle, DESCRIPTOR_RECORD);
  if (!descriptor) {
    throw new EnclavaPolicyError(`Proof bundle has no ${DESCRIPTOR_RECORD} record to select a release by`);
  }
  let artifacts: unknown;
  try {
    artifacts = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(descriptor));
  } catch (cause) {
    throw new EnclavaPolicyError("Proof bundle descriptor is not valid UTF-8 JSON", { cause });
  }
  const payload = (artifacts as { descriptor_payload?: unknown } | null)?.descriptor_payload;
  const digest = (payload as { image_digest?: unknown } | null | undefined)?.image_digest;
  if (typeof digest !== "string" || !DIGEST.test(digest)) {
    throw new EnclavaPolicyError("Proof bundle descriptor has no readable image_digest");
  }
  return digest;
}

/** CE-v1: 2-byte big-endian label length, label, 4-byte big-endian value length, value. */
function readCeV1Record(bytes: Uint8Array, wanted: string): Uint8Array | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  let found: Uint8Array | undefined;
  while (offset < bytes.byteLength) {
    if (offset + 2 > bytes.byteLength) throw malformed();
    const labelLength = view.getUint16(offset);
    offset += 2;
    if (offset + labelLength + 4 > bytes.byteLength) throw malformed();
    const label = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(offset, offset + labelLength));
    offset += labelLength;
    const valueLength = view.getUint32(offset);
    offset += 4;
    if (offset + valueLength > bytes.byteLength) throw malformed();
    const value = bytes.subarray(offset, offset + valueLength);
    offset += valueLength;
    if (label === wanted) {
      // A repeated record would let this selector read a different descriptor
      // than the verifier.
      if (found) throw new EnclavaPolicyError(`Proof bundle repeats the ${wanted} record`);
      found = value;
    }
  }
  return found;
}

function malformed(): EnclavaPolicyError {
  return new EnclavaPolicyError("Proof bundle is not valid CE-v1");
}
