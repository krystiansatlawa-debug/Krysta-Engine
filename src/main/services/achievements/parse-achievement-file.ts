import { Cracker } from "@shared";
import { UnlockedAchievement } from "@types";
import { existsSync, lstatSync } from "node:fs";
import path from "node:path";
import { readFltAchievementMarkers } from "./flt-achievement-markers";
import { readSmartSteamEmuStats } from "./smart-steam-emu-achievements";
import { achievementsLogger } from "../logger";
import {
  iniParse,
  isExplicitAchievementUnlock,
  jsonParse,
  process3DM,
  processCreamAPI,
  processDefault,
  processGoldberg,
  processOnlineFix,
  processRazor1911,
  processRld,
  processSkidrow,
  processExplicitLocalAchievementState,
  processSectionAchievementState,
} from "./parse-achievement-formats";

const processFltFolder = readFltAchievementMarkers;

export const processSteamCacheAchievement = (input: unknown): UnlockedAchievement[] => {
  const blocks = Array.isArray(input)
    ? input.filter((entry) => Array.isArray(entry) && entry[0] === "achievements").map((entry) => entry[1])
    : input && typeof input === "object" ? [(input as Record<string, unknown>).achievements] : [];
  const result = new Map<string, UnlockedAchievement>();
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    const record = block as Record<string, unknown>;
    const data = (record.data ?? record) as Record<string, unknown>;
    for (const list of [data.vecHighlight, data.vecAchieved, data.vecAchievements]) {
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (!entry || !isExplicitAchievementUnlock(entry.bAchieved) ||
            typeof entry.strID !== "string" || !entry.strID.trim()) continue;
        const time = Number(entry.rtUnlocked);
        const unlockTime = Number.isFinite(time) && time > 0 ? (time >= 1e12 ? time : time * 1000) : 0;
        const key = entry.strID.toLowerCase();
        const previous = result.get(key);
        if (!previous || (!previous.unlockTime && unlockTime)) result.set(key, { name: entry.strID, unlockTime });
      }
    }
  }
  return [...result.values()];
};

const ACHIEVEMENT_PARSERS: Partial<
  Record<Cracker, (filePath: string) => UnlockedAchievement[]>
> = {
  [Cracker.codex]: (filePath) => processDefault(iniParse(filePath)),
  [Cracker.rune]: (filePath) => processDefault(iniParse(filePath)),
  [Cracker.onlineFix]: (filePath) => processOnlineFix(iniParse(filePath)),
  [Cracker.goldberg]: (filePath) => processGoldberg(jsonParse(filePath)),
  [Cracker.rld]: (filePath) => processRld(iniParse(filePath)),
  [Cracker.skidrow]: (filePath) => processSkidrow(iniParse(filePath)),
  [Cracker._3dm]: (filePath) => process3DM(iniParse(filePath)),
  [Cracker.ali213]: (filePath) =>
    processDefault(iniParse(filePath), "HaveAchieved", "HaveAchievedTime"),
  [Cracker.flt]: processFltFolder,
  [Cracker.creamAPI]: (filePath) => processCreamAPI(iniParse(filePath)),
  [Cracker.empress]: (filePath) => processGoldberg(jsonParse(filePath)),
  [Cracker.razor1911]: processRazor1911,
  [Cracker.Steam]: (filePath) =>
    processSteamCacheAchievement(jsonParse(filePath)),
};

export const parseAchievementFile = (
  filePath: string,
  type: Cracker,
  catalogue: readonly { name: string }[] = []
): UnlockedAchievement[] => {
  if (!existsSync(filePath)) return [];

  if (type === Cracker.localAchievementState || type === Cracker.rle || type === Cracker.cpy || type === Cracker.userstats) {
    try {
      const stat = lstatSync(filePath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4 * 1024 * 1024 || !catalogue.length) return [];
      const data = path.extname(filePath).toLowerCase() === ".json" ? jsonParse(filePath) : iniParse(filePath);
      const merged = new Map<string, UnlockedAchievement>();
      for (const item of [...processExplicitLocalAchievementState(data, catalogue), ...processSectionAchievementState(data, catalogue)]) {
        const previous = merged.get(item.name);
        if (!previous || (!previous.unlockTime && item.unlockTime)) merged.set(item.name, item);
      }
      return [...merged.values()];
    } catch (error) {
      achievementsLogger.error("Local achievement state could not be read", error);
      return [];
    }
  }

  if (type === Cracker.smartSteamEmu) {
    try {
      return readSmartSteamEmuStats(filePath, catalogue);
    } catch (error) {
      achievementsLogger.error(`Error reading SmartSteamEmu stats - ${filePath}`, error);
      return [];
    }
  }

  const parseAchievements = ACHIEVEMENT_PARSERS[type];

  if (!parseAchievements) {
    achievementsLogger.log(
      `Unprocessed ${type} achievements found on ${filePath}`
    );
    return [];
  }

  try {
    return parseAchievements(filePath).filter((achievement) =>
      Boolean(achievement.name?.trim())
    );
  } catch (err) {
    achievementsLogger.error(`Error parsing ${type} - ${filePath}`, err);
    return [];
  }
};
