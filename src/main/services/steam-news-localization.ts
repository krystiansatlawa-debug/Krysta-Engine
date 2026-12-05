// Steam's public store event payload, rather than a machine translation.
export type SteamNewsRow = {
  id: string;
  title: string;
  contents: string;
  url: string;
};

export function applySteamNewsLocalization<T extends SteamNewsRow>(
  items: readonly T[], payload: unknown, appId: string, language = 12
): T[] {
  const events = (payload as {events?: unknown} | null)?.events;
  if (!Array.isArray(events)) return [...items];
  const known = new Set(items.map(item => item.id));
  const localized = new Map<string, {title:string; contents:string}>();
  for (const event of events) {
    if (!event || String(event.appid) !== appId || event.hidden || !event.published) continue;
    const body = event.announcement_body;
    if (!body || body.hidden || body.banned || Number(body.language) !== language ||
      typeof body.gid !== "string" || !known.has(body.gid) ||
      typeof body.headline !== "string" || !body.headline.trim() ||
      typeof body.body !== "string" || !body.body.trim()) continue;
    localized.set(body.gid, {title:body.headline.slice(0,1000),contents:body.body.slice(0,60000)});
  }
  return items.map(item => {
    const value = localized.get(item.id);
    return value ? {...item,...value} : item;
  });
}
