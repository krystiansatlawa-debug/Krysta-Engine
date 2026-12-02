import { gamesSublevel, gamesShopAssetsSublevel, levelKeys } from "@main/level";
import { ipcMain, shell } from "electron";
import { updateGameRecord } from "@main/services/game-record-updater";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readdirSync } from "node:fs";
import { stat, readdir } from "node:fs/promises";
import { win32 } from "node:path";

const exec = promisify(execFile);
let activeScan: ReturnType<typeof scanUbisoftInternal> | null = null;
export function scanUbisoft() {
  if (activeScan) return activeScan;
  const task = scanUbisoftInternal();
  activeScan = task;
  const clear = () => { if (activeScan === task) activeScan = null; };
  void task.then(clear, clear);
  return task;
}
async function scanUbisoftInternal() {
  if (process.platform !== "win32")
    return { supported: false, installed: false, games: [] };
  const query = async (key: string, args: string[] = []) => {
    try {
      return (
        await exec("reg.exe", ["query", key, ...args], {
          windowsHide: true,
          timeout: 10000,
          maxBuffer: 4 * 1024 * 1024,
        })
      ).stdout;
    } catch {
      return "";
    }
  };
  // Read each registry subtree once, including per-user and native installs.
  const roots = [
    "HKLM\\SOFTWARE\\WOW6432Node\\Ubisoft\\Launcher",
    "HKLM\\SOFTWARE\\Ubisoft\\Launcher",
    "HKCU\\SOFTWARE\\Ubisoft\\Launcher",
    "HKCU\\SOFTWARE\\WOW6432Node\\Ubisoft\\Launcher",
  ];
  const [results, protocol] = await Promise.all([
    Promise.all(roots.map(root => query(root + "\\Installs", ["/s"]))),
    query("HKCR\\uplay\\shell\\open\\command"),
  ]);
  const candidates = new Map<string, { id: string; path: string; title?: string }>();
  for (const raw of results) {
    let entry: { id: string; path: string; title?: string } | undefined;
    const commit = () => {
      if (!entry || !entry.path || !win32.isAbsolute(entry.path)) return;
      const key = entry.id + ":" + entry.path.toLowerCase();
      if (!candidates.has(key)) candidates.set(key, entry);
    };
    for (const line of raw.split(/\r?\n/)) {
      const key = line.trim();
      if (/^HKEY_/i.test(key)) {
        commit();
        const id = /\\Installs\\(\d+)\s*$/i.exec(key)?.[1];
        entry = id ? { id, path: "" } : undefined;
        continue;
      }
      if (!entry) continue;
      const path = /^\s*(?:InstallDir|InstallLocation)\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)\s*$/i.exec(line)?.[1]?.trim();
      if (path) entry.path = path.replace(/%([^%]+)%/g, (original, name: string) => process.env[name] ?? original);
      const title = /^\s*(?:DisplayName|GameName|Name)\s+REG_SZ\s+(.+)$/i.exec(line)?.[1]?.trim();
      if (title) entry.title = title;
    }
    commit();
  }
  const games = new Map<string, { id: string; title: string; path: string }>();
  const uninstallRoots = [
    "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  ];
  // Limit concurrent registry processes; no whole-drive filesystem crawl.
  const entries = [...candidates.values()];
  for (let offset = 0; offset < entries.length; offset += 3) {
    await Promise.all(entries.slice(offset, offset + 3).map(async item => {
      const info = await stat(item.path).catch(() => null);
      if (!info?.isDirectory()) return;
      let title = item.title;
      if (!title) {
        for (const root of uninstallRoots) {
          const name = await query(root + "\\Uplay Install " + item.id, ["/v", "DisplayName"]);
          title = name.match(/DisplayName\s+REG_\w+\s+(.+)/i)?.[1]?.trim();
          if (title) break;
        }
      }
      if (!games.has(item.id)) games.set(item.id, { id: item.id, path: item.path, title: title || win32.basename(item.path) });
    }));
  }
  const installed = Boolean(protocol.trim()) || games.size > 0;
  return {
    supported: true,
    installed,
    games: [...games.values()].sort((a, b) => a.title.localeCompare(b.title)),
  };
}
ipcMain.handle("krysta:ubisoft-scan", scanUbisoft);
export async function launchUbisoft(id: unknown) {
  if (
    process.platform !== "win32" ||
    typeof id !== "string" ||
    !/^\d{1,12}$/.test(id)
  )
    throw new Error("Invalid Ubisoft game");
  const result = await scanUbisoft();
  if (!result.installed || !result.games.some((game) => game.id === id))
    throw new Error("Ubisoft game not installed");
  await shell.openExternal("uplay://launch/" + id + "/0");
}
ipcMain.handle("krysta:ubisoft-launch", (_event, id: unknown) =>
  launchUbisoft(id)
);

