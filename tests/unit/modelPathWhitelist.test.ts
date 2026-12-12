import { describe, expect, it } from "vitest";
import {
  parseModelPathWhitelist, normalizeRoute, modelPathPolicyFor, parseModelPathDocument,
  projectModelPathDocument, documentEntryFor, isUnpinnedEntry,
} from "../../core/modelPathWhitelist";
import { resolveModelPathSelectors } from "../../utils/modelPaths";

const route = { url: "https://upstream.example/v1" };
const parse = (models: unknown, extra = {}) =>
  parseModelPathWhitelist(JSON.stringify({ models, ...extra }), {});

describe("model path policy contract", () => {
  it.each([null, [], {}, { models: null }, { models: [] }, { models: {}, version: 2 }])(
    "rejects malformed envelopes %j", content => {
      expect(() => parseModelPathWhitelist(JSON.stringify(content), {})).toThrow();
    });
  it("rejects invalid JSON", () => expect(() => parseModelPathWhitelist("{", {})).toThrow());
  it.each([
    { "": { routes: [route] } }, { " ": { routes: [route] } },
    JSON.parse('{"__proto__":{"routes":[]}}'), { constructor: { routes: [route] } },
    { prototype: { routes: [route] } }, { x: null }, { x: [] }, { x: {} },
    { x: { routes: [] } }, { x: { routes: [null] } }, { x: { routes: [[]] } },
    { x: { routes: [{ url: "" }] } }, { x: { routes: [{ url: "ftp://example.com" }] } },
    { x: { routes: [{ url: "/relative" }] } }, { x: { routes: [{ url: "https:relative" }] } }, { x: { routes: [{ ...route, endpoint: " " }] } },
    { x: { routes: [{ ...route, endpoint: null }] } },
    { x: { routes: [route], nodes: "https://node.example" } },
    { x: { routes: [route], nodes: [""] } }, { x: { routes: [route], nodes: ["node.example"] } },
    { x: { routes: [route], nodes: ["ftp://node.example"] } },
  ])("rejects invalid policies %j", models => expect(() => parse(models)).toThrow());

  it("enforces all caps before deduplication", () => {
    expect(() => parse(Object.fromEntries(Array.from({ length: 101 }, (_,i) => [`m${i}`, { routes: [route] }])))).toThrow();
    expect(() => parse({ x: { routes: Array(201).fill(route) } })).toThrow();
    expect(() => parse({ x: { routes: [route], nodes: Array(51).fill("https://node.example") } })).toThrow();
  });

  it("rejects normalized/mapped collisions and resolves variant keys", () => {
    expect(() => parse({ X: { routes: [route] }, x: { routes: [route] } })).toThrow();
    expect(() => parseModelPathWhitelist(JSON.stringify({ models: {
      variant: { routes: [route] }, canonical: { routes: [route] },
    } }), { variant: "canonical" })).toThrow();
    const policy = parse({ variant: { routes: [route] } });
    expect(modelPathPolicyFor("canonical", policy, { variant: "canonical" })).toEqual(policy.variant);
    expect(modelPathPolicyFor(" Variant ", policy, { variant: "canonical" })).toEqual(policy.variant);
    expect(modelPathPolicyFor("constructor", policy, {})).toBeUndefined();
  });

  it("preserves exact case-sensitive mapping identities for lookup and collisions", () => {
    const mappings = { variant: "Canonical" };
    const policy = parseModelPathWhitelist(JSON.stringify({ models: { variant: { routes: [route] } } }), mappings);
    expect(modelPathPolicyFor("Canonical", policy, mappings)).toEqual(policy.variant);
    expect(modelPathPolicyFor("variant", policy, mappings)).toEqual(policy.variant);
    expect(() => parseModelPathWhitelist(JSON.stringify({ models: {
      variant: { routes: [route] }, Canonical: { routes: [route] },
    } }), mappings)).toThrow("colliding model keys");
    const canonicalPolicy = parseModelPathWhitelist(JSON.stringify({ models: { Canonical: { routes: [route] } } }), mappings);
    expect(modelPathPolicyFor("variant", canonicalPolicy, mappings)).toEqual(canonicalPolicy.Canonical);
  });

  it("ignores annotations, retains route order, dedupes equivalents, and is JSON-safe", () => {
    const policy = parse({ x: { routes: [
      { url: "HTTPS://UPSTREAM.EXAMPLE:443", note: "first" },
      { url: "https://second.example" }, { url: "https://upstream.example/" },
    ], annotation: true, nodes: [] } }, { note: true });
    expect(Object.getPrototypeOf(policy)).toBeNull();
    expect(policy.x.routes.map(r => r.url)).toEqual(["https://upstream.example/", "https://second.example/"]);
    expect(JSON.parse(JSON.stringify(policy))).toEqual(policy);
    expect(parse({ x: { routes: [route] } }).x.nodes).toBeUndefined();
    expect(policy.x.nodes).toEqual([]);
  });

  it("normalizes only documented URL equivalences idempotently", () => {
    const identity = normalizeRoute("HTTPS://EXAMPLE.COM:443/a/../v1");
    expect(identity).toBe(normalizeRoute("https://example.com/v1"));
    const [url, endpoint] = JSON.parse(identity);
    expect(normalizeRoute(url, endpoint ?? undefined)).toBe(identity);
    expect(normalizeRoute("https://example.com")).toBe(normalizeRoute("https://example.com/"));
    for (const distinct of ["https://example.com/v1/", "https://example.com/V1", "https://example.com:444/v1",
      "https://example.com/v1?a=1", "https://example.com/v1?b=2&a=1"]) {
      expect(normalizeRoute(distinct)).not.toBe(identity);
    }
    expect(normalizeRoute("https://example.com/?a=1&b=2")).not.toBe(normalizeRoute("https://example.com/?b=2&a=1"));
    expect(normalizeRoute(url, "Tag")).not.toBe(normalizeRoute(url, "tag"));
    expect(normalizeRoute(url, "tag")).not.toBe(normalizeRoute(url));
    for (const invalid of ["https://u:p@example.com", "https://example.com/#frag", "https://example.com/#"]) {
      expect(() => normalizeRoute(invalid)).toThrow();
    }
  });

  it("matches normalized identities but returns advertised bytes and per-route metadata", () => {
    const selector = "url=HTTPS%3A%2F%2FEXAMPLE.COM%3A443&model-id=native&provider-id=legacy";
    const node = { data: [{ id: "native", alias_ids: ["canonical"], paths: [
      { path: selector, model: { sats_pricing: { completion: 2, max_cost: 50 }, context_length: 8192,
        top_provider: { context_length: 8192, max_completion_tokens: 1024 } } },
    ] }], updatedAt: null };
    expect(resolveModelPathSelectors(node, "canonical", [{ url: "https://example.com/" }], {}))
      .toEqual({ selectors: [selector], satsPricing: [{ completion: 2, max_cost: 50 }],
        limits: [{ context_length: 8192, top_provider: { context_length: 8192, max_completion_tokens: 1024 } }] });
    expect(resolveModelPathSelectors(node, "canonical", [{ url: "https://other.example/" }], {})?.selectors).toEqual([null]);
  });
});

