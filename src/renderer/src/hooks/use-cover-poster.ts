import { useEffect, useState } from "react";

const posterCache = new Map<string, { poster: string | null; expiresAt: number }>();
const readPoster = (url: string) => {
  const entry = posterCache.get(url);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    posterCache.delete(url);
    return undefined;
  }
  posterCache.delete(url);
  posterCache.set(url, entry);
  return entry.poster;
};
const cachePoster = (url: string, poster: string | null) => {
  if (url.length + (poster?.length ?? 0) > 65536) return;
  posterCache.delete(url);
  posterCache.set(url, { poster, expiresAt: Date.now() + (poster === null ? 60_000 : 30 * 60_000) });
  while (posterCache.size > 64) {
    const oldest = posterCache.keys().next().value;
    if (oldest === undefined) break;
    posterCache.delete(oldest);
  }
};
const inflightRequests = new Map<string, Promise<string | null>>();

const ANIMATED_COVER_PATTERN = /\.(webp|gif|png|apng)(\?.*)?$/i;

export const isAnimatedCoverCandidate = (url: string | null | undefined) =>
  !!url && ANIMATED_COVER_PATTERN.test(url);

const requestPoster = (url: string): Promise<string | null> => {
  const existing = inflightRequests.get(url);
  if (existing !== undefined) return existing;

  if (typeof globalThis.window.electron?.getCoverPoster !== "function") {
    return Promise.resolve(null);
  }

  const request = globalThis.window.electron
    .getCoverPoster(url)
    .catch(() => null)
    .then((poster) => {
      cachePoster(url, poster);
      return poster;
    }).finally(() => { inflightRequests.delete(url); });

  inflightRequests.set(url, request);
  return request;
};

export function useCoverPoster(
  url: string | null | undefined,
  enabled: boolean
): string | null | undefined {
  const [snapshot, setSnapshot] = useState<{ url: string; poster: string | null | undefined } | null>(() =>
    url && enabled ? { url, poster: readPoster(url) } : null
  );

  useEffect(() => {
    if (!enabled || !url) {
      setSnapshot(null);
      return;
    }

    const cached = readPoster(url);
    if (cached !== undefined) {
      setSnapshot({ url, poster: cached });
      return;
    }

    setSnapshot({ url, poster: undefined });

    let cancelled = false;
    requestPoster(url).then((resolved) => {
      if (!cancelled) setSnapshot({ url, poster: resolved });
    });

    return () => {
      cancelled = true;
    };
  }, [enabled, url]);

  // Never briefly display the previous game's artwork on a recycled tile.
  return enabled && url ? (snapshot?.url === url ? snapshot.poster : undefined) : null;
}

const warmedSources = new Set<string>();

export function useAnimatedSourceWarmup(
  source: string | null | undefined,
  enabled: boolean
) {
  useEffect(() => {
    if (!enabled || !source || warmedSources.has(source)) return;

    let cancelled = false;

    const warm = () => {
      if (cancelled || document.hidden || warmedSources.has(source)) return;

      const image = new Image();
      image.decoding = "async";
      image.src = source;

      warmedSources.add(source);
      if (warmedSources.size > 32) {
        const oldest = warmedSources.values().next().value;
        if (oldest !== undefined) warmedSources.delete(oldest);
      }
    };

    const requestIdle = globalThis.window.requestIdleCallback;

    if (typeof requestIdle === "function") {
      const handle = requestIdle(warm, { timeout: 3000 });

      return () => {
        cancelled = true;
        globalThis.window.cancelIdleCallback?.(handle);
      };
    }

    const handle = window.setTimeout(warm, 500);

    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [enabled, source]);
}
