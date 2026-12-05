import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { parseContent, parseNewsBlocks } from "./krysta-news-content";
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
  compact = false,
}: {
  appId: string;
  title: string;
  shop?: string;
  objectId?: string;
  executablePath?: string | null;
  compact?: boolean;
}) {
  const { i18n } = useTranslation();
  const pl = i18n.language.startsWith("pl");
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedPost = searchParams.get("news");
  const closeArticle = () => {
    setExpanded(null);
    if (requestedPost) {
      const params = new URLSearchParams(searchParams);
      params.delete("news");
      if (compact) params.delete("tab");
      setSearchParams(params, { replace: true });
    }
  };
  const rail = useRef<HTMLDivElement>(null);
  const key = newsKey(appId, title);
  const cached = readRecentNews(key);
  const [items, setItems] = useState<News[]>(() => cached?.items ?? []);
  const [resolved, setResolved] = useState<string | null>(() => cached?.appId ?? null);
  const [loading, setLoading] = useState(() => !cached);
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [filter, setFilter] = useState<"patch" | "event" | "news" | "all">(compact ? "all" : "patch");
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
    if (compact || !shop || !objectId || loading || failed || filter !== "patch" || !resolved) return;
    void window.electron.krystaGameWatchDismiss(shop, objectId).catch(() => {});
  }, [compact, shop, objectId, loading, failed, filter, resolved]);
  const visibleItems = useMemo(() => compact ? filtered.slice(0, 20) : filtered, [compact, filtered]);
  const parsedItems = useMemo(
    () => new Map(visibleItems.map((item) => [item.id, parseContent(item.contents).image])),
    [visibleItems]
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
  }, [appId, title, retry]);
  return (
    <section className={"krysta-updates" + (compact ? " krysta-updates--compact" : "")}>
      <header className="krysta-updates__header">
        <h2>{pl ? "Co nowego w grze" : "What’s new"}</h2>
        {resolved && <span>Steam</span>}
      </header>
      {!compact && shop && objectId && (
        <KrystaGameWatch
          key={shop + ":" + objectId}
          shop={shop}
          id={objectId}
          executablePath={executablePath}
        />
      )}
      {!compact && <nav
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
      </nav>}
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
            {visibleItems.map(item => {
              const image = parsedItems.get(item.id) ?? "";
              return <button type="button" key={item.id} className="krysta-news-rail__tile"
                aria-pressed={expanded === item.id} onClick={() => setExpanded(item.id)}>
                <small>{item.date ? new Date(item.date * 1000).toLocaleDateString(i18n.language) : ""}</small>
                <NewsThumbnail key={item.id + ":" + image} image={image} appId={resolved} />
                <strong>{item.title}</strong>
                <small>{item.category === "patch" ? (pl ? "Aktualizacja" : "Update") : item.category === "event" ? (pl ? "Wydarzenie" : "Event") : (pl ? "Aktualności" : "News")}</small>
              </button>;
            })}
          </div>

        </>
      )}
      {expanded && items.some(item => item.id === expanded) && (
        <NewsDialog key={expanded} items={items} selectedId={expanded} appId={resolved} pl={pl} language={i18n.language} onClose={closeArticle} />
      )}
    </section>
  );
}

