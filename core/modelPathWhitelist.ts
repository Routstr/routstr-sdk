import { canonicalizeModelId, modelIdVariants, type ModelIdMappings } from "./modelMappings";
import { normalizeProviderUrl } from "../utils/torUtils";

export interface ModelPathRoute { url: string; endpoint?: string }

/**
 * What a request may do when the policy has no usable route left.
 *
 * - `unpinned` (default): degrade to the ordinary price ranking, exactly as if
 *   no policy applied. This is the documented historical behaviour.
 * - `none`: fail the request. The policy is an egress fence: no route outside
 *   it is ever tried, and exhaustion is an error rather than a silent hop.
 */
export type ModelPathFallback = "unpinned" | "none";

export interface ModelPathPolicy {
  /** Preference order; never sorted. */
  routes: readonly ModelPathRoute[];
  /** Absent/empty means all eligible discovered nodes. */
  nodes?: readonly string[];
  /**
   * Exhaustion policy; absent means `unpinned`. `none` turns the list into a
   * hard fence (see {@link ModelPathExhaustedError}).
   */
  fallback?: ModelPathFallback;
}
/** JSON-safe policy projection. Empty is an explicit kill switch, not a cache miss. */
export type ModelPathWhitelist = Record<string, ModelPathPolicy>;

/**
 * One entry of a kind-38427 document: either a policy for that model, or an
 * explicit opt-out from the advertiser's curation.
 *
 * An omitted key means "whoever else has a policy decides", so turning the
 * advertiser off for one model needs its own spelling. `unpinned` routes that
 * model on plain provider-price order with no route pin, exactly as if no
 * policy applied to it.
 */
export interface ModelPathUnpinnedEntry { unpinned: true }
export type ModelPathDocumentEntry = ModelPathPolicy | ModelPathUnpinnedEntry;
/** Parsed kind-38427 content, including opt-outs. */
export type ModelPathDocument = Record<string, ModelPathDocumentEntry>;

/** Which tier supplied a model's routing policy. */
export type ModelPathPolicySource = "local" | "nostr" | "unpinned" | "none";

export function isUnpinnedEntry(entry: ModelPathDocumentEntry): entry is ModelPathUnpinnedEntry {
  return (entry as ModelPathUnpinnedEntry).unpinned === true;
}

/** Matching identity only. Headers always use the node's verbatim selector. */
export function normalizeRoute(url: string, endpoint?: string): string {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url.trim())) {
    throw new Error("invalid route URL");
  }
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password ||
      parsed.hash || url.includes('#')) throw new Error("invalid route URL");
  if (endpoint !== undefined && (typeof endpoint !== 'string' || !endpoint.trim())) {
    throw new Error("invalid route endpoint");
  }
  return JSON.stringify([parsed.href, endpoint ?? null]);
}

export function canonicalizeModelPathKey(id: string, mappings?: ModelIdMappings): string {
  const trimmed = id.trim();
  // Mapping keys and values are exact identities. Lowercase compatibility is
  // only for unmapped spellings such as historical DeepSeek request casing.
  if (mappings && (Object.hasOwn(mappings, trimmed) || Object.values(mappings).includes(trimmed))) {
    return canonicalizeModelId(trimmed, mappings);
  }
  return canonicalizeModelId(trimmed.toLowerCase(), mappings);
}

export function modelPathPolicyFor(id: string, whitelist: ModelPathWhitelist,
  mappings?: ModelIdMappings): ModelPathPolicy | undefined {
  const canonical = canonicalizeModelPathKey(id, mappings);
  for (const key of modelIdVariants(canonical, mappings)) {
    if (Object.hasOwn(whitelist, key)) return whitelist[key];
  }
  return Object.entries(whitelist).find(([key]) =>
    canonicalizeModelPathKey(key, mappings) === canonical)?.[1];
}

/** Same key resolution as {@link modelPathPolicyFor}, over a document that may hold opt-outs. */
export function documentEntryFor(id: string, document: ModelPathDocument,
  mappings?: ModelIdMappings): ModelPathDocumentEntry | undefined {
  const canonical = canonicalizeModelPathKey(id, mappings);
  for (const key of modelIdVariants(canonical, mappings)) {
    if (Object.hasOwn(document, key)) return document[key];
  }
  return Object.entries(document).find(([key]) =>
    canonicalizeModelPathKey(key, mappings) === canonical)?.[1];
}

/**
 * Parse signed kind-38427 content into a document, keeping opt-out entries.
 *
 * The document is the storage form. Routing reads the effective projection
 * from {@link projectModelPathDocument}, which never contains an opt-out, so
 * consumers of the whitelist need no new branch.
 */
