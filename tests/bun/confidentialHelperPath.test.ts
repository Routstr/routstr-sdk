/**
 * Under Bun `import.meta.dir` is always set: the repo-relative development
 * build of cu-prover must be taken only when it exists, so that a cu-prover
 * and cu-2pc installed on PATH are found (routstrd runs on Bun).
 */
import { test, expect } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CU_PROVER_ENV_VARS, resolveProverPath } from "../../client/confidential/prover";
import { CU_2PC_ENV_VARS, requireHelperBinaries, resolveTwoPcPath } from "../../client/confidential/twopc";

test("cu-prover and cu-2pc on PATH are found when no development build exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "cu-path-"));
  const saved = { PATH: process.env.PATH } as Record<string, string | undefined>;
  for (const k of [...CU_PROVER_ENV_VARS, ...CU_2PC_ENV_VARS]) saved[k] = process.env[k];
  try {
    for (const name of ["cu-prover", "cu-2pc"]) {
      writeFileSync(join(dir, name), "#!/bin/sh\nexit 0\n");
      chmodSync(join(dir, name), 0o755);
    }
    for (const k of [...CU_PROVER_ENV_VARS, ...CU_2PC_ENV_VARS]) delete process.env[k];
    process.env.PATH = `${dir}:${saved.PATH}`;
    expect(resolveProverPath()).toBe("cu-prover");
    expect(resolveTwoPcPath()).toBe("cu-2pc");
    expect(() => requireHelperBinaries({ proverPath: resolveProverPath() })).not.toThrow();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
