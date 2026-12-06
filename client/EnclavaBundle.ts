import { EnclavaPolicyError } from "./EnclavaRelease";

const MAX_BUNDLE_BYTES = 1_048_576;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const DESCRIPTOR_RECORD = "workload_artifacts_json";
const REPORT_RECORD = "snp_report";
// AMD SNP attestation report ABI (versions 2–5 supported by the bundled verifier).
const REPORT_BYTES = 1184, MEASUREMENT_OFFSET = 0x90, MEASUREMENT_BYTES = 48;

/** Unverified lookup hints only. The WASM verifier authenticates these same
 * bytes against both values in the team-signed release, not against themselves. */
export function readEnclavaReleaseSelector(bundle: Uint8Array): { imageDigest: string; measurement: string } {
  if (bundle.byteLength > MAX_BUNDLE_BYTES) {
    throw new EnclavaPolicyError("Proof bundle exceeds the CE-v1 size limit");
  }
  const records = readSelectorRecords(bundle);
  const descriptor = records.get(DESCRIPTOR_RECORD);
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
  const report = records.get(REPORT_RECORD);
  if (report?.byteLength !== REPORT_BYTES) throw new EnclavaPolicyError("Proof bundle requires a 1184-byte snp_report");
  const version = new DataView(report.buffer, report.byteOffset, report.byteLength).getUint32(0, true);
  if (version < 2 || version > 5) throw new EnclavaPolicyError(`Unsupported SNP report version ${version}`);
  const measurement = Array.from(report.subarray(MEASUREMENT_OFFSET, MEASUREMENT_OFFSET + MEASUREMENT_BYTES),
    byte => byte.toString(16).padStart(2, "0")).join("");
  return { imageDigest: digest, measurement };
}

/** CE-v1: 2-byte big-endian label length, label, 4-byte big-endian value length, value. */
function readSelectorRecords(bytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  const found = new Map<string, Uint8Array>();
  const decoder = new TextDecoder();
  while (offset < bytes.byteLength) {
    if (offset + 2 > bytes.byteLength) throw malformed();
    const labelLength = view.getUint16(offset);
    offset += 2;
    if (offset + labelLength + 4 > bytes.byteLength) throw malformed();
    const label = decoder.decode(bytes.subarray(offset, offset + labelLength));
    offset += labelLength;
    const valueLength = view.getUint32(offset);
    offset += 4;
    if (offset + valueLength > bytes.byteLength) throw malformed();
    const value = bytes.subarray(offset, offset + valueLength);
    offset += valueLength;
    if (label === DESCRIPTOR_RECORD || label === REPORT_RECORD) {
      // A repeated record would let this selector read a different descriptor
      // than the verifier.
      if (found.has(label)) throw new EnclavaPolicyError(`Proof bundle repeats the ${label} record`);
      found.set(label, value);
    }
  }
  return found;
}

function malformed(): EnclavaPolicyError {
  return new EnclavaPolicyError("Proof bundle is not valid CE-v1");
}
