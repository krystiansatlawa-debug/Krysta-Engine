import { JSDOM } from "jsdom";

export const steamCatalogueModes = ["featured", "trending", "new", "upcoming", "top", "all"] as const;
export type SteamCatalogueMode = typeof steamCatalogueModes[number];
export type SteamCatalogueGame = { id: string; title: string; image: string; release: string; review: string };
export type SteamCataloguePage = { games: SteamCatalogueGame[]; total: number; offset: number; checkedAt: number };
export const STEAM_CATALOGUE_PAGE_SIZE = 24;

export function makeSteamCatalogueURL(mode: SteamCatalogueMode, query: string, offset: number, tag: number | null, language: string) {
  if (!steamCatalogueModes.includes(mode)) throw new Error("Invalid catalogue category");
  const url = new URL("https://store.steampowered.com/search/results/");
  const p = url.searchParams;
  p.set("query", "");
  p.set("start", String(offset));
  p.set("count", String(STEAM_CATALOGUE_PAGE_SIZE));
  p.set("infinite", "1");
  p.set("category1", "998"); // games, not software or DLC
  p.set("cc", "PL");
  p.set("l", language === "polish" ? "polish" : "english");
  if (query.trim()) p.set("term", query.trim().slice(0, 200));
  if (tag !== null) p.set("tags", String(tag));
  if (mode === "trending") p.set("filter", "popularnew");
  if (mode === "new") { p.set("filter", "released"); p.set("sort_by", "Released_DESC"); }
  if (mode === "upcoming") p.set("filter", "popularcomingsoon");
  if (mode === "top") p.set("filter", "topsellers");
  if (mode === "featured") p.set("filter", "popularnew");
  return url;
}

// Parse only inert markup, never render remote HTML or transfer commerce fields.
export function parseSteamCatalogueRows(html: string): SteamCatalogueGame[] {
  const dom = new JSDOM(html);
  try {
    const rows = dom.window.document.querySelectorAll("a.search_result_row");
    const games = new Map<string, SteamCatalogueGame>();
    for (const row of rows) {
      const match = row.getAttribute("href")?.match(/^https:\/\/store\.steampowered\.com\/app\/(\d{1,10})(?:\/|$)/);
      if (!match) continue;
      const id = match[1];
      const title = row.querySelector(".title")?.textContent?.trim().slice(0, 250);
      if (!title || games.has(id)) continue;
      const review = row.querySelector(".search_review_summary")?.getAttribute("data-tooltip-html")?.split(/<br\s*\/?>/i)[0]?.replace(/<[^>]*>/g, "").trim().slice(0, 100) ?? "";
      games.set(id, {
        id, title,
        image: "https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/" + id + "/header.jpg",
        release: row.querySelector(".search_released")?.textContent?.trim().slice(0, 100) ?? "",
        review,
      });
    }
    return [...games.values()].slice(0, STEAM_CATALOGUE_PAGE_SIZE);
  } finally { dom.window.close(); }
}