describe("per-model opt-out document", () => {
  const document = (models: unknown, mappings = {}) =>
    parseModelPathDocument(JSON.stringify({ models }), mappings);
  const unpinned = { unpinned: true };

  it("keeps opt-outs in the document and drops them from the effective view", () => {
    const parsed = document({ "model-a": { routes: [route] }, "model-b": unpinned });
    expect(isUnpinnedEntry(parsed["model-b"]!)).toBe(true);
    expect(parsed["model-a"]).toEqual({ routes: [route] });
    expect(projectModelPathDocument(parsed)).toEqual({ "model-a": { routes: [route] } });
    // The whitelist parser is the projection, so an opt-out is never a policy.
    expect(parse({ "model-b": unpinned })).toEqual({});
  });

  it("resolves an opt-out through variants and aliases", () => {
    const parsed = document({ variant: unpinned }, { variant: "canonical" });
    expect(isUnpinnedEntry(documentEntryFor("canonical", parsed, { variant: "canonical" })!)).toBe(true);
    expect(isUnpinnedEntry(documentEntryFor(" Variant ", parsed, { variant: "canonical" })!)).toBe(true);
    expect(documentEntryFor("other", parsed, { variant: "canonical" })).toBeUndefined();
  });

  it("requires exactly { unpinned: true }", () => {
    for (const entry of [
      { unpinned: true, routes: [route] },
      { unpinned: true, nodes: ["https://node.example"] },
      { unpinned: false },
      { unpinned: "true" },
      { unpinned: 1 },
    ]) {
      expect(() => document({ x: entry })).toThrow(/invalid unpinned entry/);
    }
  });

  it("applies the key and collision rules to opt-outs", () => {
    expect(() => document({ "": unpinned })).toThrow(/invalid model key/);
    expect(() => document(JSON.parse('{"__proto__":{"unpinned":true}}'))).toThrow(/invalid model key/);
    expect(() => document({ X: unpinned, x: { routes: [route] } })).toThrow(/colliding model keys/);
    expect(() => document(Object.fromEntries(
      Array.from({ length: 101 }, (_, i) => [`m${i}`, unpinned]),
    ))).toThrow(/too many models/);
  });
});