function NewsArticle({item, appId, pl, language, first}: {item:News; appId:string|null; pl:boolean; language:string; first:boolean}) {
  const blocks = useMemo(() => parseNewsBlocks(item.contents), [item.contents]);
  const [translated,setTranslated] = useState<{title:string;content:string}|null>(null);
  const [state,setState] = useState<"idle"|"loading"|"unavailable">("idle");
  const [showTranslation,setShowTranslation] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current=true; return () => {alive.current=false;}; }, []);
  const translate = () => {
    if (state === "loading") return;
    if (translated) {setShowTranslation(v=>!v);return;}
    setState("loading");
    void window.electron.translateKrystaNews(item.title,parseContent(item.contents).content).then(result=>{
      if(!alive.current)return;
      if(result){setTranslated(result);setShowTranslation(true);setState("idle");}
      else setState("unavailable");
    }).catch(()=>{if(alive.current)setState("unavailable");});
  };
  return <article className="krysta-news-article">
    {first && <div className="krysta-news-article__hero"><NewsThumbnail image={parseContent(item.contents).image} appId={appId}/></div>}
    <header>
      <small>{item.category === "patch" ? (pl?"Aktualizacja":"Update") : item.category==="event"?(pl?"Wydarzenie":"Event"):(pl?"Aktualności":"News")} · {item.date ? new Date(item.date*1000).toLocaleDateString(language,{dateStyle:"long"}):""}</small>
      <h2>{showTranslation && translated ? translated.title : item.title}</h2>
      {pl && <button type="button" disabled={state==="loading"} onClick={translate}>{state==="loading"?"Tłumaczenie…":showTranslation?"Pokaż oryginał":"Przetłumacz na polski"}</button>}
      {state==="unavailable" && <small role="status">Tłumaczenie niedostępne — wyświetlono oryginał.</small>}
    </header>
    <div className="krysta-news-article__text">
      {showTranslation && translated ? <><p>{translated.content}</p>{blocks.map((block,i)=>block.type==="image"?<img key={i} src={block.src} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={event=>{event.currentTarget.hidden=true;}}/>:null)}</>:
      blocks.map((block,i)=>block.type==="image"?<img key={i} src={block.src} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer"/>:block.type==="heading"?<h3 key={i}>{block.text}</h3>:<p key={i}>{block.text}</p>)}
      {/^https:\/\//i.test(item.url) && <button type="button" onClick={()=>void window.electron.openExternal(item.url)}>{pl?"Oryginalny wpis":"Original announcement"}</button>}
    </div>
  </article>;
}
function NewsDialog({items,selectedId,appId,pl,language,onClose}:{items:News[];selectedId:string;appId:string|null;pl:boolean;language:string;onClose:()=>void}) {
  const dialog=useRef<HTMLDialogElement>(null);
  const sentinel=useRef<HTMLButtonElement>(null);
  const [limit,setLimit]=useState(1);
  const ordered=useMemo(()=>{
    const sorted=[...new Map(items.map(item=>[item.id,item])).values()].sort((a,b)=>b.date-a.date);
    const index=sorted.findIndex(item=>item.id===selectedId);
    if(index<0)return [];
    return [sorted[index],...sorted.slice(index+1).filter(item=>item.category==="patch")];
  },[items,selectedId]);
  useEffect(()=>{
    const node=dialog.current;
    if(node && !node.open)node.showModal();
    return ()=>{if(node?.open)node.close();};
  },[]);
  useEffect(()=>{
    const node=sentinel.current;
    if(!node || !dialog.current || limit>=ordered.length || typeof IntersectionObserver==="undefined")return;
    const observer=new IntersectionObserver(entries=>{
      if(entries.some(entry=>entry.isIntersecting)){observer.disconnect();setLimit(n=>Math.min(n+1,ordered.length));}
    },{root:dialog.current,rootMargin:"150px"});
    observer.observe(node);
    return ()=>observer.disconnect();
  },[limit,ordered.length]);
  return <dialog ref={dialog} className="krysta-news-dialog" aria-label={pl?"Aktualizacje gry":"Game updates"} onCancel={event=>{event.preventDefault();onClose();}} onClick={event=>{if(event.target===event.currentTarget)onClose();}}>
    <div className="krysta-news-dialog__toolbar"><span>{pl?"Aktualizacje gry":"Game updates"}</span><button type="button" aria-label={pl?"Zamknij":"Close"} onClick={onClose}>×</button></div>
    <div className="krysta-news-dialog__feed">
      {ordered.slice(0,limit).map((item,i)=><NewsArticle key={item.id} item={item} appId={appId} pl={pl} language={language} first={i===0}/>)}
      {limit<ordered.length && <button ref={sentinel} className="krysta-news-dialog__next" type="button" onClick={()=>setLimit(n=>Math.min(n+1,ordered.length))}>{pl?"Kolejna aktualizacja":"Next update"} · {ordered[limit].title} ↓</button>}
    </div>
  </dialog>;
}
