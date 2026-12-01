/**
 * Coalesce concurrent catalogue reads, with a bounded refresh history.
 * Actual catalogue data stays on disk; this stores only timestamps and
 * currently running promises. Failed refreshes can be retried sooner.
 */
export function createCatalogueRefreshCache<T>(
  refreshIntervalMs = 15 * 60_000,
  failureIntervalMs = 30_000,
  maxKeys = 512,
  now = Date.now
) {
  const running = new Map<string, Promise<T>>();
  const nextRefresh = new Map<string, number>();
  const remember = (key: string, delay: number) => {
    nextRefresh.delete(key);
    nextRefresh.set(key, now() + delay);
    while (nextRefresh.size > maxKeys) {
      const oldest = nextRefresh.keys().next().value;
      if (oldest === undefined) break;
      nextRefresh.delete(oldest);
    }
  };

  function run(key: string, fetch: () => Promise<T>, hasDiskCache = false): Promise<T | null> {
    const existing = running.get(key);
    if (existing) return existing;
    if (hasDiskCache && (nextRefresh.get(key) ?? 0) > now()) return Promise.resolve(null);
    const request = Promise.resolve().then(fetch).then(value => {
      remember(key, value == null ? failureIntervalMs : refreshIntervalMs);
      return value;
    }, error => {
      remember(key, failureIntervalMs);
      throw error;
    }).finally(() => {
      if (running.get(key) === request) running.delete(key);
    });
    running.set(key, request);
    return request;
  }

  return { run };
}
