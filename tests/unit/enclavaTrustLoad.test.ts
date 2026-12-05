import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EnclavaAppraiseInput } from "../../client/EnclavaAttest";
import { loadEnclavaTrust, validateEnclavaTrustSpec } from "../../client/EnclavaTrustLoad";
import { enclavaTestPolicy } from "../fixtures/enclavaAppraisal";

const origin = "https://enclava.example";
const policy = enclavaTestPolicy(`sha256:${"a".repeat(64)}`);
const wasm = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const verifier = `
let wasm;
export default ({ module_or_path }) => { wasm ??= Array.from(module_or_path); };
export function verify_bundle(bundle, policy, context) {
  return {
    verdict: "PASS",
    moduleProtocol: new URL(import.meta.url).protocol,
    wasm,
    bundle: Array.from(bundle),
    policy: new TextDecoder().decode(policy),
    context: JSON.parse(context),
  };
}
`;

function specFor(js = verifier) {
  return {
    verifier: {
      jsPath: "~/verifier.js", jsSha256: sha256(js),
      wasmPath: "~/verifier.wasm", wasmSha256: sha256(wasm),
    },
    pins: [{
      origin,
      coordinate: `38421:${"b".repeat(64)}:primary`,
      releasePubkey: "c".repeat(64),
      imageRepository: "ghcr.io/routstr/core",
      policyPath: "~/policy.json",
      policySha256: sha256(policy),
      ttlMs: 0,
    }],
  };
}

