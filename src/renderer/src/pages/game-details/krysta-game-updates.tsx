import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { parseContent } from "./krysta-news-content";
import { useTranslation } from "react-i18next";
import { ToolsIcon } from "@primer/octicons-react";
import "./krysta-game-updates.scss";
import { KrystaGameWatch } from "./krysta-game-watch";

type News = Awaited<
  ReturnType<typeof window.electron.getKrystaGameNews>
>["items"][number];
type NewsResult = Awaited<ReturnType<typeof window.electron.getKrystaGameNews>>;
const recentNews = new Map<string, { data: NewsResult; expires: number }>();
const NEWS_TTL_MS = 2 * 60_000;
const newsKey = (appId: string, title: string) => JSON.stringify([appId, title]);
function readRecentNews(key: string) {
  const entry = recentNews.get(key);
  if (!entry || entry.expires <= Date.now()) {
    recentNews.delete(key);
    return undefined;
  }
  return entry.data;
}
function rememberNews(key: string, data: NewsResult) {
  // Avoid retaining large articles or an unbounded catalogue in renderer RAM.
  if (!data.appId || data.items.reduce((sum, item) => sum + item.contents.length + item.title.length, 0) > 500_000) return;
  recentNews.delete(key);
  recentNews.set(key, { data, expires: Date.now() + NEWS_TTL_MS });
  while (recentNews.size > 4) {
    const oldest = recentNews.keys().next().value;
    if (oldest === undefined) break;
    recentNews.delete(oldest);
  }
}

