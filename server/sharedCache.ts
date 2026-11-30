// A short-lived cache shared by everyone viewing the same data. Screens refresh every 15 seconds, so without it the
// server repeated the same expensive calculation once per open screen. With it, the work is done at most once per
// window however many people are watching, and requests that arrive while it is running wait for that one result.
// Any change made through the API clears it (see clearOnChange), so a saved outcome shows on the next refresh.

export interface SharedCache {
  get<T>(key: string, compute: () => Promise<T>): Promise<T>;
  clear(): void;
  size(): number;
}

export function createSharedCache(
  ttlMs: number,
  now: () => number = Date.now,
  maxEntries: number = 100
): SharedCache {
  const entries = new Map<string, { at: number; value: Promise<unknown>; generation: number }>();
  let generation = 0;
  return {
    get<T>(key: string, compute: () => Promise<T>): Promise<T> {
      const currentTime = now();
      // Search and filter values form part of some cache keys. Remove expired
      // variants eagerly so a read-heavy dashboard cannot retain them forever.
      for (const [entryKey, entry] of entries) {
        if (currentTime - entry.at >= ttlMs) entries.delete(entryKey);
      }
      const hit = entries.get(key);
      if (hit) return hit.value as Promise<T>;
      const myGeneration = generation;
      const value = compute();
      entries.set(key, { at: currentTime, value, generation: myGeneration });
      // The normal cache is much smaller than this. The limit is a final guard
      // against a burst of unique URLs within one TTL window.
      while (entries.size > Math.max(1, maxEntries)) {
        const oldestKey = entries.keys().next().value as string | undefined;
        if (oldestKey === undefined) break;
        entries.delete(oldestKey);
      }
      // A failure is never cached: the next request tries again.
      value.catch(() => {
        const current = entries.get(key);
        if (current && current.value === value) entries.delete(key);
      });
      return value;
    },
    clear() {
      generation += 1;
      entries.clear();
    },
    size() {
      return entries.size;
    },
  };
}