export function parseModelPathDocument(content: string, mappings: ModelIdMappings,
  // An independently verified, previously accepted signed snapshot remains in
  // force if a later mapping makes formerly distinct keys collide.
  options?: { retainAcceptedMappingCollisions: true }): ModelPathDocument {
  const value = JSON.parse(content);
  const object = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!object(value) || (value.version !== undefined && value.version !== 1) ||
      !object(value.models)) throw new Error("invalid model path whitelist");
  const entries = Object.entries(value.models);
  if (entries.length > 100) throw new Error("too many models");
  const result: ModelPathDocument = Object.create(null);
  const canonicalKeys = new Set<string>();
  for (const [key, entry] of entries) {
    const normalizedKey = key.trim();
    if (!normalizedKey || ['__proto__', 'constructor', 'prototype'].includes(normalizedKey.toLowerCase())) {
      throw new Error("invalid model key");
    }
    const canonical = canonicalizeModelPathKey(key, mappings);
    if (canonicalKeys.has(canonical) && !options?.retainAcceptedMappingCollisions) throw new Error("colliding model keys");
    canonicalKeys.add(canonical);
    if (object(entry) && Object.hasOwn(entry, 'unpinned')) {
      // Exactly `{"unpinned": true}`. A stray `routes` next to it would be
      // silently ignored, which is the kind of typo that looks applied but
      // does nothing.
      if (entry.unpinned !== true || Object.keys(entry).length !== 1) {
        throw new Error("invalid unpinned entry");
      }
      result[normalizedKey] = { unpinned: true };
      continue;
    }
    if (!object(entry) || !Array.isArray(entry.routes) || !entry.routes.length ||
        entry.routes.length > 200) throw new Error("invalid routes");
    const routes: ModelPathRoute[] = [];
    const seen = new Set<string>();
    for (const route of entry.routes) {
      if (!object(route) || typeof route.url !== 'string' ||
          (Object.hasOwn(route, 'endpoint') && typeof route.endpoint !== 'string')) {
        throw new Error("invalid route");
      }
      const identity = normalizeRoute(route.url, route.endpoint as string | undefined);
      if (seen.has(identity)) continue;
      seen.add(identity);
      routes.push({ url: new URL(route.url).href,
        ...(route.endpoint === undefined ? {} : { endpoint: route.endpoint as string }) });
    }
    let nodes: string[] | undefined;
    if (Object.hasOwn(entry, 'nodes')) {
      if (!Array.isArray(entry.nodes) || entry.nodes.length > 50) throw new Error("invalid nodes");
      nodes = entry.nodes.map((node: unknown) => {
        if (typeof node !== 'string' || !node.trim()) throw new Error("invalid node");
        // Validate before provider normalization (which also accepts scheme-less inputs).
        normalizeRoute(node);
        const normalized = normalizeProviderUrl(new URL(node).href);
        if (!normalized) throw new Error("invalid node");
        return normalized;
      });
      nodes = [...new Set(nodes)];
    }
    // Exhaustion policy. Unknown values are rejected rather than ignored: a
    // typo would otherwise look applied and silently keep the unpinned
    // fallback this field exists to remove.
    let fallback: ModelPathFallback | undefined;
    if (Object.hasOwn(entry, 'fallback')) {
      if (entry.fallback !== 'none' && entry.fallback !== 'unpinned') {
        throw new Error("invalid fallback");
      }
      // `unpinned` is the default; storing it would add nothing a reader acts
      // on. `none` is the only value with meaning to preserve.
      if (entry.fallback === 'none') fallback = 'none';
    }
    // Retain variant keys: resolution follows the current mapping snapshot, not a
    // canonical key frozen at the time this event was first accepted.
    result[normalizedKey] = {
      routes,
      ...(nodes === undefined ? {} : { nodes }),
      ...(fallback === undefined ? {} : { fallback }),
    };
  }
  return result;
}

/** The effective view: opt-outs are absent, so they route as if uncurated. */
export function projectModelPathDocument(document: ModelPathDocument): ModelPathWhitelist {
  const result: ModelPathWhitelist = Object.create(null);
  for (const [key, entry] of Object.entries(document)) {
    if (!isUnpinnedEntry(entry)) result[key] = entry;
  }
  return result;
}

export function parseModelPathWhitelist(content: string, mappings: ModelIdMappings,
  options?: { retainAcceptedMappingCollisions: true }): ModelPathWhitelist {
  return projectModelPathDocument(parseModelPathDocument(content, mappings, options));
}
