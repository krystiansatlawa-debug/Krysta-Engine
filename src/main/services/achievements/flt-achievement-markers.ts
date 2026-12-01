import fs from "node:fs";
import path from "node:path";

type LocalUnlock = { name: string; unlockTime: number };

// Only read existing regular marker files. Never alter game data.
// A filesystem timestamp is an approximation, not an official unlock date.
export function readFltAchievementMarkers(folder: string): LocalUnlock[] {
  const result: LocalUnlock[] = [];
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    const name = entry.name;
    if (!entry.isFile() || !name.trim() || name.startsWith(".") ||
        /^(?:desktop\.ini|thumbs\.db)$/i.test(name) ||
        /(?:\.tmp|\.part|\.bak)$/i.test(name)) continue;
    const stat = fs.lstatSync(path.join(folder, name));
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    const timestamp = stat.mtimeMs;
    result.push({
      name,
      unlockTime: Number.isFinite(timestamp) && timestamp > 0 ? Math.floor(timestamp) : 0,
    });
  }
  return result;
}

export function fltObservationKey(gameKey: string, folder: string): string {
  return JSON.stringify([gameKey, folder]);
}

export function hasNewFltMarkers(previous: ReadonlySet<string> | undefined, current: ReadonlySet<string>): boolean {
  for (const name of current) {
    if (!previous?.has(name)) return true;
  }
  return false;
}