ipcMain.handle("krysta:ubisoft-import", async () => {
  const result = await scanUbisoft();
  let imported = 0;
  for (const item of result.games) {
    const objectId = "ubisoft-" + item.id;
    const shop = "custom" as const;
    const key = levelKeys.game(shop, objectId);
    const existing = await gamesSublevel.get(key);
    if (existing && !existing.isDeleted) {
      await updateGameRecord(key, { ubisoftInstallPath: item.path, ubisoftLauncherId: item.id });
      continue;
    }
    await gamesShopAssetsSublevel.put(key, {
      updatedAt: Date.now(),
      objectId,
      shop,
      title: item.title,
      iconUrl: null,
      libraryHeroImageUrl: "",
      libraryImageUrl: "",
      logoImageUrl: "",
      logoPosition: null,
      coverImageUrl: "",
      downloadSources: [],
    });
    await gamesSublevel.put(key, {
      title: item.title,
      iconUrl: null,
      logoImageUrl: null,
      libraryHeroImageUrl: null,
      objectId,
      shop,
      remoteId: null,
      isDeleted: false,
      playTimeInMilliseconds: 0,
      lastTimePlayed: null,
      addedToLibraryAt: new Date(),
      ubisoftInstallPath: item.path,
      ubisoftLauncherId: item.id,
      executablePath: await findUbisoftExecutableAsync(item.path, item.title),
      executablePathUpdatedAt: new Date(),
      launchOptions: null,
      favorite: false,
      automaticCloudSync: false,
      hasManuallyUpdatedPlaytime: false,
    });
    imported++;
  }
  return imported;
});

export function findUbisoftExecutable(
  folder: string,
  title: string
): string | null {
  try {
    const normal = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
    const files = [
      folder,
      ...["bin", "bin64", "Binaries\\Win64"].map((s) => win32.join(folder, s)),
    ].flatMap((dir) => {
      try {
        return readdirSync(dir, { withFileTypes: true })
          .filter(
            (e) =>
              e.isFile() &&
              /\.exe$/i.test(e.name) &&
              !/unins|setup|install|crash|report|redist|benchmark|launcher|updater|anticheat/i.test(
                e.name
              )
          )
          .map((e) => win32.join(dir, e.name));
      } catch {
        return [];
      }
    });
    const exact = files.filter(
      (f) => normal(win32.basename(f, ".exe")) === normal(title)
    );
    return exact.length === 1 ? exact[0] : files.length === 1 ? files[0] : null;
  } catch {
    return null;
  }
}
export async function findUbisoftExecutableAsync(folder: string, title: string): Promise<string | null> {
  const dirs = [folder, ...["bin", "bin64", "Binaries\\Win64", "Win64", "game"].map(dir => win32.join(folder, dir))];
  const lists = await Promise.all(dirs.map(async dir => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    return entries.filter(e => e.isFile() && /\.exe$/i.test(e.name) &&
      !/unins|setup|install|crash|report|redist|benchmark|launcher|updater|anticheat/i.test(e.name))
      .map(e => win32.join(dir, e.name));
  }));
  const files = lists.flat();
  const exact = files.filter(f => normalizeUbisoftTitle(win32.parse(f).name) === normalizeUbisoftTitle(title));
  return exact.length === 1 ? exact[0] : files.length === 1 ? files[0] : null;
}

export function normalizeUbisoftTitle(title: string) {
  return title.replace(/[™®©]/g, "").normalize("NFKD").replace(/\p{M}/gu, "")
    .toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function matchUbisoftInstallation(
  title: string,
  games: Awaited<ReturnType<typeof scanUbisoft>>["games"]
) {
  const name = normalizeUbisoftTitle(title);
  if (!name) return null;
  const exact = games.filter(g => normalizeUbisoftTitle(g.title) === name);
  if (exact.length) return exact.length === 1 ? exact[0] : null;
  const folder = games.filter(g => normalizeUbisoftTitle(win32.basename(g.path)) === name);
  return folder.length === 1 ? folder[0] : null;
}

export async function ubisoftLocalMatch(title: string) {
  return matchUbisoftInstallation(title, (await scanUbisoft()).games);
}
ipcMain.handle("krysta:ubisoft-install", async (_e, objectId: unknown) => {
  if (
    typeof objectId !== "string" ||
    !/^(?:ubi-owned-[a-f0-9]{32}|ubisoft-\d+)$/.test(objectId)
  )
    throw Error("Invalid Ubisoft game");
  const game = await gamesSublevel.get(levelKeys.game("custom", objectId));
  if (!game || game.isDeleted) throw Error("Game not found");
  const result = await scanUbisoft();
  if (!result.installed) throw Error("Install Ubisoft Connect first");
  // Numeric locally verified ID only; account GraphQL IDs are not necessarily launcher IDs.
  const match = matchUbisoftInstallation(game.title, result.games);
  if (match) {
    await shell.openExternal("uplay://launch/" + match.id + "/0");
    return "launched";
  }
  await shell.openExternal("uplay://");
  return "client";
});
