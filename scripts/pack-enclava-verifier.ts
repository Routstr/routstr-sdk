import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";

// Build one lazy, self-contained ESM chunk. A static dynamic import lets web
// bundlers split it and lets `bun build --compile` include it without a sidecar.
// Never download or execute a third-party verifier during the package build.
export async function packEnclavaVerifier() {
  const source = "vendor/enclava";
  const dest = "dist/enclava-verifier";
  const checked = async (file: string, expected: string) => {
    const bytes = await readFile(`${source}/${file}`);
    if (createHash("sha256").update(bytes).digest("hex") !== expected) {
      throw new Error(`Unexpected vendored Enclava verifier digest: ${file}`);
    }
    return bytes;
  };
  const js = await checked("enclava_verifier_wasm.js", "5b86159c41f4df313ab8bc32da6a822f5a6c1cbca6e4d9a936f8402b22d11b38");
  const wasm = await checked("enclava_verifier_wasm_bg.wasm", "72ca7fe1f940822a13f83d71261935e8da29b9b305aefbedc9da76b26c599548");
  // Replace wasm-bindgen's default network/filesystem asset lookup only. The
  // pinned generator output above guarantees the exact substitution target.
  const lookup = "new URL('enclava_verifier_wasm_bg.wasm', import.meta.url)";
  const glue = js.toString("utf8");
  if (!glue.includes(lookup)) throw new Error("Unrecognized wasm-bindgen loader");
  const bytes = `Uint8Array.from(atob("${wasm.toString("base64")}"), c => c.charCodeAt(0))`;
  await mkdir(dest, { recursive: true });
  await writeFile(`${dest}/index.mjs`, glue.replace(lookup, bytes));
  for (const file of ["LICENSE", "README.md", "THIRD-PARTY-NOTICES.txt"]) {
    await copyFile(`${source}/${file}`, `${dest}/${file}`);
  }
}
