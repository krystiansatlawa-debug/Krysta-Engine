import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

type Row = { id: string; unlocked: boolean; completionDate: string | null };
type Earned = { id: string; completionDate: string | null };
const limit = 1024 * 1024;
const normalizedTime = (value: unknown) => {
  if (typeof value !== "string" || value.length > 64) return null;
  const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?$/.test(value) ? value + "Z" : value;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > 946684800000 && ms <= Date.now() + 5000 ? new Date(ms).toISOString() : null;
};
function decode(text: string, scope: string): Map<string, Earned> {
  const data = JSON.parse(text);
  if (data.version !== 1 || data.scope !== scope || !Array.isArray(data.unlocked) || data.unlocked.length > 2000)
    throw Error("Invalid achievement journal");
  const map = new Map<string, Earned>();
  for (const row of data.unlocked) {
    if (!row || typeof row.id !== "string" || !row.id || row.id.length > 256 || map.has(row.id)) throw Error("Invalid journal entry");
    map.set(row.id, { id: row.id, completionDate: normalizedTime(row.completionDate) });
  }
  return map;
}

// Called inside the Ubisoft account's serialized queue. The journal only contains
// previously observed genuine unlock IDs. Its scope is the game and connected account;
// never use another profile's records or write back into any platform.
export async function saveObservedAchievements<T extends Row>(
  root: string, identity: string, rows: readonly T[], current: () => boolean
): Promise<T[]> {
  const scope = createHash("sha256").update(identity).digest("hex");
  const directory = join(root, "achievement-profiles", "black-flag-resynced", scope);
  const path = join(directory, "achievements.json");
  let previous: Map<string, Earned>;
  let existing = false;
  try {
    const file = await open(path, "r");
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > limit) throw Error("Invalid journal size");
      const data = Buffer.alloc(info.size);
      const { bytesRead } = await file.read(data, 0, info.size, 0);
      if (bytesRead !== info.size) throw Error("Incomplete journal");
      previous = decode(data.toString("utf8"), scope);
      existing = true;
    } finally { await file.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    previous = new Map();
  }
  if (!current()) throw Error("Achievement context changed");
  const known = new Map<string, Earned>();
  for (const row of rows) {
    if (!row.id || row.id.length > 256) continue;
    const old = previous.get(row.id);
    if (!old && !row.unlocked) continue;
    const stamp = row.unlocked ? normalizedTime(row.completionDate) : null;
    const completionDate = old?.completionDate && stamp
      ? (old.completionDate < stamp ? old.completionDate : stamp) : (old?.completionDate ?? stamp);
    known.set(row.id, { id: row.id, completionDate });
  }
  const changed = !existing || known.size !== previous.size ||
    [...known].some(([id, entry]) => previous.get(id)?.completionDate !== entry.completionDate);
  if (changed) {
    const body = JSON.stringify({ version: 1, scope, unlocked: [...known.values()] }, null, 2);
    if (Buffer.byteLength(body) > limit) throw Error("Achievement journal too large");
    await mkdir(directory, { recursive: true });
    const temp = path + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temp, body, { flag: "wx" });
      if (!current()) throw Error("Achievement context changed");
      await rename(temp, path);
    } finally { await rm(temp, { force: true }).catch(() => {}); }
  }
  if (!current()) throw Error("Achievement context changed");
  return rows.map(row => {
    const entry = known.get(row.id);
    return entry ? { ...row, unlocked: true, completionDate: entry.completionDate } : row;
  });
}
