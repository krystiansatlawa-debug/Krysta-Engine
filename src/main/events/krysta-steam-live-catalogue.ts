import { ipcMain, net } from "electron";
import { hasTrackedGamesRunning, onTrackedGamesRunningChange } from "@main/services/game-running-state";
import { makeSteamCatalogueURL, parseSteamCatalogueRows, parseSteamFeatured, parseSteamMostPlayed, STEAM_CATALOGUE_PAGE_SIZE, steamCatalogueModes, type SteamCatalogueMode, type SteamCataloguePage } from "@main/services/steam-live-catalogue";

const cache = new Map<string, SteamCataloguePage>();
const pending = new Map<string, Promise<SteamCataloguePage>>();
const TTL = 5 * 60_000;
async function getPage(mode: unknown, query: unknown, offset: unknown, tag: unknown, lang: unknown, force: unknown = false): Promise<SteamCataloguePage> {
  if (typeof mode !== "string" || !steamCatalogueModes.includes(mode as SteamCatalogueMode) ||
      typeof query !== "string" || query.length > 200 ||
      typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000 ||
      (tag !== null && (typeof tag !== "number" || !Number.isSafeInteger(tag) || tag <= 0 || tag > 1_000_000)))
    throw new Error("Invalid Steam catalogue request");
  const url = makeSteamCatalogueURL(mode as SteamCatalogueMode, query, offset, tag as number | null, lang === "polish" ? "polish" : "english");
  const key = mode === "played" ? url.href + "#" + offset : url.href;
  const cached = cache.get(key);
  if (cached && (hasTrackedGamesRunning() || (force !== true && Date.now() - cached.checkedAt < TTL) || Date.now() - cached.checkedAt < 15_000)) return cached;
  if (hasTrackedGamesRunning()) throw new Error("Catalogue refresh paused during gameplay");
  const existing = pending.get(key);
  if (existing) return existing;
  if (pending.size >= 3) throw new Error("Catalogue busy");
  const controller = new AbortController();
  const unsubscribe = onTrackedGamesRunningChange(() => { if (hasTrackedGamesRunning()) controller.abort(); });
  const task = (async () => {
    try {
      const response = await net.fetch(url.href, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) });
      if (!response.ok) throw new Error("Steam catalogue unavailable");
      const raw = await response.text();
      if (raw.length > 2_000_000) throw new Error("Steam response too large");
      controller.signal.throwIfAborted();
      let games: SteamCataloguePage["games"];
      let total: number;
      if (mode === "played") {
        const chart = await parseSteamMostPlayed(raw);
        total = chart.length;
        games = chart.slice(offset, offset + STEAM_CATALOGUE_PAGE_SIZE);
      } else {
        const data = JSON.parse(raw);
        if (mode !== "featured" && (typeof data.results_html !== "string" || !Number.isSafeInteger(data.total_count) || data.total_count < 0)) throw new Error("Invalid Steam catalogue response");
        games = mode === "featured" ? parseSteamFeatured(data) : await parseSteamCatalogueRows(data.results_html);
        total = mode === "featured" ? games.length : data.total_count;
      }
      controller.signal.throwIfAborted();
      const page = { games, total, offset, checkedAt: Date.now() };
      if (page.total > offset && !page.games.length) throw new Error("Steam catalogue format changed");
      cache.delete(key);
      cache.set(key, page);
      while (cache.size > 24) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      return page;
    } catch (error) {
      if (cached) return cached;
      throw error;
    } finally { unsubscribe(); pending.delete(key); }
  })();
  pending.set(key, task);
  return task;
}
ipcMain.handle("krysta:steam-live-catalogue", (_event, mode, query, offset, tag, language, force) => getPage(mode, query, offset, tag, language, force));
