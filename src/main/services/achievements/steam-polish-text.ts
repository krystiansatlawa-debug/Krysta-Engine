// Public Steam global achievements HTML. Text-only projection, never unlocks.
import type { SteamAchievement } from "@types";

export type SteamText = { title: string; description: string };
export function steamIconHash(value: string) {
  return /\/([a-f0-9]{40})\.(?:jpg|jpeg|png|webp)(?:[?#]|$)/i.exec(value)?.[1].toLowerCase();
}
function plain(value: string) {
  const named: Record<string,string> = {amp:"&",lt:"<",gt:">",quot:'"',apos:"'",nbsp:" "};
  return value.replace(/<[^>]*>/g,"").replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (whole, entity: string) => {
    if (entity[0] !== "#") return named[entity.toLowerCase()] ?? whole;
    const num = entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2),16) : parseInt(entity.slice(1),10);
    return num > 0 && num <= 0x10ffff && !(num >= 0xd800 && num <= 0xdfff) ? String.fromCodePoint(num) : whole;
  }).trim();
}
export function parseSteamPolishText(html: string, appId: string): Map<string, SteamText> {
  const rows = new Map<string, SteamText>();
  const ambiguous = new Set<string>();
  if (html.length > 4_000_000 || !/^\d{1,10}$/.test(appId)) return rows;
  // Accept only the localized global-statistics page, not a login/error page.
  if (!/<html\b[^>]*\blang=["']pl(?:-PL)?["']/i.test(html)) return rows;
  for (const block of html.split(/<div(?=[^>]*\bclass=["'][^"']*\bachieveRow\b)/i).slice(1)) {
    const row = block.slice(0,10000);
    const image = /<img\b[^>]*\bsrc=["']([^"']+)["']/i.exec(row)?.[1] ?? "";
    const hash = steamIconHash(image);
    if (!hash || !image.includes("/apps/"+appId+"/")) continue;
    const title = plain(/<h3\b[^>]*>([\s\S]*?)<\/h3>/i.exec(row)?.[1] ?? "");
    const description = plain(/<h5\b[^>]*>([\s\S]*?)<\/h5>/i.exec(row)?.[1] ?? "");
    if (!title || title.length > 1000 || description.length > 6000) continue;
    if (rows.has(hash) || ambiguous.has(hash)) {
      rows.delete(hash); ambiguous.add(hash); continue;
    }
    rows.set(hash,{title,description});
  }
  return rows;
}
export function overlaySteamPolishText<T extends SteamAchievement>(catalogue: readonly T[], text: ReadonlyMap<string,SteamText>): T[] {
  const counts = new Map<string,number>();
  for (const row of catalogue) {
    const hash = steamIconHash(row.icon ?? "");
    if (hash) counts.set(hash,(counts.get(hash) ?? 0)+1);
  }
  return catalogue.map(row => {
    const hash = steamIconHash(row.icon ?? "");
    const match = hash && counts.get(hash) === 1 ? text.get(hash) : undefined;
    if (!match) return row;
    return {...row,displayName:match.title,description:match.description || row.description};
  });
}
