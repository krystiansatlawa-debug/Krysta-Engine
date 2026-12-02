import type { UnlockedAchievement } from "@types";

// Existing version-one backups contain exact game keys and original unlock times.
export const MAX_CLOUD_ACHIEVEMENT_ROWS = 10000;
export function mergeRestoredUnlocks(...lists: readonly (readonly UnlockedAchievement[])[]): UnlockedAchievement[] {
  const merged = new Map<string, UnlockedAchievement>();
  for (const list of lists) for (const row of list) {
    const name = row.name.trim();
    const key = name.toUpperCase();
    if (!key || !Number.isFinite(row.unlockTime) || row.unlockTime <= 0) continue;
    const previous = merged.get(key);
    const hardcore = [previous?.hardcoreUnlockTime, row.hardcoreUnlockTime]
      .filter((time): time is number => typeof time === "number" && Number.isFinite(time) && time > 0);
    merged.set(key, {
      name: previous?.name ?? name,
      unlockTime: Math.min(previous?.unlockTime ?? row.unlockTime, row.unlockTime),
      ...(hardcore.length ? {hardcoreUnlockTime: Math.min(...hardcore)} : {}),
    });
  }
  if (merged.size > MAX_CLOUD_ACHIEVEMENT_ROWS) throw Error("Too many restored achievements");
  return [...merged.values()].sort((a,b) => a.name.localeCompare(b.name));
}
export function parseCloudAchievementBackup(input: unknown, gameKey: string): UnlockedAchievement[] {
  if (!input || typeof input !== "object") throw Error("Invalid achievement backup");
  const doc = input as {version?:unknown; games?:unknown};
  if (doc.version !== 1 || !Array.isArray(doc.games) || doc.games.length !== 1)
    throw Error("Invalid achievement backup format");
  const game = doc.games[0];
  if (!game || game.key !== gameKey || !Array.isArray(game.unlocked) || game.unlocked.length > MAX_CLOUD_ACHIEVEMENT_ROWS)
    throw Error("Achievement backup identity mismatch");
  const rows: UnlockedAchievement[] = [];
  for (const row of game.unlocked) {
    if (!row || typeof row.name !== "string" || !row.name.trim() || row.name.length > 512 ||
        /[\u0000-\u001f]/.test(row.name) || typeof row.unlockTime !== "number" ||
        !Number.isSafeInteger(row.unlockTime) || row.unlockTime <= 0 ||
        row.unlockTime > Date.now() + 300_000 ||
        (row.hardcoreUnlockTime != null && (!Number.isSafeInteger(row.hardcoreUnlockTime) ||
          row.hardcoreUnlockTime <= 0 || row.hardcoreUnlockTime > Date.now() + 300_000)))
      throw Error("Invalid achievement backup row");
    rows.push({name: row.name, unlockTime: row.unlockTime,
      ...(row.hardcoreUnlockTime != null ? {hardcoreUnlockTime: row.hardcoreUnlockTime} : {})});
  }
  return mergeRestoredUnlocks(rows);
}
