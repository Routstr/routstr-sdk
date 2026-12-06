import { describe, expect, it } from "vitest";
import { readEnclavaBundleImageDigest } from "../../client/EnclavaBundle";
import { ceV1Bytes, enclavaProofBundle } from "../fixtures/enclavaAppraisal";

const digest = `sha256:${"a".repeat(64)}`;

describe("proof bundle digest selector", () => {
  it("reads the signed descriptor's image digest", () => {
    expect(readEnclavaBundleImageDigest(enclavaProofBundle(digest))).toBe(digest);
  });

  it("fails closed when the descriptor record is missing or unreadable", () => {
    expect(() => readEnclavaBundleImageDigest(ceV1Bytes([["purpose", "enclava-proof-bundle"]])))
      .toThrow(/workload_artifacts_json/);
    const notJson = ceV1Bytes([["workload_artifacts_json", "not json"]]);
    expect(() => readEnclavaBundleImageDigest(notJson)).toThrow(/UTF-8 JSON/);
    const noDigest = ceV1Bytes([["workload_artifacts_json", JSON.stringify({ descriptor_payload: {} })]]);
    expect(() => readEnclavaBundleImageDigest(noDigest)).toThrow(/image_digest/);
    const badDigest = ceV1Bytes([["workload_artifacts_json",
      JSON.stringify({ descriptor_payload: { image_digest: "sha256:not-hex" } })]]);
    expect(() => readEnclavaBundleImageDigest(badDigest)).toThrow(/image_digest/);
  });

  it("refuses a repeated descriptor record instead of picking one", () => {
    const artifacts = JSON.stringify({ descriptor_payload: { image_digest: digest } });
    const twice = ceV1Bytes([["workload_artifacts_json", artifacts], ["workload_artifacts_json", artifacts]]);
    expect(() => readEnclavaBundleImageDigest(twice)).toThrow(/repeats/);
  });

  it("refuses a truncated bundle", () => {
    const bundle = enclavaProofBundle(digest);
    expect(() => readEnclavaBundleImageDigest(bundle.subarray(0, bundle.byteLength - 1))).toThrow(/CE-v1/);
  });
});