function NewsThumbnail({
  image,
  appId,
}: {
  image: string;
  appId: string | null;
}) {
  const fallback =
    appId && /^\d{1,10}$/.test(appId)
      ? [
          "https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/" +
            appId +
            "/header.jpg",
          "https://cdn.cloudflare.steamstatic.com/steam/apps/" +
            appId +
            "/header.jpg",
        ]
      : [];
  const sources = [...new Set([image, ...fallback].filter(Boolean))];
  const [index, setIndex] = useState(0);
  const src = sources[index];
  return (
    <div className="krysta-updates__thumb">
      <ToolsIcon size={32} />
      {src && (
        <img
          key={src}
          src={src}
          alt=""
          loading="lazy"
          onError={() => setIndex((i) => i + 1)}
        />
      )}
    </div>
  );
}
export function KrystaGameUpdates({
  appId,
  title,
  shop,
  objectId,
  executablePath,
}: {
  appId: string;
  title: string;
  shop?: string;
  objectId?: string;
  executablePath?: string | null;
}) {
  const { i18n } = useTranslation();
  const pl = i18n.language.startsWith("pl");
  const [searchParams] = useSearchParams();
  const requestedPost = searchParams.get("news");
  const rail = useRef<HTMLDivElement>(null);
  const key = newsKey(appId, title);
  const cached = readRecentNews(key);
  const [items, setItems] = useState<News[]>(() => cached?.items ?? []);
  const [resolved, setResolved] = useState<string | null>(() => cached?.appId ?? null);
  const [loading, setLoading] = useState(() => !cached);
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [translated, setTranslated] = useState<{
    id: string;
    title: string;
    content: string;
  } | null>(null);
  const [translationState, setTranslationState] = useState<
    "idle" | "loading" | "unavailable"
  >("idle");
  const [original, setOriginal] = useState(false);
  const selected = items.find((item) => item.id === expanded);
  useEffect(() => {
    let active = true;
    setTranslated(null);
    setOriginal(false);
    setTranslationState("idle");
    if (!pl || !selected) return;
    setTranslationState("loading");
    void window.electron
      .translateKrystaNews(
        selected.title,
        parseContent(selected.contents).content
      )
      .then((result) => {
        if (active) {
          if (result) {
            setTranslated({ id: selected.id, ...result });
            setTranslationState("idle");
          } else setTranslationState("unavailable");
        }
      })
      .catch(() => {
        if (active) setTranslationState("unavailable");
      });
    return () => {
      active = false;
    };
  }, [pl, selected]);
  const [filter, setFilter] = useState<"patch" | "event" | "news" | "all">("patch");
  const filtered = useMemo(() => items.filter(
    (item) => filter === "all" || item.category === filter
  ).sort((a, b) => b.date - a.date), [items, filter]);
  useEffect(() => {
    if (requestedPost && items.some(item => item.id === requestedPost)) {
      setFilter("all");
      setExpanded(requestedPost);
    }
  }, [requestedPost, items]);
  useEffect(() => { rail.current?.scrollTo({ left: 0 }); }, [filter, appId]);
  useEffect(() => {
    if (!shop || !objectId || loading || failed || filter !== "patch" || !resolved) return;
    void window.electron.krystaGameWatchDismiss(shop, objectId).catch(() => {});
  }, [shop, objectId, loading, failed, filter, resolved]);
  const parsedItems = useMemo(
    () => new Map(items.map((item) => [item.id, parseContent(item.contents)])),
    [items]
  );
  useEffect(() => {
    let active = true;
    const cacheKey = newsKey(appId, title);
    const previous = retry === 0 ? readRecentNews(cacheKey) : undefined;
    setFailed(false);
    setExpanded(null);
    if (previous) {
      setItems(previous.items);
      if (requestedPost && previous.items.some(item => item.id === requestedPost)) {
        setFilter("all");
        setExpanded(requestedPost);
      }
      setResolved(previous.appId);
      setLoading(false);
      return;
    }
    setLoading(true);
    setItems([]);
    setResolved(null);
    void window.electron
      .getKrystaGameNews(appId, title)
      .then((result) => {
        rememberNews(cacheKey, result);
        if (active) {
          setItems(result.items);
          setResolved(result.appId);
        }
      })
      .catch(() => {
        if (active) setFailed(true);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [appId, title, retry, requestedPost]);
  return (
    <section className="krysta-updates">
      <header className="krysta-updates__header">
        <h2>{pl ? "Aktualizacje i lista zmian" : "Updates and patch notes"}</h2>
        {resolved && <span>Steam</span>}
      </header>
      {shop && objectId && (
        <KrystaGameWatch
          key={shop + ":" + objectId}
          shop={shop}
          id={objectId}
          executablePath={executablePath}
        />
      )}
      <nav
        className="krysta-game-tabs"
        aria-label={pl ? "Typ wpisów" : "Entry type"}
      >
        {(["patch", "event", "news", "all"] as const).map((type) => (
          <button
            key={type}
            type="button"
            aria-pressed={filter === type}
            onClick={() => {
              setFilter(type);
              setExpanded(null);
            }}
          >
            {type === "patch"
              ? pl
                ? "Aktualizacje gry"
                : "Game updates"
              : type === "event"
                ? (pl ? "Wydarzenia" : "Events")
              : type === "news"
                ? pl
                  ? "Aktualności"
                  : "News"
                : pl
                  ? "Wszystkie"
                  : "All"}{" "}
            (
            {type === "all"
              ? items.length
              : items.filter((item) => item.category === type).length}
            )
          </button>
        ))}
      </nav>
      {loading ? (
        <p role="status">
          {pl ? "Pobieranie aktualizacji..." : "Loading updates..."}
        </p>
      ) : failed ? (
        <div>
          <p>
            {pl
              ? "Nie udało się pobrać aktualizacji."
              : "Could not fetch updates."}
          </p>
          <button type="button" onClick={() => setRetry((n) => n + 1)}>
            {pl ? "Spróbuj ponownie" : "Retry"}
          </button>
        </div>
      ) : filtered.length === 0 ? (
        <p>
          {filter === "patch"
            ? pl
              ? "Nie znaleziono patchy w pobranych wpisach Steam."
              : "No patches found in the retrieved Steam posts."
            : pl
              ? "Brak wpisów w tej kategorii."
              : "No posts in this category."}
        </p>
      ) : (
        <>
          <div className="krysta-news-rail__controls">
            <button type="button" aria-label={pl ? "Poprzednie wpisy" : "Previous posts"} onClick={() => rail.current?.scrollBy({ left: -rail.current.clientWidth, behavior: "auto" })}>‹</button>
            <button type="button" aria-label={pl ? "Następne wpisy" : "Next posts"} onClick={() => rail.current?.scrollBy({ left: rail.current.clientWidth, behavior: "auto" })}>›</button>
          </div>
          <div className="krysta-news-rail" ref={rail}>
            {filtered.map(item => {
              const { image } = parsedItems.get(item.id) ?? parseContent(item.contents);
              return <button type="button" key={item.id} className="krysta-news-rail__tile"
                aria-pressed={expanded === item.id} onClick={() => setExpanded(expanded === item.id ? null : item.id)}>
                <small>{item.date ? new Date(item.date * 1000).toLocaleDateString(i18n.language) : ""}</small>
                <NewsThumbnail key={item.id + ":" + image} image={image} appId={resolved} />
                <strong>{pl && !original && translated?.id === item.id ? translated.title : item.title}</strong>
                <small>{item.category === "patch" ? (pl ? "Aktualizacja" : "Update") : item.category === "event" ? (pl ? "Wydarzenie" : "Event") : (pl ? "Aktualności" : "News")}</small>
              </button>;
            })}
          </div>
                        {selected && (() => {
            const item = selected;
            const { content } = parsedItems.get(item.id) ?? parseContent(item.contents);
            return (
                <div className="krysta-updates__body">
                  {pl && translationState === "loading" && (
                    <small role="status">
                      Tłumaczenie na polski… Przy pierwszym użyciu pobierany
                      jest model językowy.
                    </small>
                  )}
                  {pl && translationState === "unavailable" && (
                    <small role="status">
                      Tłumaczenie lokalne niedostępne — wyświetlono oryginał.
                    </small>
                  )}
                  {pl && translated?.id === item.id && (
                    <button
                      type="button"
                      onClick={() => setOriginal((v) => !v)}
                    >
                      {original ? "Pokaż tłumaczenie" : "Pokaż oryginał"}
                    </button>
                  )}
                  <p>
                    {pl && !original && translated?.id === item.id
                      ? translated.content
                      : content}
                  </p>
                  {/^https:\/\//i.test(item.url) && (
                    <button
                      type="button"
                      onClick={() =>
                        void window.electron.openExternal(item.url)
                      }
                    >
                      {pl ? "Oryginalny wpis" : "Original announcement"}
                    </button>
                  )}
                </div>
            );
          })()}
        </>
      )}
    </section>
  );
}
