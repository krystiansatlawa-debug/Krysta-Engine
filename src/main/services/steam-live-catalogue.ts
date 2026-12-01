export const steamCatalogueModes = ["featured", "trending", "new", "upcoming", "top", "played", "rated", "alphabetical", "all"] as const;
export type SteamCatalogueMode = typeof steamCatalogueModes[number];
export type SteamCatalogueGame = { id: string; title: string; image: string; release: string; review: string; players?: string };
export type SteamCataloguePage = { games: SteamCatalogueGame[]; total: number; offset: number; checkedAt: number };
export const STEAM_CATALOGUE_PAGE_SIZE = 24;

export function makeSteamCatalogueURL(mode: SteamCatalogueMode, query: string, offset: number, tag: number | null, language: string) {
  if (!steamCatalogueModes.includes(mode)) throw new Error("Invalid catalogue category");
  const url = new URL(mode === "featured" ? "https://store.steampowered.com/api/featured/" : mode === "played" ? "https://store.steampowered.com/charts/mostplayed" : "https://store.steampowered.com/search/results/");
  if (mode === "played") { url.searchParams.set("l", language === "polish" ? "polish" : "english"); return url; }
  if (mode === "featured") {
    url.searchParams.set("cc", "PL");
    url.searchParams.set("l", language === "polish" ? "polish" : "english");
    return url;
  }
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
  if (mode === "rated") p.set("sort_by", "Reviews_DESC");
  if (mode === "alphabetical") p.set("sort_by", "Name_ASC");

  return url;
}

// Parse only inert markup, never render remote HTML or transfer commerce fields.
export async function parseSteamCatalogueRows(html: string): Promise<SteamCatalogueGame[]> {
  const { JSDOM } = await import("jsdom");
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

export function parseSteamFeatured(data: unknown): SteamCatalogueGame[] {
  const featured = data as { featured_win?: unknown; large_capsules?: unknown } | null;
  if (!featured || !Array.isArray(featured.featured_win)) throw new Error("Invalid featured catalogue");
  const games = new Map<string, SteamCatalogueGame>();
  for (const raw of [...featured.featured_win, ...(Array.isArray(featured.large_capsules) ? featured.large_capsules : [])]) {
    const id = String(raw?.id ?? "");
    if (!/^\d{1,10}$/.test(id) || typeof raw?.name !== "string" ||
        (raw.type !== undefined && raw.type !== 0) || games.has(id)) continue;
    games.set(id, { id, title: raw.name.slice(0,250), image: "https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/" + id + "/header.jpg", release: "", review: "" });
  }
  return [...games.values()].slice(0, STEAM_CATALOGUE_PAGE_SIZE);
}

export async function parseSteamMostPlayed(html: string): Promise<SteamCatalogueGame[]> {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM(html);
  try {
    const games = new Map<string, SteamCatalogueGame>();
    for (const row of dom.window.document.querySelectorAll("tr")) {
      const cells = row.querySelectorAll("td");
      if (cells.length < 5 || !/^\d+$/.test(cells[0].textContent?.trim() ?? "")) continue;
      const link = Array.from(row.querySelectorAll("a[href]")).find(a => /^https:\/\/store\.steampowered\.com\/app\/\d+/.test(a.getAttribute("href") ?? "") && a.textContent?.trim());
      const id = link?.getAttribute("href")?.match(/\/app\/(\d{1,10})(?:\/|$)/)?.[1];
      const title = link?.textContent?.trim().slice(0, 250);
      const players = cells[cells.length - 2].textContent?.trim().slice(0, 40);
      if (!id || !title || games.has(id)) continue;
      games.set(id, {id, title, image: "https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/" + id + "/header.jpg", release:"", review:"", players});
    }
    if (!games.size) throw new Error("Steam charts format unavailable");
    return [...games.values()].slice(0,100);
  } finally { dom.window.close(); }
}
