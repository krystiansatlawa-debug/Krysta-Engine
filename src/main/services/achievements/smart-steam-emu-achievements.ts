import fs from "node:fs";
import path from "node:path";
import type { UnlockedAchievement } from "@types";

const HEADER_BYTES = 4;
const RECORD_BYTES = 24;
const MAX_RECORDS = 100_000;
const MAX_FILE_BYTES = HEADER_BYTES + RECORD_BYTES * MAX_RECORDS;

// CRC-32/ISO-HDLC over the original UTF-8 achievement API name.
export function achievementNameCrc32(name: string): number {
  let crc = 0xffffffff;
  for (const byte of Buffer.from(name, "utf8")) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++)
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Read the documented 24-byte record layout, without treating ordinary stats
 * as achievements. A matching catalogue name and a valid recorded time are
 * required. Ambiguous CRC matches are never guessed. */
export function parseSmartSteamEmuStats(
  bytes: Buffer,
  catalogue: readonly { name: string }[],
  now = Date.now()
): UnlockedAchievement[] {
  if (bytes.length < HEADER_BYTES || bytes.length > MAX_FILE_BYTES) return [];
  const count = bytes.readUInt32LE(0);
  if (count > MAX_RECORDS || bytes.length !== HEADER_BYTES + count * RECORD_BYTES) return [];
  const names = new Map<number, string | null>();
  for (const { name } of catalogue) {
    if (typeof name !== "string" || !name.trim()) continue;
    const crc = achievementNameCrc32(name);
    if (!names.has(crc)) names.set(crc, name);
    else if (names.get(crc) !== name) names.set(crc, null);
  }
  const unlocked = new Map<string, UnlockedAchievement>();
  for (let offset = HEADER_BYTES; offset < bytes.length; offset += RECORD_BYTES) {
    if (bytes.readUInt32LE(offset + 20) !== 1) continue;
    const name = names.get(bytes.readUInt32LE(offset));
    const unlockTime = bytes.readUInt32LE(offset + 8) * 1000;
    if (!name || unlockTime <= 0 || unlockTime > now + 5 * 60_000) continue;
    const old = unlocked.get(name);
    if (!old || unlockTime < old.unlockTime) unlocked.set(name, { name, unlockTime });
  }
  return [...unlocked.values()];
}

export function readSmartSteamEmuStats(filePath: string, catalogue: readonly { name: string }[]): UnlockedAchievement[] {
  if (path.basename(filePath).toLowerCase() !== "stats.bin" || !catalogue.length) return [];
  const before = fs.lstatSync(filePath);
  if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_FILE_BYTES || before.size < HEADER_BYTES) return [];
  const bytes = fs.readFileSync(filePath);
  const after = fs.lstatSync(filePath);
  if (!after.isFile() || after.isSymbolicLink() || before.ino !== after.ino ||
      before.size !== after.size || before.mtimeMs !== after.mtimeMs) return [];
  return parseSmartSteamEmuStats(bytes, catalogue);
}

/** Discover only numeric game-ID directories beneath the known local root.
 * Bound traversal and reject symlinks. No executable, config or stat writes. */
export function findSmartSteamEmuStats(root: string, objectIds: readonly string[]): string[] {
  const files = new Set<string>();
  const rootInfo = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) return [];
  const actualRoot = fs.realpathSync(root);
  for (const id of new Set(objectIds)) {
    if (!/^\d+$/.test(id)) continue;
    const gameRoot = path.join(actualRoot, id);
    let visited = 0;
    const walk = (dir: string, depth: number) => {
      if (depth > 4 || visited >= 512) return;
      try {
        const info = fs.lstatSync(dir);
        if (!info.isDirectory() || info.isSymbolicLink() || fs.realpathSync(dir) !== dir) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (++visited > 512) break;
          if (entry.isSymbolicLink()) continue;
          const file = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(file, depth + 1);
          else if (entry.isFile() && entry.name.toLowerCase() === "stats.bin") files.add(file);
        }
      } catch { /* Missing or busy game directories will be checked again. */ }
    };
    walk(gameRoot, 0);
  }
  return [...files];
}
