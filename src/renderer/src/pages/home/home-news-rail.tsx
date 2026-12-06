import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { buildGameDetailsPath, resolveImageSource } from "@renderer/helpers";
import type { LibraryGame } from "@types";
import { parseContent } from "../game-details/krysta-news-content";
import "../game-details/krysta-news-rail.scss";

type Badge = Awaited<ReturnType<typeof window.electron.krystaGameWatchBadges>>[number];
type Entry = { key: string; gameId: string; title: string; date: number; image?: string; newsId?: string };
type Target = { gameId: string; shop: string; id: string; appId: string; title: string };
const ttl = 5 * 60_000;
const maxFetch = 8;
let cache: { key: string; language: string; expires: number; entries: Entry[] } | undefined;
const lastAttempt = new Map<string, number>();
const dateValue = (value: string | number | undefined) => {
  const ms = typeof value === "number" ? value * 1000 : Date.parse(value ?? "");
  return Number.isFinite(ms) && ms > 0 && ms <= Date.now() + 86400000 ? ms : 0;
};
function Artwork({ sources }: { sources: string[] }) {
  const [index, setIndex] = useState(0);
  return <div className="krysta-news-rail__image">
    {sources[index] ? <img src={sources[index]} alt="" loading="lazy" decoding="async" onError={() => setIndex(i => i + 1)} /> : null}
  </div>;
}
export function HomeNewsRail({ games, patches, playing = false }: { games: LibraryGame[]; patches: Badge[]; playing?: boolean }) {
  const { i18n } = useTranslation();
  const pl = i18n.language.startsWith("pl");
  const rail = useRef<HTMLDivElement>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [loadedKey, setLoadedKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const refreshNow = useRef<() => void>(() => {});
  const targets = useMemo(() => {
    const ordered = [...games].sort((a,b) => {
      const pending = (g: LibraryGame) => Number(patches.some(p => p.shop === g.shop && p.id === g.objectId));
      return pending(b)-pending(a) || Number(Boolean(b.executablePath))-Number(Boolean(a.executablePath)) ||
        (new Date(b.lastTimePlayed ?? b.addedToLibraryAt ?? 0).getTime() || 0) -
        (new Date(a.lastTimePlayed ?? a.addedToLibraryAt ?? 0).getTime() || 0);
    });
    const result: Target[] = [];
    const seen = new Set<string>();
    for (const game of ordered) {
      const members = "members" in game && Array.isArray(game.members) ? game.members as LibraryGame[] : [game];
      const member = members.find(m => patches.some(p => p.shop === m.shop && p.id === m.objectId)) ?? game;
      const appId = game.catalogueGame?.shop === "steam" ? game.catalogueGame.objectId :
        game.shop === "steam" ? game.objectId : member.catalogueGame?.shop === "steam" ? member.catalogueGame.objectId :
        member.shop === "steam" ? member.objectId : "";
      const identity = appId || game.id;
      if (seen.has(identity)) continue;
      seen.add(identity);
      result.push({ gameId:game.id, shop:member.shop, id:member.objectId, appId, title:game.title });
    }
    return result;
  }, [games, patches]);
  // Library order changes (e.g. playtime or badge updates) must not restart requests.
  const key = JSON.stringify([i18n.language, ...targets.map(t => JSON.stringify([t.gameId,t.shop,t.id,t.appId,t.title])).sort()]);
  const targetsRef = useRef(targets);
  targetsRef.current = targets;
  useEffect(() => {
    let active = true;
    let fetching = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let due = cache?.key === key ? cache.expires : 0;
    const visible = () => active && !playing && !document.hidden && document.hasFocus();
    const clear = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; };
    const previous = cache?.language === i18n.language ? cache.entries : [];
    const ids = new Set(targetsRef.current.map(t => t.gameId));
    setEntries(previous.filter(e => ids.has(e.gameId)));
    if (cache?.key === key) setLoadedKey(key);
    setBusy(false);
    setNotice("");
    const schedule = () => {
      clear();
      if (visible() && !fetching) timer = setTimeout(() => { void run(false); }, Math.max(1000, due - Date.now()));
    };
    const run = async (manual: boolean) => {
      if (!visible() || fetching || !targetsRef.current.length) return;
      if (!manual && Date.now() < due) { schedule(); return; }
      clear();
      fetching = true;
      setBusy(true);
      setNotice("");
      const current = targetsRef.current;
      const collected = new Map<string, Entry>();
      const merge = (rows: Entry[]) => {
        for (const row of rows) {
          const old = collected.get(row.key);
          collected.set(row.key, {...old,...row,image:row.image || old?.image});
        }
      };
      let failures = 0;
      try {
        try {
          const history = await window.electron.krystaGameWatchNewsHistory();
          if (!active) return;
          const byIdentity = new Map(current.map(t => [t.shop + ":" + t.id, t]));
          merge(history.flatMap(p => {
            const t = byIdentity.get(p.shop + ":" + p.id);
            const date = dateValue(p.publishedAt);
            return t && date ? [{key:t.gameId+":"+p.newsId,gameId:t.gameId,title:p.title,date,newsId:p.newsId}] : [];
          }));
        } catch { failures++; }
        // Keep previously retrieved localized titles/artwork even on network failures.
        const currentIds = new Set(current.map(t => t.gameId));
        if (cache?.language === i18n.language) merge(cache.entries.filter(e => currentIds.has(e.gameId)));
        const attemptKey = (t: Target) => i18n.language + ":" + (t.appId || t.gameId);
        // Rotate the budget through the entire library instead of permanently
        // restricting news to the first eight games.
        const candidates = current.filter(t => t.shop !== "launchbox")
          .sort((a,b) => (lastAttempt.get(attemptKey(a)) ?? 0) - (lastAttempt.get(attemptKey(b)) ?? 0))
          .slice(0,maxFetch);
        for (let offset=0; offset<candidates.length && visible(); offset+=2) {
          const batch = await Promise.all(candidates.slice(offset,offset+2).map(async t => {
            const identity = attemptKey(t);
            lastAttempt.delete(identity);
            lastAttempt.set(identity,Date.now());
            while (lastAttempt.size>2000) {
              const first = lastAttempt.keys().next().value;
              if (first === undefined) break;
              lastAttempt.delete(first);
            }
            try {
              const data = await window.electron.getKrystaGameNews(t.appId,t.title,12);
              if (!data.appId || (t.appId && data.appId !== t.appId)) return [];
              return data.items.filter(p => dateValue(p.date)>0).slice(0,12).map(p=>({
                key:t.gameId+":"+p.id,gameId:t.gameId,title:p.title,date:dateValue(p.date),
                image:parseContent(p.contents).image,newsId:p.id
              }));
            } catch { failures++; return []; }
          }));
          if (!active) return;
          merge(batch.flat());
        }
        if (!active) return;
        const rows = [...collected.values()].sort((a,b)=>b.date-a.date || a.key.localeCompare(b.key)).slice(0,36);
        // Avoid repainting/relocating cards when the actual news hasn't changed.
        setEntries(old => JSON.stringify(old) === JSON.stringify(rows) ? old : rows);
        setLoadedKey(key);
        due = Date.now() + ttl;
        cache = {key,language:i18n.language,expires:due,entries:rows};
        if (failures) setNotice(pl ? "Nie wszystkie aktualności udało się odświeżyć." : "Some news could not be refreshed.");
      } finally {
        fetching = false;
        if (active) {
          setBusy(false);
          if (due <= Date.now()) due = Date.now()+ttl;
          schedule();
        }
      }
    };
    const onVisibility = () => { if (visible()) schedule(); else clear(); };
    refreshNow.current = () => { void run(true); };
    if (visible()) { if (Date.now() >= due) void run(false); else schedule(); }
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onVisibility);
    window.addEventListener("blur", onVisibility);
    return () => {
      active=false; clear();
      refreshNow.current=()=>{};
      document.removeEventListener("visibilitychange",onVisibility);
      window.removeEventListener("focus",onVisibility);
      window.removeEventListener("blur",onVisibility);
    };
  }, [key, playing, i18n.language, pl]);
  const gameById = new Map(games.map(game => [game.id,game]));
  const rows = entries.filter(e => gameById.has(e.gameId));
  const pending = targets.flatMap(t => {
    const p = patches.find(p => p.shop === t.shop && p.id === t.id);
    return p && !rows.some(e => e.gameId === t.gameId && e.title === p.title)
      ? [{key:t.gameId+":pending",gameId:t.gameId,title:p.title,date:0} as Entry] : [];
  });
  const visible = [...rows,...pending].slice(0,36);
  if (!games.length) return null;
  return <section className="library-home__section library-home__news">
    <div className="library-home__news-header">
      <h2>{pl ? "Co nowego" : "What's new"}</h2>
      <div className="krysta-news-rail__controls">
        <button type="button" aria-label={pl ? "Odśwież aktualności" : "Refresh news"} disabled={busy || playing} onClick={() => refreshNow.current()}>↻</button>
        <button type="button" aria-label={pl ? "Poprzednie wpisy" : "Previous posts"} onClick={() => rail.current?.scrollBy({left:-rail.current.clientWidth,behavior:"auto"})}>‹</button>
        <button type="button" aria-label={pl ? "Następne wpisy" : "Next posts"} onClick={() => rail.current?.scrollBy({left:rail.current.clientWidth,behavior:"auto"})}>›</button>
      </div>
    </div>
    {notice && <small role="status">{notice}</small>}
    {!visible.length ? <small>{loadedKey !== key ? (pl ? "Wczytywanie aktualności…" : "Loading news…") : (pl ? "Brak zapisanych aktualności." : "No saved news yet.")}</small> :
      <div className="krysta-news-rail" ref={rail}>
        {visible.map(e => {
          const game=gameById.get(e.gameId)!;
          const path=buildGameDetailsPath(game);
          const to=e.newsId ? path+(path.includes("?")?"&":"?")+"news="+encodeURIComponent(e.newsId) : path;
          const appId=targets.find(t => t.gameId===e.gameId)?.appId;
          const fallback=appId ? "https://cdn.cloudflare.steamstatic.com/steam/apps/"+appId+"/header.jpg" : "";
          const sources=[e.image,fallback,game.customHeroImageUrl,game.libraryHeroImageUrl,game.coverImageUrl].map(v=>resolveImageSource(v)).filter((v):v is string=>Boolean(v) && !/\.(?:gif|apng|webp)(?:[?#]|$)/i.test(v ?? "") && !/^data:/i.test(v ?? ""));
          return <Link key={e.key} className="krysta-news-rail__tile" to={to}>
            <small>{e.date ? new Date(e.date).toLocaleDateString(i18n.language) : (pl ? "Nowa aktualizacja" : "New update")}</small>
            <Artwork key={sources.join("|")} sources={sources} />
            <strong>{e.title}</strong>
            <small className="krysta-news-rail__game">{game.iconUrl && <img src={resolveImageSource(game.iconUrl)} alt="" loading="lazy" />}{game.title}</small>
          </Link>;
        })}
      </div>}
  </section>;
}
