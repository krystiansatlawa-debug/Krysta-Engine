import type { LudusaviBackup } from "@types";

/** Rust canonicalize on Windows returns \\?\C:\... (or //?/C:/...).
 * Normalize only ordinary drive/UNC namespaces, not device paths. */
export function stripWindowsSavePathPrefix(value:string):string {
  const slash=value.replace(/\\/g,"/");
  if(/^\/\/\?\/[a-z]:\//i.test(slash))return slash.slice(4);
  if(/^\/\/\?\/UNC\//i.test(slash))return "//"+slash.slice(8);
  return slash;
}

const normalizeTitle = (value: string) =>
  value.normalize("NFKC").trim().toLocaleLowerCase("en-US");

/** A singleton response is not evidence that it belongs to the requested game. */
export function selectLudusaviSaveFiles(
  data: LudusaviBackup | null,
  identities: readonly string[]
): string[] {
  const games = Object.entries(data?.games ?? {});
  for (const identity of identities) {
    const exact = games.filter(([name]) => name === identity);
    const candidates = exact.length ? exact : games.filter(([name]) =>
      normalizeTitle(name) === normalizeTitle(identity));
    if (candidates.length !== 1) continue;
    const [, game] = candidates[0];
    if (game.decision !== "Processed") continue;
    return Object.entries(game.files ?? {})
      .filter(([, file]) => file.decision === "Processed" && file.change !== "Removed")
      .map(([filePath]) => filePath);
  }
  return [];
}

const excludedDirectories = new Set([
  "cache", "caches", "shadercache", "shader cache", "gpucache",
  "dxcache", "d3dscache", "pipelinecache",
  "deriveddatacache", "webcache", "code cache", "logs", "log",
  "crashdumps", "crashreports", "crashes", "screenshots", "recordings",
  "temp", "tmp",
]);
const excludedNames = new Set([
  "remotecache.vdf", "steam_autocloud.vdf", ".steam-cloud-state.json", "steam-cloud-state.json", "desktop.ini", "thumbs.db",
  ".ds_store", "gameusersettings.ini", "engine.ini", "input.ini",
  "graphicssettings.xml", "graphics.ini", "settings.ini", "settings.cfg",
  "settings.json", "config.ini", "config.cfg", "config.json",
  "options.ini", "options.cfg", "options.json", "user.settings",
]);
const excludedExtension = /\.(?:exe|dll|sys|so|dylib|msi|pak|ucas|utoc|log|dmp|tmp|temp|lock|etl|png|jpe?g|webp|mp4|mkv|webm|avi)$/i;
const saveExtension = /\.(?:sav|save|savegame|srm|state\d*|st\d+|ess|fos|sl2|co2|sgd|rpgsave|rvdata2?|rxdata|lsv|savegame\d*)$/i;
const saveDirectory = /^(?:save(?:s|game(?:s)?|data)?|saved[ _-]?games|save[ _-]?files|gamesaves|remote)$/i;
const saveName = /^(?:SGTA\d+|SRDR\d+|SGRDR\d+|(?:save(?:game)?|slot)[ _-]?\d+|(?:autosave|quicksave|manualsave)(?:[ _-]?\d+)?)(?:\.[a-z0-9]+)?$/i;

/**
 * The caller must already have a game-specific manifest or emulator rule.
 * Never use this as a reason to crawl arbitrary user folders.
 * Broad manifest results require additional positive evidence of save data.
 * Precise native/emulator save rules may contain legitimate extensionless,
 * binary or JSON companions, so do not restrict them to .sav.
 */
export function isKrystaSaveCandidate(filePath: string, precise: boolean): boolean {
  const segments = filePath.replace(/\\/g, "/").split("/").filter(Boolean);
  const name = segments.pop() ?? "";
  const lower = name.toLowerCase();
  if (!name || excludedNames.has(lower) || excludedExtension.test(lower)) return false;
  // Only inspect the directories below the user profile/install location:
  // an ancestor named Temp or Cache should not invalidate a precise save rule.
  const nearby = segments.slice(-5);
  const hasSaveLocation = nearby.some((part) => saveDirectory.test(part));
  const lastSaveDirectory = nearby.map((part) => saveDirectory.test(part)).lastIndexOf(true);
  if (nearby.slice(lastSaveDirectory + 1).some((part) => excludedDirectories.has(part.toLowerCase()))) return false;
  if (/\.(?:ini|cfg|conf|vdf)$/i.test(lower) && !saveExtension.test(lower)) return false;
  return precise || saveExtension.test(lower) || saveName.test(name) || hasSaveLocation;
}

/** Shared emulator directories are not game-specific; require a verified store ID. */
export const alternateSaveManifestTitles = [
  "Goldberg Fork (Emulator)", "Goldberg (Emulator)", "OnlineFix (Emulator)",
  "EMPRESS (Emulator)", "Rune (Emulator)", "Codex (Emulator)",
  "SkidRow (Emulator)", "SmartSteamEmu (Emulator)", "CreamApi (Dlc Unlocker)",
  "Razor1911 (Emulator)", "FLT (Emulator)", "TENOKE (Emulator)", "UniverseLAN (Emulator)",
] as const;

export function selectAlternateGameSaveFiles(data: LudusaviBackup | null, steamId: string): string[] {
  if (!/^\d+$/.test(steamId)) return [];
  return [...new Set(alternateSaveManifestTitles.flatMap(title =>
    selectLudusaviSaveFiles(data, [title]).filter(file => {
      const parts = file.replace(/\\/g, "/").split("/");
      const name = parts.pop() ?? "";
      return parts.includes(steamId) &&
        !/^(?:achievements|stats|user_stats|steam_settings|account_name|user_steam_id)(?:\.|$)/i.test(name) &&
        isKrystaSaveCandidate(file, false);
    })
  ))];
}

/** Match only independently discovered local files, never create a path from remote input.
 * A unique matching save filename is a relocation candidate, not proof of format compatibility.
 */
export function mapRelocatedSaveFiles(originals: readonly string[], locals: readonly string[], windows: boolean): Map<string,string> | null {
  const normalize = (value: string) => {
    const slash = windows ? stripWindowsSavePathPrefix(value) : value.replace(/\\/g, "/");
    return windows ? slash.toLowerCase() : slash;
  };
  const basename = (value: string) => normalize(value).split("/").pop() ?? "";
  const result = new Map<string,string>();
  const used = new Set<string>();
  for (const original of originals) {
    const exact = locals.filter(local => normalize(local) === normalize(original));
    const matches = exact.length ? exact : locals.filter(local =>
      basename(local) === basename(original) && isKrystaSaveCandidate(local, false));
    if (matches.length !== 1 || used.has(normalize(matches[0]))) return null;
    used.add(normalize(matches[0]));
    result.set(original, matches[0]);
  }
  return result;
}

export type SaveFormat = "gzip" | "zip" | "sqlite" | "gvas" | "json" | "xml" | "unknown";
export function identifySaveFormat(bytes: Uint8Array): SaveFormat {
  const b = Buffer.from(bytes);
  if (b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b) return "gzip";
  if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && ((b[2] === 3 && b[3] === 4) || (b[2] === 5 && b[3] === 6))) return "zip";
  if (b.subarray(0,16).toString("ascii") === "SQLite format 3\0") return "sqlite";
  if (b.subarray(0,4).toString("ascii") === "GVAS") return "gvas";
  const text = b.toString("utf8").replace(/^\uFEFF/, "").trimStart();
  if (/^(?:\{\s*(?:"|\})|\[\s*(?:"|\{|\[|\]|-?\d|true|false|null))/.test(text)) return "json";
  if (/^<\?xml\s/.test(text)) return "xml";
  return "unknown";
}
export function compareSaveFormats(source: Uint8Array, target: Uint8Array): "mismatch" | "matching-container" | "unknown" {
  const a = identifySaveFormat(source), b = identifySaveFormat(target);
  if (a === "unknown" || b === "unknown") return "unknown";
  return a === b ? "matching-container" : "mismatch";
}

/** Conservative folder aliases: do not match substrings or confuse sequels. */
export function profileGameFolderMatches(title: string, folder: string): boolean {
  const key = (v: string) => v.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const target = key(title), candidate = key(folder);
  if (target.length < 5) return false;
  const aliases: Record<string, readonly string[]> = {
    roadcraft: ["roadcraftgame"],
    callofdutyworldatwar: ["codwaw", "codworldatwar"],
    reddeadredemption2: ["rdr2"],
  };
  return candidate === target || (aliases[target] ?? []).includes(candidate);
}

export function isProfileSaveDirectory(name: string): boolean {
  return /^(?:save|saves|savegame|savedgames|savegames|savedata|savefiles|gamesaves|gamesavedata)$/i.test(name.replace(/[ _-]/g, ""));
}

/** Profile folders can also hold unrelated settings; require positive save evidence. */
export function isProfileProgressFile(title: string, file: string): boolean {
  const name = file.replace(/\\/g, "/").split("/").pop() ?? "";
  if (!isKrystaSaveCandidate(file, true)) return false;
  if (isKrystaSaveCandidate(file, false)) return true;
  return title.toLowerCase().replace(/[^a-z0-9]/g, "") === "callofdutyworldatwar" && /\.svg$/i.test(name);
}
