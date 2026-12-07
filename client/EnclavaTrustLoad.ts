import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { createBundledEnclavaAppraiser } from "./EnclavaAttest";
import { validatePinIdentity } from "./EnclavaRelease";
import type { EnclavaProviderPin } from "./EnclavaTrustNode";
import { createNodeEnclavaAppraiser } from "./NodeEnclavaTransport";

export interface EnclavaTrustSpec {
  /** Omit to use the SDK's packaged verifier; overrides must pin both files. */
  verifier?: { jsPath: string; jsSha256: string; wasmPath: string; wasmSha256: string };
  /** Pins carry identity only: the signed release supplies the portable platform profile. */
  pins: Array<Pick<EnclavaProviderPin, "origin" | "coordinate" | "releasePubkey" | "imageRepository" | "ttlMs">>;
}

function checkFile(path: string, hash: string): void {
  if (typeof path !== "string" || !path.trim() || path.includes("\0")) throw new TypeError("Expected an artifact path");
  if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) throw new TypeError("Expected a lowercase SHA-256 digest");
}

/** Validate host-supplied configuration without opening files or executing code. */
export function validateEnclavaTrustSpec(spec: EnclavaTrustSpec): EnclavaTrustSpec {
  if (!Array.isArray(spec?.pins)) throw new TypeError("Expected Enclava pins");
  let verifier: EnclavaTrustSpec["verifier"];
  if (spec.verifier !== undefined) {
    if (!spec.verifier || typeof spec.verifier !== "object") throw new TypeError("Expected an Enclava verifier override");
    const { jsPath, jsSha256, wasmPath, wasmSha256 } = spec.verifier;
    checkFile(jsPath, jsSha256);
    checkFile(wasmPath, wasmSha256);
    verifier = { jsPath, jsSha256, wasmPath, wasmSha256 };
  }
  const origins = new Set<string>();
  const pins = spec.pins.map(pin => {
    if ("policyPath" in pin || "policySha256" in pin) throw new TypeError("Remove policyPath/policySha256: Enclava pins no longer use local policy files");
    const { origin, coordinate, releasePubkey, imageRepository, ttlMs } = pin;
    const identity = { origin, coordinate, releasePubkey, imageRepository };
    validatePinIdentity(identity);
    if (origins.has(origin)) throw new TypeError(`Duplicate Enclava provider pin: ${origin}`);
    origins.add(origin);
    if (ttlMs !== undefined && (!Number.isSafeInteger(ttlMs) || ttlMs < 0)) throw new TypeError("Expected nonnegative ttlMs");
    return { ...identity, ...(ttlMs === undefined ? {} : { ttlMs }) };
  });
  return { ...(verifier && { verifier }), pins };
}

async function verifiedFile(path: string, digest: string) {
  const bytes = await readFile(path.startsWith("~/") ? resolve(homedir(), `./${path.slice(2)}`) : resolve(path));
  if (createHash("sha256").update(bytes).digest("hex") !== digest) throw new Error(`SHA-256 mismatch: ${path}`);
  return bytes;
}

async function loadVerifierOverride(verifier: NonNullable<EnclavaTrustSpec["verifier"]>) {
  const [js, wasm] = await Promise.all([
    verifiedFile(verifier.jsPath, verifier.jsSha256), verifiedFile(verifier.wasmPath, verifier.wasmSha256),
  ]);
  // wasm-bindgen caches its initialized binary inside the JS module. Give a
  // rotated binary its own module even when its loader bytes are unchanged.
  const module = await import(`data:text/javascript;wasm-sha256=${verifier.wasmSha256};base64,${js.toString("base64")}`);
  if (typeof module.default !== "function" || typeof module.verify_bundle !== "function") {
    throw new TypeError("Verified Enclava loader must export default and verify_bundle functions");
  }
  return createNodeEnclavaAppraiser(module, wasm);
}

/**
 * Resolve the verifier and return transport pins. Policies are not loaded here:
 * the SDK combines its own baseline with the signed release profile at request time.
 * A leading ~/ in a verifier override uses the home directory; other relative
 * paths use process.cwd().
 */
export async function loadEnclavaTrust(input: EnclavaTrustSpec): Promise<EnclavaProviderPin[]> {
  const { verifier, pins } = validateEnclavaTrustSpec(input);
  const appraiser = verifier ? await loadVerifierOverride(verifier) : createBundledEnclavaAppraiser();
  return pins.map(identity => ({ ...identity, appraiser }));
}
