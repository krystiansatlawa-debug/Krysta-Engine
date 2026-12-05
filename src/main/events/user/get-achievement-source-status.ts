import { db, gamesSublevel, levelKeys } from "@main/level";
import type { GameShop, UserPreferences } from "@types";
import { collectGameAchievementFiles } from "@main/services/achievements/collect-game-achievement-files";
import { hasTrackedGamesRunning } from "@main/services/game-running-state";
import { registerEvent } from "../register-event";

type Status = { state: "detected" | "waiting" | "unavailable" | "account" | "paused" | "error"; sources: string[]; count: number };
const status = (state: Status["state"], sources: string[] = [], count = 0): Status => ({state,sources,count});
const pending = new Map<string, Promise<Status>>();

async function check(shop: GameShop, objectId: string): Promise<Status> {
  const key = levelKeys.game(shop, objectId);
  const game = await gamesSublevel.get(key).catch(() => undefined);
  if (!game || game.isDeleted) return status("unavailable");
  if ((game.ubisoftAchievementObjectId || (game.ubisoftLauncherId && game.ubisoftInstallPath)) && !game.hasActiveSteamImport && !game.hasActiveEpicImport && game.source !== "steam" && game.source !== "epic") return status("account", ["Ubisoft Connect"]);
  if (game.rockstarAchievementTitle && !game.hasActiveSteamImport && !game.hasActiveEpicImport && game.source !== "steam" && game.source !== "epic") return status("account", ["Rockstar Games"]);
  if (shop !== "steam") return status("account", [shop === "epic" ? "Epic Games" : /^(?:ubi-owned-|ubisoft-)/.test(objectId) ? "Ubisoft Connect" : ""]);
  // Do not add a separate disk scan while any game is running.
  if (hasTrackedGamesRunning()) return status("paused");
  const preferences = await db.get<string, UserPreferences | null>(levelKeys.userPreferences,{valueEncoding:"json"}).catch(() => null);
  const files = await collectGameAchievementFiles(game, {
    includeLegacySharedSources: true,
    includeAdditionalLocalSources: true,
    includeSteamCache: preferences?.enableSteamAchievements ?? false,
    awaitGameDirectoryLocations: true,
  });
  if (!files.length) return status(game.executablePath ? "waiting" : "unavailable");
  return status("detected", [...new Set(files.map(file=>String(file.type)))].sort(), new Set(files.map(file=>file.filePath)).size);
}

registerEvent("getAchievementSourceStatus", async (_event, objectId: unknown, shop: unknown): Promise<Status> => {
  if (typeof objectId !== "string" || objectId.length > 200 || !/^[a-zA-Z0-9_.:-]+$/.test(objectId) || typeof shop !== "string" || !["steam","epic","custom","launchbox","gog"].includes(shop)) return status("unavailable");
  // Only saved library records are inspected; renderer cannot supply file paths.
  const key = levelKeys.game(shop as GameShop, objectId);
  const existing = pending.get(key);
  if (existing) return existing;
  const task = check(shop as GameShop, objectId).catch(() => status("error")).finally(()=>pending.delete(key));
  pending.set(key,task);
  return task;
});