describe("exhaustion policy on a policy entry", () => {
  const withFallback = (fallback: unknown) => parse({ x: { routes: [route], fallback } });

  it("defaults to unpinned and stores only an explicit opt-out from the fallback", () => {
    // Absent, and the explicit default, must stay byte-identical: a policy
    // that does not ask for the fence must not grow a field readers act on.
    expect(parse({ x: { routes: [route] } }).x).toEqual({ routes: [route] });
    expect(withFallback("unpinned").x).toEqual({ routes: [route] });
  });

  it("keeps fallback: none on the policy and through the projection", () => {
    const policy = withFallback("none");
    expect(policy.x).toEqual({ routes: [route], fallback: "none" });
    // The effective view is what routing reads; the flag must survive it.
    expect(projectModelPathDocument({ x: policy.x })).toEqual(policy);
  });

  it("survives the local write path's parse/serialise round trip", () => {
    // setModelPathWhitelistFromIdentity re-parses and re-serialises, so a flag
    // lost here would silently revert the operator's fence to the default.
    const document = parseModelPathDocument(
      JSON.stringify({ version: 1, models: { x: { routes: [route], fallback: "none" } } }),
      {},
    );
    expect(document.x).toEqual({ routes: [route], fallback: "none" });
    const again = parseModelPathDocument(JSON.stringify({ version: 1, models: document }), {});
    expect(again.x).toEqual({ routes: [route], fallback: "none" });
  });

  it.each([null, true, "true", "strict", "", 1, ["none"], {}])(
    "rejects %j rather than ignoring it", fallback => {
      // A typo must not look applied: silently ignoring it would leave the
      // unpinned fallback the operator was trying to remove.
      expect(() => withFallback(fallback)).toThrow(/invalid fallback/);
    },
  );

  it("rejects fallback beside an opt-out entry", () => {
    // `unpinned` means "route on price with no pin", so a fence on it is a
    // contradiction, and the exact-keys rule already refuses the shape.
    expect(() => parse({ x: { unpinned: true, fallback: "none" } }))
      .toThrow(/invalid unpinned entry/);
  });

  it("is forward compatible: an older reader ignores the field", () => {
    // The document an advertiser signs with the flag still parses as a plain
    // policy when only routes/nodes are consulted, which is what a 0.6.3
    // reader does.
    const policy = withFallback("none");
    expect(policy.x.routes).toEqual([route]);
    expect(policy.x.nodes).toBeUndefined();
  });
});
