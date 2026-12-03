import type { Game, GameShop, UnlockedAchievement } from "@types";
import { db, gamesSublevel, levelKeys } from "@main/level";
import { HydraApi } from "../hydra-api";
import { mergeRestoredUnlocks } from "./cloud-achievement-restore-data";

// Historical observations belong to the game and local account, not its
// installer or executable path. They are never published as new unlocks.
const records = db.sublevel<string, UnlockedAchievement[]>(
  "krysta-local-achievement-history-v1", { valueEncoding: "json" }
);
const eligible = (game: Game | undefined | null) => !!game &&
  !game.isDeleted && game.shop === "steam" &&
  !game.hasActiveSteamImport && !game.hasActiveEpicImport &&
  !game.epicInstallation && !game.ubisoftAchievementObjectId &&
  !game.rockstarAchievementTitle && game.source !== "steam" && game.source !== "epic";

function scope(shop: GameShop, objectId: string, current: () => boolean) {
  const auth = HydraApi.getAuthContext();
  return {
    key: JSON.stringify([auth?.environment ?? null, auth?.userId ?? null, shop, objectId]),
    valid: () => current() && (auth ? HydraApi.isAuthContextCurrent(auth) : HydraApi.getAuthContext() === null)
  };
}

export async function readLocalAchievementHistory(shop: GameShop, objectId: string, current: () => boolean) {
  if (shop !== "steam") return [];
  const { key, valid } = scope(shop, objectId, current);
  if (!eligible(await gamesSublevel.get(levelKeys.game(shop, objectId))) || !valid()) return [];
  const rows = await records.get(key);
  return valid() ? rows ?? [] : [];
}

// Called inside the existing per-game serialized merge, including recovery
// scans. Missing/empty files never replace earlier confirmed observations.
export async function rememberLocalAchievementHistory(game: Game, rows: readonly UnlockedAchievement[], current: () => boolean) {
  if (!eligible(game) || !rows.length) return;
  const { key, valid } = scope(game.shop, game.objectId, current);
  const previous = await records.get(key);
  if (!valid()) return;
  const observed = rows.filter(row => typeof row.name === "string" &&
    row.name.trim().length > 0 && row.name.length <= 512 &&
    Number.isSafeInteger(row.unlockTime) && row.unlockTime > 0 &&
    row.unlockTime <= Date.now() + 300_000);
  const merged = mergeRestoredUnlocks(previous ?? [], observed);
  if (!valid() || JSON.stringify(previous ?? []) === JSON.stringify(merged)) return;
  await records.put(key, merged);
}

// Explicit reset clears the current account's history; changing versions does not.
export async function clearLocalAchievementHistory(shop: GameShop, objectId: string, current: () => boolean) {
  const { key, valid } = scope(shop, objectId, current);
  if (valid()) await records.del(key);
}
