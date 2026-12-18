import { describe, expect, test } from "bun:test";

// Source entrypoints share a module graph and cannot reproduce independently
// bundled classes. This suite must always exercise the built package.
const paths = ["../../dist/index.mjs", "../../dist/bun.mjs"] as const;
for (const path of paths) {
  if (!await Bun.file(new URL(path, import.meta.url)).exists()) {
    throw new Error(`Missing ${path}; run bun run build first`);
  }
}
const root = await import("../../dist/index.mjs");
const bun = await import("../../dist/bun.mjs");

const baseUrl = "https://provider.example";

function errorCases(from: typeof root, to: typeof root) {
  return [
    ["ProviderPrewriteError", new from.ProviderPrewriteError("before write"), to.isProviderPrewriteError],
    ["ProviderDeadlineError", new from.ProviderDeadlineError("deadline"), to.isProviderDeadlineError],
    ["ProviderMintBalanceError", new from.ProviderMintBalanceError(10, 5, baseUrl, []), to.isProviderMintBalanceError],
    ["RefundPendingKeyError", new from.RefundPendingKeyError(baseUrl), to.isRefundPendingKeyError],
    ["ProviderTopUpUnresolvedError", new from.ProviderTopUpUnresolvedError(baseUrl), to.isProviderTopUpUnresolvedError],
    ["InsufficientBalanceError", new from.InsufficientBalanceError(10, 5), to.isInsufficientBalanceError],
    ["EnclavaProviderPrewriteError", new from.EnclavaProviderPrewriteError("ENCLAVA_CHANNEL_UNVERIFIED", "no channel binding"), to.isEnclavaPrewriteError],
    ["EnclavaNotEligibleError", new from.EnclavaNotEligibleError("required", "no-enclave-claim", baseUrl), to.isEnclavaNotEligibleError],
  ] as const;
}

for (const [direction, from, to] of [["root → bun", root, bun], ["bun → root", bun, root]] as const) {
  describe(direction, () => {
    for (const [className, error, predicate] of errorCases(from, to)) {
      test(`${className} is recognized across bundles by its brand`, () => {
        expect(from[className]).not.toBe(to[className]);
        expect(Reflect.get(error, Symbol.for(`@routstr/sdk/${className}`))).toBe(true);
        expect(predicate(error)).toBe(true);
        // A name-only predicate would still pass most cross-bundle cases.
        error.name = "renamed for brand check";
        expect(predicate(error)).toBe(true);
      });
    }

    test("preserves base error matches without misclassifying plain prewrite as appraisal", () => {
      const appraisal = new from.EnclavaProviderPrewriteError("ENCLAVA_POLICY_MISMATCH", "policy mismatch");
      const mint = new from.ProviderMintBalanceError(10, 5, baseUrl, []);
      expect(to.isProviderPrewriteError(appraisal)).toBe(true);
      expect(to.isInsufficientBalanceError(mint)).toBe(true);
      expect(to.isEnclavaPrewriteError(new from.ProviderPrewriteError("invalid URL"))).toBe(false);
      expect(to.isEnclavaPrewriteError({ name: "EnclavaProviderPrewriteError" })).toBe(false);
      expect(to.isProviderPrewriteError({ name: "ProviderPrewriteError" })).toBe(false);
    });
  });
}
