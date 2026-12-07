/** Two normal model discovery refresh intervals. Staleness isn't proof of outage. */
const CATALOG_FRESHNESS_MS = 42 * 60_000;

export function isProviderCatalogFresh(
  lastModelFetchAt: number | null | undefined,
  now = Date.now()
): boolean {
  return typeof lastModelFetchAt === "number" && lastModelFetchAt > 0 &&
    lastModelFetchAt <= now && now - lastModelFetchAt <= CATALOG_FRESHNESS_MS;
}

export function describeProviderReachability(
  lastModelFetchAt: number | null | undefined,
  now = Date.now()
): string {
  if (isProviderCatalogFresh(lastModelFetchAt, now)) return "reachable=true";
  if (lastModelFetchAt == null || !Number.isFinite(lastModelFetchAt) || lastModelFetchAt <= 0) {
    return "reachable=false, never fetched";
  }
  if (lastModelFetchAt > now) return "reachable=false, future timestamp";
  const seconds = Math.floor((now - lastModelFetchAt) / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const age = hours >= 24 ? `${Math.floor(hours / 24)}d`
    : hours > 0 ? `${hours}h ${minutes % 60}m`
    : minutes > 0 ? `${minutes}m` : `${seconds}s`;
  return `reachable=false, stale ${age}`;
}
