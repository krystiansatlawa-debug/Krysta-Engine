import { open } from "node:fs/promises";
import { join } from "node:path";

// Read-only bounded decoder of Ubisoft Connect's protobuf achievement queue.
// Format reference: Achievement Watcher Next, test/parsers/ubisoftOfficial.test.js.
// Never modify the launcher, game, or platform achievement state.
const maxBytes = 1024 * 1024;
type Field = { tag: number; value: number | Buffer };
function fields(bytes: Buffer): Field[] {
  let pos = 0;
  const readNumber = () => {
    let n = 0;
    for (let shift = 0; shift <= 49; shift += 7) {
      if (pos >= bytes.length) throw Error("Truncated spool");
      const b = bytes[pos++];
      n += (b & 127) * 2 ** shift;
      if (!(b & 128)) {
        if (!Number.isSafeInteger(n)) throw Error("Invalid spool number");
        return n;
      }
    }
    throw Error("Spool number too large");
  };
  const out: Field[] = [];
  while (pos < bytes.length) {
    if (out.length >= 10000) throw Error("Too many spool fields");
    const tag = readNumber();
    if (tag < 8) throw Error("Invalid tag");
    if (tag % 8 === 0) out.push({ tag, value: readNumber() });
    else if (tag % 8 === 2) {
      const length = readNumber();
      if (length > bytes.length - pos) throw Error("Truncated spool field");
      out.push({ tag, value: bytes.subarray(pos, pos + length) });
      pos += length;
    } else throw Error("Unsupported spool format");
  }
  return out;
}

export function parseUbisoftSpool(bytes: Buffer, now = Date.now()): Map<string, number> {
  if (bytes.length > maxBytes) throw Error("Spool too large");
  const result = new Map<string, number>();
  for (const outer of fields(bytes)) {
    if (outer.tag !== 10 || !Buffer.isBuffer(outer.value)) throw Error("Unknown spool envelope");
    const payload = fields(outer.value);
    const objective = payload.filter(f => f.tag === 10);
    const times = payload.filter(f => f.tag === 16);
    if (objective.length !== 1 || times.length !== 1 ||
        !Buffer.isBuffer(objective[0].value) || typeof times[0].value !== "number") throw Error("Invalid spool record");
    const ids = fields(objective[0].value).filter(f => f.tag === 8);
    if (ids.length !== 1 || typeof ids[0].value !== "number" || ids[0].value <= 0) throw Error("Invalid objective");
    const stamp = times[0].value < 10_000_000_000 ? times[0].value * 1000 : times[0].value;
    if (stamp < 946684800000 || stamp > now + 5000) continue;
    const id = String(ids[0].value);
    result.set(id, Math.min(result.get(id) ?? stamp, stamp));
  }
  return result;
}

export async function readUbisoftSpool(accountId: string, productId: string) {
  if (process.platform !== "win32" || !process.env.LOCALAPPDATA ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(accountId) ||
      !/^\d{1,8}$/.test(productId)) return new Map<string, number>();
  const path = join(process.env.LOCALAPPDATA, "Ubisoft Game Launcher", "spool", accountId, productId + ".spool");
  try {
    const handle = await open(path, "r");
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > maxBytes) return new Map<string, number>();
      const bytes = Buffer.alloc(info.size);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== info.size) return new Map<string, number>();
      const after = await handle.stat();
      if (after.size !== info.size || after.mtimeMs !== info.mtimeMs) return new Map<string, number>();
      return parseUbisoftSpool(bytes);
    } finally { await handle.close(); }
  } catch { return new Map<string, number>(); }
}

export type SpoolAchievement = { objectiveId?: string; unlocked: boolean; completionDate: string | null };
export function applyVerifiedSpool<T extends SpoolAchievement>(items: readonly T[], records: ReadonlyMap<string, number>): T[] {
  const count = new Map<string, number>();
  for (const item of items) if (item.objectiveId) count.set(item.objectiveId, (count.get(item.objectiveId) ?? 0) + 1);
  return items.map(item => {
    const time = item.objectiveId && count.get(item.objectiveId) === 1 ? records.get(item.objectiveId) : undefined;
    if (item.unlocked || time === undefined) return item;
    return { ...item, unlocked: true, completionDate: new Date(time).toISOString() };
  });
}