describe("Enclava trust loader", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "routstr-enclava-trust-"));
    vi.stubEnv("HOME", home);
    if (process.platform === "win32") vi.stubEnv("USERPROFILE", home);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  async function writeArtifacts(js = verifier) {
    await Promise.all([
      writeFile(join(home, "verifier.js"), js),
      writeFile(join(home, "verifier.wasm"), wasm),
      writeFile(join(home, "policy.json"), policy),
    ]);
  }

  it("validates configuration without opening any of its paths", () => {
    // No files have been written in this temporary home.
    const spec = specFor();
    expect(validateEnclavaTrustSpec(spec)).toEqual(spec);
  });

  it("uses the packaged appraiser with a verified policy when no verifier override is supplied", async () => {
    const { pins } = specFor();
    await writeFile(join(home, "policy.json"), policy);
    expect(validateEnclavaTrustSpec({ pins })).toEqual({ pins });
    // The pinned-trust API must not pick up a custom module implicitly.
    vi.stubEnv("ROUTSTR_ENCLAVA_VERIFIER_MODULE", "untrusted-ambient-module");
    const [pin] = await loadEnclavaTrust({ pins });
    const policyBytes = pin.policy as Uint8Array;
    expect(new TextDecoder().decode(policyBytes)).toBe(policy);
    // Real appraisal, not a module-import smoke test: no override is present
    // in the temp HOME and the packaged verifier identifies malformed evidence.
    const bundle = Uint8Array.of(1);
    expect(await pin.appraiser({
      bundle, policy: policyBytes, policyJson: policy,
      context: { challenge_nonce: "0".repeat(64), expected_target_origin: origin,
        now_unix_seconds: 0, observed_channel_spki_sha256: "1".repeat(64) },
    })).toMatchObject({
      verdict: "FAIL", bundle_sha256: sha256(bundle), policy_sha256: sha256(policy),
      checks: expect.arrayContaining([expect.objectContaining({ id: "bundle.structure", outcome: "FAIL" })]),
    });
  });

  it("still rejects a modified policy with the packaged verifier", async () => {
    const { pins } = specFor();
    await writeFile(join(home, "policy.json"), policy + " ");
    await expect(loadEnclavaTrust({ pins })).rejects.toThrow(/SHA-256 mismatch/);
  });

  it.each([null, false, {}, { jsPath: "~/verifier.js" }])("rejects malformed verifier overrides rather than falling back", override => {
    expect(() => validateEnclavaTrustSpec({ ...specFor(), verifier: override } as never)).toThrow(TypeError);
  });

  it.each([-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])("rejects invalid ttlMs %s", ttlMs => {
    const spec = specFor();
    spec.pins[0].ttlMs = ttlMs;
    expect(() => validateEnclavaTrustSpec(spec)).toThrow(/ttlMs/);
  });

  it("rejects two pins for the same HTTPS origin before file I/O", async () => {
    const spec = specFor();
    spec.pins.push({ ...spec.pins[0], coordinate: `38421:${"d".repeat(64)}:secondary` });
    expect(() => validateEnclavaTrustSpec(spec)).toThrow(/duplicate/i);
    await expect(loadEnclavaTrust(spec)).rejects.toThrow(/duplicate/i);
  });

  it.each(["verifier.js", "verifier.wasm", "policy.json"])("rejects a hash mismatch for %s", async file => {
    // Module evaluation must not happen if either verifier file failed its hash check.
    const js = file === "policy.json" ? verifier : 'throw new Error("unverified module executed");';
    const spec = specFor(js);
    await writeArtifacts(js);
    await writeFile(join(home, file), 'throw new Error("unverified module executed"); // modified');
    await expect(loadEnclavaTrust(spec)).rejects.toThrow(/sha-?256|hash|digest/i);
  });

  it.each([
    ["default", "export function verify_bundle() {}"],
    ["verify_bundle", "export default function init() {}"],
  ])("rejects a hash-approved module missing %s", async (missing, js) => {
    await writeArtifacts(js);
    await expect(loadEnclavaTrust(specFor(js))).rejects.toThrow(new RegExp(missing));
  });

  it("initializes a fresh verifier when only the approved WASM bytes change", async () => {
    // Like wasm-bindgen, the fixture's loader keeps its first initialized module.
    const spec = specFor();
    await writeArtifacts();
    const input: EnclavaAppraiseInput = {
      bundle: Uint8Array.of(1), policy: new TextEncoder().encode(policy), policyJson: policy,
      context: { challenge_nonce: "0".repeat(64), expected_target_origin: origin,
        now_unix_seconds: 0, observed_channel_spki_sha256: "1".repeat(64) },
    };
    const [first] = await loadEnclavaTrust(spec);
    expect(await first.appraiser(input)).toMatchObject({ wasm: Array.from(wasm) });

    const rotated = Uint8Array.of(...wasm, 0, 2, 1, 120); // custom section named "x"
    await writeFile(join(home, "verifier.wasm"), rotated);
    spec.verifier.wasmSha256 = sha256(rotated);
    const [second] = await loadEnclavaTrust(spec);
    expect(await second.appraiser(input)).toMatchObject({ wasm: Array.from(rotated) });
    expect(await first.appraiser(input)).toMatchObject({ wasm: Array.from(wasm) });
  });

  it("expands ~/ and appraises with the checked JS, WASM and policy snapshots", async () => {
    const spec = specFor();
    await writeArtifacts();
    const pins = await loadEnclavaTrust(spec);
    expect(pins).toHaveLength(1);
    expect(pins[0]).toMatchObject({
      origin, coordinate: spec.pins[0].coordinate, releasePubkey: spec.pins[0].releasePubkey,
      imageRepository: spec.pins[0].imageRepository, ttlMs: 0,
    });

    // Lazy WASM initialization must not reopen an artifact after verification.
    await Promise.all(["verifier.js", "verifier.wasm", "policy.json"].map(file =>
      writeFile(join(home, file), "replaced after verification")
    ));
    const policyBytes = typeof pins[0].policy === "string" ? new TextEncoder().encode(pins[0].policy) : pins[0].policy;
    expect(new TextDecoder().decode(policyBytes)).toBe(policy);
    const input: EnclavaAppraiseInput = {
      bundle: Uint8Array.of(1, 2, 3),
      policy: policyBytes,
      policyJson: policy,
      context: {
        challenge_nonce: "0".repeat(64),
        expected_target_origin: origin,
        now_unix_seconds: 0,
        observed_channel_spki_sha256: "1".repeat(64),
      },
    };
    expect(await pins[0].appraiser(input)).toMatchObject({
      verdict: "PASS", moduleProtocol: "data:", wasm: Array.from(wasm),
      bundle: [1, 2, 3], policy, context: input.context,
    });
  });
});
