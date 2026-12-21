import { isOnionUrl } from "../utils/torUtils";

/**
 * Triage for a request that returned no response headers within its budget.
 *
 * One timed-out request only says "no headers arrived". Whether the caller's
 * own connectivity dropped, the node is down, or the node is healthy and this
 * route stayed silent decides both the cooldown scope and whether failing over
 * through the remaining nodes is worth anything. So after a stall expires —
 * never on the hot path — run two cheap probes in parallel:
 *
 * - the failing node's own control endpoint (`GET /v1/models`), which
 *   discovery already fetches cross-origin, so it also works in the browser;
 * - one independent cached node, which distinguishes "our internet is down"
 *   from "that node is down".
 *
 * A failure to reach both is read as the caller's connectivity (the case that
 * would otherwise cool every remaining provider for the whole cooldown), and
 * an unresponsive node with working internet is read as a node-level fault
 * rather than a model-route fault.
 */
export type StallVerdict =
  /** Internet and node answer; only this model route stayed silent. */
  | "route"
  /** Internet works, the failing node's own control endpoint does not. */
  | "node"
  /** Neither the node nor an independent origin is reachable. */
  | "local"
  /** Not enough evidence to attribute the stall. */
  | "unknown";

export const STALL_PROBE_TIMEOUT_MS = 3_000;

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
 */
function probeControlEndpoint(
  url: string,
  fetchImpl: ProbeFetch,
  timeoutMs: number
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  return fetchImpl(url, {
    method: "GET",
    credentials: "omit",
    signal: controller.signal,
  })
    .then((response) => {
      void response.body?.cancel?.().catch(() => {});
      return true;
    })
    .catch(() => false)
    .finally(() => clearTimeout(timer));
}

/**
 * Pick up to two comparable independent origins (same tor/clearnet class, not
 * the failed node). Two rather than one because a stale catalog entry may
 * itself be dead; the probe treats any reachable candidate as proof of
 * internet connectivity.
 */
function pickIndependentBaseUrls(
  baseUrl: string,
  others: readonly string[],
  limit = 2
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
  /** Base URLs of other cached providers, a candidate independent origin. */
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
  const otherBaseUrls = pickIndependentBaseUrls(
    input.baseUrl,
    input.otherBaseUrls ?? []
  );

  const [nodeOk, ...otherResults] = await Promise.all([
    probeControlEndpoint(controlEndpoint(input.baseUrl), fetchImpl, timeoutMs),
    ...otherBaseUrls.map((other) =>
      probeControlEndpoint(controlEndpoint(other), fetchImpl, timeoutMs)
    ),
  ]);

  if (nodeOk) return "route";
  if (otherResults.length === 0) {
    // The node did not answer and there is no second origin to compare with:
    // could be either side. Do not invent evidence.
    return "unknown";
  }
  // Any reachable independent origin proves the caller's internet works while
  // the failing node's own control endpoint did not answer.
  return otherResults.some(Boolean) ? "node" : "local";
}
