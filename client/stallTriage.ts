import { isOnionUrl } from "../utils/torUtils";

/**
 * Triage for a request that returned no response headers within its budget.
 *
 * One timed-out request only says "no headers arrived". Whether the caller's
 * own connectivity dropped, the node is down, or the node is healthy and this
 * route stayed silent decides both the cooldown scope and whether failing over
 * through the remaining nodes is worth anything. So after a stall expires —
 * never on the hot path — run two kinds of cheap probes in parallel:
 *
 * - the failing node's own control endpoint (`GET /v1/models`), which
 *   discovery already fetches cross-origin, so it also works in the browser.
 *   If it answers, the verdict is `route` immediately and the sibling probes
 *   are cancelled.
 * - up to three independent cached nodes (fresh, admitted ones only). If none
 *   answers, the caller's own connectivity is the likeliest fault — the case
 *   that would otherwise cool every remaining provider for the whole cooldown.
 *   One dead independent node is not enough evidence for that verdict.
 */
export type StallVerdict =
  /** Internet and node answer; only this model route stayed silent. */
  | "route"
  /** Internet works, the failing node's own control endpoint does not. */
  | "node"
  /** Neither the failing node nor independent origins are reachable. */
  | "local"
  /** Not enough evidence to attribute the stall. */
  | "unknown";

export const STALL_PROBE_TIMEOUT_MS = 3_000;
/** Maximum independent origins probed to distinguish local from node failure. */
export const STALL_PROBE_MAX_CANDIDATES = 3;

export type ProbeFetch = (
  input: string,
  init: RequestInit
) => Promise<Response>;

function controlEndpoint(baseUrl: string): string {
  return `${baseUrl.replace(/\/$/, "")}/v1/models`;
}

/**
 * Any HTTP answer proves the host's HTTP stack is alive, whatever the status;
 * the body is irrelevant and cancelled so a large catalog is not downloaded.
 * `cache: "no-store"` keeps a browser HTTP cache from answering while the
 * network is down, and `redirect: "manual"` stops a probe from leaving the
 * origin it is testing.
 */
function startProbe(
  url: string,
  fetchImpl: ProbeFetch,
  timeoutMs: number
): { promise: Promise<boolean>; cancel: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const promise = fetchImpl(url, {
    method: "GET",
    credentials: "omit",
    cache: "no-store",
    redirect: "manual",
    signal: controller.signal,
  })
    .then((response) => {
      void response.body?.cancel?.().catch(() => {});
      return true;
    })
    .catch(() => false)
    .finally(() => clearTimeout(timer));
  return {
    promise,
    cancel: () => {
      clearTimeout(timer);
      controller.abort();
    },
  };
}

/**
 * Pick comparable independent origins (same tor/clearnet class, not the failed
 * node). Callers should pass admitted nodes ordered by catalog freshness; a
 * freshly cached node is the likeliest to be reachable.
 */
function pickIndependentBaseUrls(
  baseUrl: string,
  others: readonly string[],
  limit = STALL_PROBE_MAX_CANDIDATES
): string[] {
  const failed = baseUrl.replace(/\/$/, "");
  const failedOnion = isOnionUrl(baseUrl);
  const picked: string[] = [];
  for (const raw of others) {
    const candidate = raw.replace(/\/$/, "");
    if (candidate === "" || candidate === failed) continue;
    if (isOnionUrl(candidate) !== failedOnion) continue;
    if (picked.includes(candidate)) continue;
    picked.push(candidate);
    if (picked.length === limit) break;
  }
  return picked;
}

export async function diagnoseNoHeadersStall(input: {
  /** Base URL of the provider whose attempt timed out before headers. */
  baseUrl: string;
  /**
   * Base URLs of other cached providers, an independent-origin source.
   * Disabled/unusable nodes should already be filtered out by the caller.
   */
  otherBaseUrls?: readonly string[];
  /** True when the runtime/browser already knows it has no connectivity. */
  offline?: boolean;
  timeoutMs?: number;
  fetchImpl?: ProbeFetch;
}): Promise<StallVerdict> {
  const offline =
    input.offline ??
    (typeof navigator !== "undefined" && navigator.onLine === false);
  if (offline) return "local";

  const fetchImpl: ProbeFetch =
    input.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const timeoutMs = input.timeoutMs ?? STALL_PROBE_TIMEOUT_MS;
  const candidates = pickIndependentBaseUrls(
    input.baseUrl,
    input.otherBaseUrls ?? []
  );

  const nodeProbe = startProbe(controlEndpoint(input.baseUrl), fetchImpl, timeoutMs);
  const otherProbes = candidates.map((other) =>
    startProbe(controlEndpoint(other), fetchImpl, timeoutMs)
  );

  // If the node's own control endpoint answers, the internet also works and
  // the fault is this route: do not wait for slow sibling probes.
  if (await nodeProbe.promise) {
    for (const probe of otherProbes) probe.cancel();
    return "route";
  }

  const otherResults = await Promise.all(otherProbes.map((probe) => probe.promise));
  if (otherResults.length === 0) {
    // The node did not answer and there is no second origin to compare with:
    // could be either side. Do not invent evidence.
    return "unknown";
  }
  // Any reachable independent origin proves the caller's internet works while
  // the failing node's own control endpoint did not answer.
  if (otherResults.some(Boolean)) return "node";
  // A single failed independent origin could just be that node being down;
  // only two or more independent failures point at the caller's connectivity.
  return otherResults.length >= 2 ? "local" : "unknown";
}
