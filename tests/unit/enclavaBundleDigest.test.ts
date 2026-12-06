import { describe, expect, it } from "vitest";
import { readEnclavaReleaseSelector } from "../../client/EnclavaBundle";
import { ceV1Bytes, enclavaProofBundle, testPlatform } from "../fixtures/enclavaAppraisal";

const digest = `sha256:${"a".repeat(64)}`;

describe("proof bundle digest selector", () => {
  it("reads the signed descriptor's image digest", () => {
    expect(readEnclavaReleaseSelector(enclavaProofBundle(digest))).toEqual({ imageDigest: digest, measurement: testPlatform.measurement });
  });

  it("fails closed when the descriptor record is missing or unreadable", () => {
    expect(() => readEnclavaReleaseSelector(ceV1Bytes([["purpose", "enclava-proof-bundle"]])))
      .toThrow(/workload_artifacts_json/);
    const notJson = ceV1Bytes([["workload_artifacts_json", "not json"]]);
    expect(() => readEnclavaReleaseSelector(notJson)).toThrow(/UTF-8 JSON/);
    const noDigest = ceV1Bytes([["workload_artifacts_json", JSON.stringify({ descriptor_payload: {} })]]);
    expect(() => readEnclavaReleaseSelector(noDigest)).toThrow(/image_digest/);
    const badDigest = ceV1Bytes([["workload_artifacts_json",
      JSON.stringify({ descriptor_payload: { image_digest: "sha256:not-hex" } })]]);
    expect(() => readEnclavaReleaseSelector(badDigest)).toThrow(/image_digest/);
  });

  it("refuses a repeated descriptor record instead of picking one", () => {
    const artifacts = JSON.stringify({ descriptor_payload: { image_digest: digest } });
    const twice = ceV1Bytes([["workload_artifacts_json", artifacts], ["workload_artifacts_json", artifacts]]);
    expect(() => readEnclavaReleaseSelector(twice)).toThrow(/repeats/);
  });

  it("requires one complete supported SNP report, not a descriptor's claimed measurement", () => {
    const descriptor = ["workload_artifacts_json", JSON.stringify({ descriptor_payload: {
      image_digest: digest, measurement: testPlatform.measurement,
    } })] as const;
    for (const reports of [[], [new Uint8Array(1183)], [new Uint8Array(1184)], [new Uint8Array(1184), new Uint8Array(1184)]]) {
      expect(() => readEnclavaReleaseSelector(ceV1Bytes([descriptor, ...reports.map(r => ["snp_report", r] as const)])))
        .toThrow(/snp_report|report version/);
    }
  });

  it("refuses a truncated bundle", () => {
    const bundle = enclavaProofBundle(digest);
    expect(() => readEnclavaReleaseSelector(bundle.subarray(0, bundle.byteLength - 1))).toThrow(/CE-v1/);
  });
});
