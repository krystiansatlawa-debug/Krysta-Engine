import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useSearchParams } from "react-router-dom";
import { Button } from "@renderer/components";
import { useAppSelector } from "@renderer/hooks";
import { buildGameDetailsPath } from "@renderer/helpers";
import { CatalogueCategories } from "./catalogue-categories";
import { CatalogueWishlistButton } from "./catalogue-wishlist";

type Page = Awaited<ReturnType<typeof window.electron.getKrystaSteamLiveCatalogue>>;
type Game = Page["games"][number];
const PAGE_SIZE = 24;
const tabs = [
  ["trending", "Nowe i popularne", "New & trending"],
  ["new", "Najnowsze premiery", "New releases"],
  ["top", "Bestsellery", "Top sellers"],
  ["played", "Najczęściej grane", "Most played"],
  ["upcoming", "Popularne nadchodzące", "Popular upcoming"],
  ["rated", "Najlepiej oceniane", "Top rated"],
  ["alphabetical", "Alfabetycznie", "Alphabetical"],
  ["all", "Wszystkie gry", "All games"],
] as const;
const homeShelves = [
  ["new", "Najnowsze premiery", "New releases"],
  ["top", "Bestsellery", "Top sellers"],
  ["upcoming", "Popularne nadchodzące", "Popular upcoming"],
  ["rated", "Najlepiej oceniane", "Top rated"],
] as const;
const genreTags: Record<string, number> = {
  Action: 19, Adventure: 21, RPG: 122, Strategy: 9, Simulation: 599, Racing: 699, Sports: 701, Indie: 492,
  "Free to Play": 113, Shooter: 1774, Horror: 1667, Fighting: 1743, Platform: 1625, Puzzle: 1664,
  Stealth: 1687, Sandbox: 3810, Casual: 597, "Massively Multiplayer": 128, "Life Simulation": 10235,
  "Flight Simulator": 15045, "Board Game": 1770, "Visual Novel": 3799,
};
const asGame = (g: Game) => ({shop: "steam" as const, objectId: g.id, title: g.title, libraryImageUrl: g.image});
function CoverImage({game}: {game: Game}) {
  const [attempt, setAttempt] = useState(0);
  const sources = [...new Set([game.image,
    `https://cdn.akamai.steamstatic.com/steam/apps/${game.id}/header.jpg`,
    `https://cdn.cloudflare.steamstatic.com/steam/apps/${game.id}/header.jpg`,
  ].filter(Boolean))];
  const placeholder = "data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%27460%27 height=%27215%27%3E%3Crect width=%27460%27 height=%27215%27 fill=%27%23233443%27/%3E%3C/svg%3E";
  return <img src={sources[attempt] ?? placeholder} alt={attempt >= sources.length ? game.title : ""} loading="lazy" decoding="async" onError={() => setAttempt(n => Math.min(n + 1, sources.length))} />;
}
function Cover({game}: {game: Game}) {
  return <CoverImage key={game.id + ":" + game.image} game={game}/>;
}

