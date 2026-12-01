import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

// Only read the cached public display name, never credentials or login names.
export function parseLocalSteamPersona(source: string): string | null {
  const tokens = source.match(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|[{}]|[^\s{}"]+/g)
    ?.filter((token) => !token.startsWith("//")) ?? [];
  const unquote = (token: string) =>
    token.startsWith('"')
      ? token.slice(1, -1).replace(/\\(["\\])/g, "$1")
      : token;
  let index = 0;
  type Entry = [string, string | Entry[]];
  const parse = (nested: boolean, depth = 0): Entry[] => {
    if (depth > 8) throw new Error("invalid VDF depth");
    const result: Entry[] = [];
    while (index < tokens.length) {
      const key = tokens[index++];
      if (key === "}") {
        if (!nested) throw new Error("unexpected VDF close");
        return result;
      }
      const value = tokens[index++];
      if (!value || key === "{" || value === "}") throw new Error("invalid VDF");
      result.push([unquote(key).toLowerCase(), value === "{" ? parse(true, depth + 1) : unquote(value)]);
    }
    if (nested) throw new Error("unclosed VDF");
    return result;
  };
  try {
    const root = parse(false);
    const users = root.filter(([key]) => key === "users");
    if (users.length !== 1 || !Array.isArray(users[0][1])) return null;
    const accounts = users[0][1].filter(([key, value]) => /^\d{17}$/.test(key) && Array.isArray(value));
    const field = (account: Entry, key: string) => {
      if (!Array.isArray(account[1])) return null;
      const fields = account[1].filter(([name]) => name === key);
      return fields.length === 1 && typeof fields[0][1] === "string" ? fields[0][1] : null;
    };
    const recent = accounts.filter((account) => field(account, "mostrecent") === "1");
    const selected = recent.length === 1 ? recent[0] : recent.length === 0 && accounts.length === 1 ? accounts[0] : null;
    const name = selected && field(selected, "personaname");
    return name && isSafePersona(name) ? name : null;
  } catch {
    return null;
  }
}

// Reject INI delimiters, newlines, special emulator values and ambiguous names.
function isSafePersona(name: string): boolean {
  return name === name.trim() && name.length <= 64 &&
    /^[\p{L}\p{N}\p{M}_. -]+$/u.test(name) &&
    /[\p{L}\p{N}]/u.test(name) &&
    !/^(?:AccountName|ComputerName)$/i.test(name);
}

export type PersonaConfig = "smartsteamemu" | "steam-emu";

export function replacePersonaOnly(
  source: string,
  name: string,
  kind: PersonaConfig
): string | null {
  if (!isSafePersona(name)) return null;
  const lines = source.split(/(\r\n|\n|\r)/);
  const targetSection = kind === "smartsteamemu" ? "smartsteamemu" : "settings";
  const nameKey = kind === "smartsteamemu" ? "personaname" : "username";
  const fields = new Map<string, { line: number; prefix: string; value: string }>();
  let section = "";
  let sectionCount = 0;
  for (let i = 0; i < lines.length; i += 2) {
    const line = i === 0 ? lines[i].replace(/^\uFEFF/, "") : lines[i];
    const heading = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (heading) {
      section = heading[1].trim().toLowerCase();
      if (section === targetSection) sectionCount++;
      continue;
    }
    if (section !== targetSection || /^\s*[;#]/.test(line) || !line.trim()) continue;
    const match = /^(\s*([a-zA-Z0-9_]+)\s*=\s*)(.*)$/.exec(line);
    if (!match) return null;
    const key = match[2].toLowerCase();
    if (fields.has(key)) return null;
    fields.set(key, { line: i, prefix: match[1], value: match[3].trim() });
  }
  if (sectionCount !== 1) return null;
  const value = (key: string) => fields.get(key)?.value ?? "";
  if (kind === "smartsteamemu") {
    // Persona-dependent IDs or storage would make existing saves inaccessible.
    if (value("separatestoragebyname") !== "0" || fields.has("remotestoragepath")) return null;
    const mode = value("steamidgeneration").toLowerCase();
    // Require a known, name-independent identity; unknown modes are left alone.
    if (mode === "manual") {
      if (!/^[1-9]\d{16}$/.test(value("manualsteamid"))) return null;
    } else if (mode !== "static" && mode !== "generaterandom") {
      return null;
    }
  } else {
    // A missing/zero AccountId may be generated; do not touch ambiguous setups.
    if (!/^[1-9]\d{0,9}$/.test(value("accountid")) ||
        Number(value("accountid")) > 4294967295) return null;
  }
  const field = fields.get(nameKey);
  if (!field || field.value === name || /[;#]/.test(field.value)) return null;
  // Do not touch the ID, save path, other sections or line endings.
  const suffix = lines[field.line].match(/[ \t]*$/)?.[0] ?? "";
  lines[field.line] = field.prefix + name + suffix;
  return lines.join("");
}

const MAX_CONFIG_BYTES = 256 * 1024;
async function readSmallUtf8(file: string): Promise<{ source: string; mode: number } | null> {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_CONFIG_BYTES) return null;
  const buffer = await fs.readFile(file);
  if (buffer.length > MAX_CONFIG_BYTES) return null;
  const source = buffer.toString("utf8");
  if (source.includes("\u0000") || !Buffer.from(source, "utf8").equals(buffer)) return null;
  return { source, mode: stat.mode & 0o777 };
}

async function updateExistingConfig(file: string, name: string, kind: PersonaConfig): Promise<void> {
  const original = await readSmallUtf8(file);
  if (!original) return;
  const updated = replacePersonaOnly(original.source, name, kind);
  if (updated === null) return;
  // Keep the original file once. Never modify a save or create a missing config.
  const backup = file + ".krysta-persona.bak";
  try {
    await fs.writeFile(backup, original.source, { flag: "wx", mode: original.mode });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!(await fs.lstat(backup)).isFile()) return;
  }
  const temporary = file + ".krysta-" + randomUUID() + ".tmp";
  try {
    await fs.writeFile(temporary, updated, { flag: "wx", mode: original.mode });
    const current = await readSmallUtf8(file);
    if (!current || current.source !== original.source) return;
    await fs.rename(temporary, file);
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

// A bounded, local pre-launch check; no network, polling or account-ID writes.
export async function syncSteamPersonaBeforeLaunch(executablePath: string): Promise<void> {
  if (process.platform !== "win32" || path.extname(executablePath).toLowerCase() !== ".exe") return;
  const directory = path.dirname(executablePath);
  const candidates: [string, PersonaConfig][] = [
    ["SmartSteamEmu.ini", "smartsteamemu"],
    ["steam_emu.ini", "steam-emu"],
  ];
  const existing: [string, PersonaConfig][] = [];
  for (const [filename, kind] of candidates) {
    const file = path.join(directory, filename);
    const stat = await fs.lstat(file).catch(() => null);
    if (stat?.isFile() && stat.nlink === 1) existing.push([file, kind]);
  }
  // Multiple overlapping emulator configs are ambiguous.
  if (existing.length !== 1) return;
  const { getSteamLocation } = await import("./steam");
  const steam = await getSteamLocation().catch(() => null);
  if (!steam) return;
  const profile = await readSmallUtf8(path.join(steam, "config", "loginusers.vdf")).catch(() => null);
  const name = profile && parseLocalSteamPersona(profile.source);
  if (!name) return;
  await updateExistingConfig(existing[0][0], name, existing[0][1]);
}
