import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Exercise the release tarball, not workspace resolution, a locally installed
// verifier, or a stub. A malformed proof produces a real, deterministic FAIL.
test("the packed SDK lazily ships a standalone verifier for JS hosts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sdk-enclava-pack-"));
  const pkg = join(dir, "node_modules/@routstr/sdk");
  const probe = `
    import { createWasmEnclavaAppraiser } from '@routstr/sdk/enclava';
    const bytes = new TextEncoder().encode('{}');
    const result = await createWasmEnclavaAppraiser()({
      bundle: bytes, policy: bytes, policyJson: '{}',
      context: { challenge_nonce: 'ab'.repeat(32), expected_target_origin: 'https://example.test',
        now_unix_seconds: 1, observed_channel_spki_sha256: null }
    });
    if (result.verdict !== 'FAIL' || !result.checks.some(c => c.reason_code === 'MALFORMED_BUNDLE'))
      throw Error('expected the real verifier to reject the malformed bundle');
    console.log('packaged appraisal OK');`;
  const env = { ...process.env };
  delete env.ROUTSTR_ENCLAVA_VERIFIER_MODULE;
  const run = (exe: string, args: string[], cwd = dir) =>
    execFileSync(exe, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  try {
    const [pack] = JSON.parse(run("npm", ["pack", "--offline", "--json", "--pack-destination", dir], join(import.meta.dir, "../..")));
    await mkdir(pkg, { recursive: true });
    run("tar", ["-xzf", join(dir, pack.filename), "-C", pkg, "--strip-components=1"]);
    expect(pack.files.map((file: { path: string }) => file.path)).not.toContain("dist/enclava-verifier/README.md");
    for (const file of ["LICENSE", "THIRD-PARTY-NOTICES.txt"]) {
      expect((await readFile(join(pkg, "dist/enclava-verifier", file))).length).toBeGreaterThan(0);
    }
    await writeFile(join(dir, "probe.mjs"), probe);
    expect(run("node", ["probe.mjs"])).toContain("packaged appraisal OK");
    expect(run(process.execPath, ["probe.mjs"])).toContain("packaged appraisal OK");
    const cjs = probe.replace("import { createWasmEnclavaAppraiser } from '@routstr/sdk/enclava';",
      "const { createWasmEnclavaAppraiser } = require('@routstr/sdk/enclava');");
    expect(run("node", ["-e", `(async () => { ${cjs} })()`])).toContain("packaged appraisal OK");

    // Literal dynamic import lets browser bundlers isolate the binary in a
    // deferred chunk. No Node builtins or wasm asset plugins are needed.
    run(process.execPath, ["build", "probe.mjs", "--target=browser", "--splitting", "--outdir=web"]);
    const webEntry = await readFile(join(dir, "web/probe.js"), "utf8");
    expect(webEntry).toContain("import(");
    expect(webEntry).not.toContain("AGFzbQ"); // base64 WASM magic
    run(process.execPath, ["build", "probe.mjs", "--compile", "--outfile=probe-bin"]);
    await rm(join(dir, "node_modules"), { recursive: true });
    expect(run(join(dir, "probe-bin"), [])).toContain("packaged appraisal OK");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