export default function CatalogueDiscover() {
  const { i18n, t } = useTranslation("home");
  const pl = i18n.language.startsWith("pl");
  const playing = useAppSelector(state => Boolean(state.gameRunning.gameRunning));
  const language = pl ? "polish" : "english";
  const [params, setParams] = useSearchParams();
  const rawMode = params.get("view");
  const mode = tabs.some(([id]) => id === rawMode) ? rawMode! : "trending";
  const query = (params.get("term") ?? "").slice(0,200);
  const tagValue = Number(params.get("tag"));
  const tag = Number.isSafeInteger(tagValue) && tagValue > 0 && tagValue <= 1_000_000 ? tagValue : null;
  const rawOffset = Number(params.get("start"));
  const offset = Number.isSafeInteger(rawOffset) && rawOffset >= 0 && rawOffset <= 1_000_000 ? rawOffset : 0;
  const home = !rawMode && !query && !tag;
  const key = JSON.stringify([mode, query, tag, offset, language]);
  const [snapshot, setSnapshot] = useState<{key: string; page: Page} | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [featured, setFeatured] = useState<Page | null>(null);
  const [shelves, setShelves] = useState<{language: string; pages: Partial<Record<string, Page>>}>({language, pages: {}});
  const [slide, setSlide] = useState(0);
  const [hover, setHover] = useState<string | null>(null);
  const scroll = useRef<HTMLElement>(null);
  useEffect(() => {
    if (playing) return;
    let active = true;
    let busy = false;
    const refresh = async (force = false) => {
      if (!active || busy || document.hidden) return;
      busy = true;
      setLoading(true);
      try {
        const page = await window.electron.getKrystaSteamLiveCatalogue(mode, query, offset, tag, language, force);
        if (active) { setSnapshot({key, page}); setFailed(false); }
      } catch { if (active) setFailed(true); }
      finally { busy = false; if (active) setLoading(false); }
    };
    const onVisible = () => { void refresh(); };
    void refresh(retry > 0);
    const timer = window.setInterval(onVisible, 5 * 60_000);
    document.addEventListener("visibilitychange", onVisible);
    return () => { active = false; window.clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [key, mode, query, offset, tag, language, retry, playing]);
  useEffect(() => {
    if (!home || playing) return;
    let active = true, busy = false;
    const refresh = async (force = false) => {
      if (document.hidden || busy || !active) return;
      busy = true;
      try {
        const page = await window.electron.getKrystaSteamLiveCatalogue("featured", "", 0, null, language, force);
        if (active) { setFeatured(page); setSlide(n => Math.min(n, Math.max(0,page.games.length-1))); }
      } catch { /* Leave the last successful featured list visible. */ }
      finally { busy = false; }
    };
    const onVisible = () => { void refresh(); };
    void refresh(retry > 0);
    const timer = window.setInterval(onVisible, 5 * 60_000);
    document.addEventListener("visibilitychange", onVisible);
    return () => { active = false; window.clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [home, language, retry, playing]);
  useEffect(() => {
    if (!home || playing) return;
    let active = true;
    let busy = false;
    const refresh = async () => {
      if (!active || busy || document.hidden) return;
      busy = true;
      try {
        // Request one shelf at a time; the main process also coalesces requests.
        for (const [view] of homeShelves) {
          if (!active || document.hidden) break;
          try {
            const page = await window.electron.getKrystaSteamLiveCatalogue(view, "", 0, null, language);
            if (active) setShelves(current => ({language, pages: {...(current.language === language ? current.pages : {}), [view]: page}}));
          } catch { /* Preserve the previous shelf and let the next refresh retry. */ }
        }
      } finally { busy = false; }
    };
    void refresh();
    const timer = window.setInterval(refresh, 5 * 60_000);
    document.addEventListener("visibilitychange", refresh);
    return () => { active = false; window.clearInterval(timer); document.removeEventListener("visibilitychange", refresh); };
  }, [home, language, retry, playing]);
  const update = (view: string, nextTag: number | null = tag, term = query, start = 0) => {
    const next = new URLSearchParams({view});
    if (nextTag) next.set("tag", String(nextTag));
    if (term) next.set("term", term);
    if (start) next.set("start", String(start));
    setHover(null);
    setParams(next);
    scroll.current?.scrollIntoView({block: "start"});
  };
  const page = snapshot?.key === key ? snapshot.page : null;
  const games = home ? (page?.games ?? []).slice(0, 10) : page?.games ?? [];
  const preview = games.find(g => g.id === hover) ?? games[0];
  const hero = featured?.games[slide];
  if (playing) return <section className="catalogue-discover steam-live"><div className="catalogue-store-width steam-live__featured" role="status">{pl ? "Katalog wstrzymany na czas gry. Wznowi się automatycznie po jej zakończeniu." : "Catalogue paused during gameplay. It will resume automatically when the game closes."}</div></section>;
  return <section className="catalogue-discover steam-live">
    {home && hero && <section className="catalogue-store-width steam-live__featured">
      <h2>{pl ? "Wyróżnione i polecane" : "Featured & recommended"}</h2>
      <Link to={buildGameDetailsPath(asGame(hero))} className="steam-live__hero">
        <Cover game={hero}/><div><h2>{hero.title}</h2><span>{pl ? "Zobacz szczegóły gry" : "View game details"}</span></div>
      </Link>
      <nav className="steam-live__controls" aria-label={pl ? "Wyróżnione gry" : "Featured games"}>
        <Button theme="outline" disabled={slide === 0} onClick={() => setSlide(n => n-1)}>‹</Button>
        <span>{slide+1} / {featured!.games.length}</span>
        <Button theme="outline" disabled={slide+1 >= featured!.games.length} onClick={() => setSlide(n => n+1)}>›</Button>
      </nav>
    </section>}
    <section className="catalogue-store-width catalogue-discover__shelf" ref={scroll}>
      <div className="catalogue-discover__heading"><h2>{pl ? "Odkrywaj gry na Steam" : "Discover Steam games"}</h2>
        <Button theme="outline" size="small" disabled={loading} onClick={() => setRetry(n => n+1)}>{pl ? "Odśwież" : "Refresh"}</Button>
      </div>
      <div className="catalogue-discover__shelf-picker">
        {tabs.map(([id,label,en]) => <button key={id} type="button" aria-pressed={mode === id} onClick={() => id === "played" ? update(id,null,"") : update(id)}>{pl ? label : en}</button>)}
      </div>
      {(query || tag) && <div className="steam-live__controls"><span>{query || (pl ? "Kategoria Steam" : "Steam category")}</span><Button theme="outline" size="small" onClick={() => update("all",null,"")}>{pl ? "Wyczyść filtry" : "Clear filters"}</Button></div>}
      {page && <small>{pl ? "Dane Steam: " : "Steam data: "}{new Date(page.checkedAt).toLocaleString(i18n.language)} · {page.total.toLocaleString(i18n.language)} {pl ? "wyników" : "results"}</small>}
      {failed && <p role="status">{pl ? "Nie udało się odświeżyć Steam. Spróbuj ponownie po zakończeniu gry." : "Steam refresh failed. Try again after gameplay."}</p>}
      {!page && !failed && <p role="status">{pl ? "Wczytywanie katalogu Steam…" : "Loading Steam catalogue…"}</p>}
      {page && !games.length && <p role="status">{t("no_results")}</p>}
      {games.length > 0 && <div className="catalogue-discover__shelf-body">
        <div className="catalogue-discover__games">{games.map(game => <article key={game.id} className="catalogue-discover__game" data-highlighted={preview?.id === game.id}>
          <Link to={buildGameDetailsPath(asGame(game))} onPointerEnter={() => setHover(game.id)} onFocus={() => setHover(game.id)}>
            <Cover game={game}/><span><strong>{game.title}</strong><small>{game.players ? game.players + (pl ? " graczy teraz" : " players now") : game.release}</small></span>
          </Link><CatalogueWishlistButton game={asGame(game)}/>
        </article>)}</div>
        {preview && <aside className="catalogue-discover__preview"><Link to={buildGameDetailsPath(asGame(preview))}><strong>{preview.title}</strong><Cover game={preview}/><small>{preview.players ? preview.players + (pl ? " graczy teraz" : " players now") : preview.release}</small><small>{preview.review}</small></Link></aside>}
      </div>}
      {home && page && page.total > games.length && <div className="steam-live__controls"><Button theme="outline" onClick={() => update("trending",null,"")}>{pl ? "Zobacz wszystkie nowe i popularne" : "See all new & trending"}</Button></div>}
      {!home && page && <nav className="steam-live__controls">
        <Button theme="outline" disabled={offset === 0 || loading} onClick={() => update(mode,tag,query,Math.max(0,offset-PAGE_SIZE))}>{pl ? "Poprzednia" : "Previous"}</Button>
        <span>{Math.floor(offset/PAGE_SIZE)+1} / {Math.max(1,Math.ceil(page.total/PAGE_SIZE))}</span>
        <Button theme="outline" disabled={offset+PAGE_SIZE >= page.total || loading} onClick={() => update(mode,tag,query,offset+PAGE_SIZE)}>{pl ? "Następna" : "Next"}</Button>
      </nav>}
    </section>
    {home && shelves.language === language && homeShelves.map(([id,label,en]) => {
      const items = shelves.pages[id]?.games.slice(0, 6) ?? [];
      if (!items.length) return null;
      return <section key={id} className="catalogue-store-width steam-live__collection">
        <div className="catalogue-discover__heading"><h2>{pl ? label : en}</h2><Button size="small" theme="outline" onClick={() => update(id,null,"")}>{pl ? "Zobacz wszystkie" : "See all"}</Button></div>
        <div className="steam-live__collection-grid">{items.map(game => <article key={game.id}>
          <Link to={buildGameDetailsPath(asGame(game))}><Cover game={game}/><strong>{game.title}</strong><small>{game.release || game.review}</small></Link>
          <CatalogueWishlistButton game={asGame(game)}/>
        </article>)}</div>
      </section>;
    })}
    {home && <section className="catalogue-store-width catalogue-discover__browse"><h2>{t("browse_games")}</h2>
      <CatalogueCategories artworkForGenre={() => null} onChooseGenre={genre => update("all",genreTags[genre] ?? null,"")} onChooseTag={id => update("all",id,"")}/>
    </section>}
  </section>;
}
