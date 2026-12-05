import { app } from "electron";
import { db, levelKeys } from "@main/level";
import { readdir, stat, readFile } from "node:fs/promises";
import { join, isAbsolute } from "node:path";
import type { SteamAchievement, UserAchievement } from "@types";
import { presentRockstarAwards, type RockstarAward } from "./rockstar-achievement-data";

const limit = 16 * 1024 * 1024;
const signature = Buffer.from([1, 0, 2, 0]);
const normalize = (s: string) => s.normalize("NFC").trim().toLowerCase().replace(/\s+/g, " ");

export function parseRockstarNames(bytes: Buffer): string[][] {
  const result: string[][] = [];
  if (bytes.length > limit) return result;
  for (let pos = bytes.indexOf(signature); pos >= 0; pos = bytes.indexOf(signature, pos + 4)) {
    if (pos + 36 > bytes.length) break;
    const count = bytes.readUInt32BE(pos + 16);
    const offsets = bytes.readUInt32BE(pos + 20);
    const tableLength = bytes.readUInt32BE(pos + 28);
    const poolLength = bytes.readUInt32BE(pos + 32);
    if (bytes.readUInt32BE(pos + 12) !== 1 || !count || count > 6000 ||
        count % 3 || offsets !== count || tableLength !== count * 2) continue;
    const table = pos + 36;
    const pool = table + tableLength;
    if (pool + poolLength > bytes.length) continue;
    const names: string[] = [];
    let start = 0, valid = true;
    for (let i = 0; i < count; i++) {
      const end = bytes.readUInt16BE(table + i * 2);
      if (end < start || end > poolLength) { valid = false; break; }
      if (i % 3 === 0) names.push(bytes.toString("utf8", pool + start, pool + end));
      start = end;
    }
    if (valid && names.every(Boolean)) result.push(names);
  }
  return result;
}

export function matchRockstarCatalogue(tables: readonly string[][], catalogue: readonly SteamAchievement[]) {
  if (!catalogue.length) return null;
  const matches = new Map<string, { id: string; title: string; description: string; icon: string }[]>();
  for (const names of tables) {
    // All catalogue entries must map uniquely. Do not silently label unknown rows as locked.
    const normalized = names.map(normalize);
    const definitions = catalogue.flatMap(row => {
      const name = normalize(row.displayName);
      const index = normalized.indexOf(name);
      return name && index >= 0 && normalized.lastIndexOf(name) === index
        ? [{ id: String(index + 1), title: row.displayName, description: row.description ?? "", icon: row.icon }]
        : [];
    });
    if (definitions.length !== catalogue.length || new Set(definitions.map(d => d.id)).size !== definitions.length ||
        names.length < catalogue.length) continue;
    matches.set(definitions.map(d => d.id).join(","), definitions);
  }
  return matches.size === 1 ? [...matches.values()][0] : null;
}

export async function presentNativeRockstarAchievements(
  catalogue: readonly SteamAchievement[], awards: readonly RockstarAward[],
  loadEnglishCatalogue?: () => Promise<readonly SteamAchievement[]>
): Promise<UserAchievement[]> {
  const documents = [...new Set([
    app.getPath("documents"),
    ...[process.env.USERPROFILE, process.env.OneDrive, process.env.OneDriveConsumer, process.env.OneDriveCommercial]
      .filter((root): root is string => !!root && isAbsolute(root))
      .map(root => join(root, "Documents")),
  ])];
  const titleRoots = new Set<string>();
  for (const root of documents) {
    const social = join(root, "Rockstar Games", "Social Club");
    titleRoots.add(join(social, "Titles"));
    const profiles = await readdir(join(social, "Profiles"), { withFileTypes: true }).catch(() => []);
    for (const profile of profiles.filter(entry => entry.isDirectory()).slice(0, 16))
      titleRoots.add(join(social, "Profiles", profile.name, "Titles"));
  }
  const tables: string[][] = [];
  let checked = 0;
  let bytes = 0;
  for (const directory of titleRoots) {
    if (checked >= 128 || bytes >= 64 * 1024 * 1024) break;
    const folders = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const folder of folders.filter(f => f.isDirectory()).slice(0, 64)) {
      if (++checked > 128 || bytes >= 64 * 1024 * 1024) break;
      try {
        const file = join(directory, folder.name, "metadata.dat");
        const info = await stat(file);
        if (!info.isFile() || !info.size || info.size > limit || bytes + info.size > 64 * 1024 * 1024) continue;
        bytes += info.size;
        tables.push(...parseRockstarNames(await readFile(file)));
      } catch { /* Missing metadata does not establish a locked achievement. */ }
    }
  }
  let definitions = matchRockstarCatalogue(tables, catalogue);
  if (!definitions && loadEnglishCatalogue && tables.length) {
    // Match the local Rockstar table in English, then use the translated
    // display strings by the stable Steam catalogue key, never by list order.
    const english = await loadEnglishCatalogue();
    const verified = matchRockstarCatalogue(tables, english);
    if (verified) {
      const byName = new Map(catalogue.map(row => [row.name, row]));
      definitions = verified.map((definition, index) => {
        const localized = byName.get(english[index].name);
        return localized ? { ...definition, title: localized.displayName,
          description: localized.description ?? definition.description,
          icon: localized.icon || definition.icon } : definition;
      });
    }
  }
  // A missing local Social Club table must not hide verified account unlocks.
  // Never guess a Steam name from a Rockstar numeric ID or mark unknown rows as locked.
  const language = await db.get<string, string>(levelKeys.language, { valueEncoding: "utf8" }).catch(() => undefined);
  const polish = /^pl(?:[-_]|$)/i.test(language ?? "");
  if (!definitions && !awards.length)
    throw Error("Rockstar achievement catalogue could not be verified against local Social Club metadata");
  const known = definitions ?? [];
  const ids = new Set(known.map(row => row.id));
  const unknown = awards.filter(award => !ids.has(award.id)).map(award => ({
    id: award.id,
    title: polish ? `Osiągnięcie Rockstar #${award.id}` : `Rockstar achievement #${award.id}`,
    description: polish
      ? "Odblokowanie potwierdzone na koncie Rockstar. Brak zweryfikowanej nazwy osiągnięcia."
      : "Unlock verified on the Rockstar account. Achievement name could not be verified.",
    icon: "",
  }));
  return presentRockstarAwards([...known, ...unknown], awards);
}
