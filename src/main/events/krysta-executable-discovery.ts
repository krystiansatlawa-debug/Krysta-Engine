import { ipcMain } from "electron";
import type { Download } from "@types";
import fs from "node:fs/promises";
import path from "node:path";
import { downloadsSublevel, gamesSublevel, levelKeys } from "@main/level";
import { getDownloadFolderPath } from "@main/helpers/find-game-installer";
import { isRedistributableDirectory } from "@main/helpers/game-executable-ranking";
import {
  rankKrystaExecutableSuggestions,
  chooseKrystaAutomaticExecutable,
} from "@main/helpers/krysta-executable-ranking";
import { GameExecutables } from "@main/services/game-executables";
import { libraryWriteQueue } from "@main/services/library-sync/library-write-queue";
import { updateGameExecutablePath } from "@main/helpers/update-executable-path";
import { canAutoLinkKrystaExecutable } from "@main/helpers/krysta-executable-autolink";
import { getSteamLibraryFolders } from "@main/services/steam";
import { findInstalledSteamApp } from "@main/services/steam-integration/steam-installation-core";
import { scanUbisoft } from "./krysta-ubisoft";
import { getDownloadsPath } from "./helpers/get-downloads-path";
import { hasTrackedGamesRunning } from "@main/services/game-running-state";

const MAX_FILES = 2800,
  MAX_DEPTH = 7,
  MAX_MS = 12000;
const normalize = (v: string) =>
  v
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");
async function listExe(root: string, budgetMs = MAX_MS): Promise<string[]> {
  const files: string[] = [],
    pending: [string, number][] = [[root, 0]];
  const started = Date.now();
  let visited = 0;
  while (
    pending.length > 0 &&
    !hasTrackedGamesRunning() &&
    visited < MAX_FILES &&
    Date.now() - started < budgetMs
  ) {
    const [dir, depth] = pending.shift()!;
    const entries = await fs
      .readdir(dir, { withFileTypes: true })
      .catch(() => []);
    for (const entry of entries) {
      if (hasTrackedGamesRunning() || ++visited >= MAX_FILES || Date.now() - started >= budgetMs) break;
      if (entry.isSymbolicLink()) continue;
      const relative = path.relative(root, path.join(dir, entry.name));
      if (
        entry.isDirectory() &&
        depth < MAX_DEPTH &&
        !isRedistributableDirectory(entry.name) &&
        !/^\.|^\$|^windowsapps$|^node_modules$/i.test(entry.name)
      ) {
        pending.push([path.join(dir, entry.name), depth + 1]);
      } else if (entry.isFile() && /\.exe$/i.test(entry.name))
        files.push(relative);
    }
  }
  return files;
}
// Compare folder names independently of punctuation, edition suffixes and spacing.
// Only inspect plausible install containers, not the contents of unrelated games.
function gameFolderScore(folder: string, title: string): number {
  const name = normalize(folder), target = normalize(title);
  if (target.length < 4) return name === target ? 100 : 0;
  if (name === target) return 100;
  const strip = (value: string) => value.replace(/(?:gameoftheyearedition|definitiveedition|completeedition|deluxeedition|ultimateedition|standardedition|goty|repack|portable|build\d+|v\d+)$/i, "");
  if (strip(name) === strip(target)) return 96;
  if (target.length >= 5 && name.startsWith(target) &&
      /^(?:gameoftheyear|definitive|complete|deluxe|ultimate|standard|edition|repack|portable|build|v\d)/.test(name.slice(target.length))) return 90;
  const acronym = title.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map(word => word[0]).join("");
  if (acronym.length >= 4 && name === acronym) return 85;
  return 0;
}
const isInstallContainer = (name: string) =>
  /^(?:games?|gry|gaming|installed|installations?|steam(?:library|apps)?|common|gog(?: games)?|epic(?: games)?|ubisoft(?: games| connect)?|rockstar(?: games)?|program files(?: \(x86\))?|downloads?|pobrane|library|biblioteka|pc games|video games)$/i.test(name.trim());

async function findNamedInstallFolders(title: string, initialParents: string[], deadline: number): Promise<string[]> {
  const seen = new Set<string>();
  const pending = initialParents.map((root) => ({ root, depth: 0 }));
  const matches: { root: string; score: number }[] = [];
  let visited = 0;
  while (pending.length && visited < 180 && Date.now() < deadline && !hasTrackedGamesRunning()) {
    const {root, depth} = pending.shift()!;
    const key = root.toLowerCase();
    if (seen.has(key) || !path.isAbsolute(root)) continue;
    seen.add(key);
    const st = await fs.lstat(root).catch(() => null);
    if (!st?.isDirectory() || st.isSymbolicLink()) continue;
    visited++;
    const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.slice(0, 2500)) {
      if (Date.now() >= deadline || hasTrackedGamesRunning()) break;
      if (!entry.isDirectory() || entry.isSymbolicLink() ||
          /^\.|^\$|^(?:windows|windowsapps|system volume information|appdata|programdata|users|node_modules)$/i.test(entry.name) ||
          isRedistributableDirectory(entry.name)) continue;
      const child = path.join(root, entry.name);
      const score = gameFolderScore(entry.name, title);
      if (score) matches.push({root: child, score});
      else if (depth < 3 && isInstallContainer(entry.name)) pending.unshift({root: child, depth: depth + 1});
      else if (depth === 0 && path.parse(root).root === root && !/^program files|^recovery$|^documents and settings$/i.test(entry.name)) pending.push({root: child, depth: depth + 1});
    }
  }
  return matches.sort((a,b) => b.score - a.score).slice(0, 24).map(item => item.root);
}

async function detectedRoots(
  game: {
    shop: string;
    objectId: string;
    title: string;
    executablePath?: string | null;
    catalogueGame?: { shop?: string; objectId?: string } | null;
  },
  download: Download | null
) {
  const out: string[] = [];
  const add = (root: unknown) => {
    if (
      typeof root === "string" &&
      path.isAbsolute(root) &&
      !out.some((v) => v.toLowerCase() === root.toLowerCase())
    )
      out.push(root);
  };
  if (game.executablePath) add(path.dirname(game.executablePath));
  if (download) add(await getDownloadFolderPath(download));
  const steamId =
    game.shop === "steam"
      ? game.objectId
      : game.catalogueGame?.shop === "steam"
        ? game.catalogueGame.objectId
        : null;
  if (steamId && /^\d{1,10}$/.test(steamId)) {
    const installation = await getSteamLibraryFolders()
      .then((folders) => findInstalledSteamApp(steamId, folders))
      .catch(() => null);
    if (installation) add(installation.installDirectory);
  }
  if (process.platform === "win32") {
    const ubi =
      game.shop === "custom" && /^(?:ubisoft-|ubi-owned-)/.test(game.objectId)
        ? await scanUbisoft().catch(() => null)
        : null;
    const matches =
      ubi?.games.filter((g) => normalize(g.title) === normalize(game.title)) ??
      [];
    if (matches.length === 1) add(matches[0].path);
    // Only manifests matching this exact game name; never traverse all Epic installs.
    const manifestDir = process.env.ProgramData
      ? path.join(
          process.env.ProgramData,
          "Epic",
          "EpicGamesLauncher",
          "Data",
          "Manifests"
        )
      : null;
    if (manifestDir) {
      const entries = (await fs.readdir(manifestDir).catch(() => []))
        .filter((n) => n.endsWith(".item"))
        .slice(0, 500);
      for (const name of entries) {
        try {
          const file = path.join(manifestDir, name),
            st = await fs.stat(file);
          if (!st.isFile() || st.size > 1048576) continue;
          const data = JSON.parse(await fs.readFile(file, "utf8"));
          if (
            data.bIsIncompleteInstall === true ||
            normalize(data.DisplayName ?? "") !== normalize(game.title)
          )
            continue;
          add(data.InstallLocation);
        } catch {
          // Keep scanning if an Epic manifest is unreadable or malformed.
        }
      }
    }
    const parents = new Set<string>();
    const addParent = (root: unknown) => {
      if (typeof root === "string" && path.isAbsolute(root) && parents.size < 70) parents.add(root);
    };
    addParent(download?.downloadPath);
    addParent(await getDownloadsPath().catch(() => null));
    if (process.env.USERPROFILE) addParent(path.join(process.env.USERPROFILE, "Games"));
    for (const root of out) addParent(path.dirname(root));
    // Include all drive letters before applying the library-parent cap.
    for (let i = 2; i < 26; i++) addParent(String.fromCharCode(65 + i) + ":\\");
    // Reuse locations already known from the local game library.
    for (const [, other] of await gamesSublevel.iterator().all()) {
      if (other.isDeleted || !other.executablePath || !path.isAbsolute(other.executablePath)) continue;
      let parent = path.dirname(other.executablePath);
      for (let depth = 0; depth < 3; depth++) {
        const next = path.dirname(parent);
        if (next === parent) break;
        addParent(next);
        parent = next;
      }
    }
    for (const root of await findNamedInstallFolders(game.title, [...parents], Date.now() + 4500)) add(root);

  }
  return out;
}
type Candidate = { path: string; score: number; highConfidence: boolean };
export async function discoverKrystaGameExecutable(
  shop: unknown,
  id: unknown,
  folder?: unknown
) {
  if (
    !["steam", "epic", "custom"].includes(String(shop)) ||
    typeof id !== "string" ||
    !id ||
    id.length > 200
  )
    throw Error("Invalid game");
  const game = await gamesSublevel.get(
    levelKeys.game(shop as "steam" | "epic" | "custom", id)
  );
  if (!game || game.isDeleted) throw Error("Game not found");
  if (
    folder !== undefined &&
    (typeof folder !== "string" || !path.isAbsolute(folder))
  )
    throw Error("Invalid folder");
  if (hasTrackedGamesRunning()) return { automaticPath: null, candidates: [], searchedFolders: 0 };
  // The official executable catalogue helps identify games whose EXE differs from their display title.
  await GameExecutables.ensureLoaded().catch(() => false);
  const download = await downloadsSublevel
    .get(levelKeys.game(game.shop, game.objectId))
    .catch(() => null);
  const roots = folder ? [folder] : await detectedRoots(game, download ?? null);
  const found: Candidate[] = [],
    seen = new Set<string>();
  const scanStarted = Date.now();
  let validRoots = 0;
  const knownExecutables = GameExecutables.getExecutablesForGame(game.catalogueGame?.shop === "steam" ? game.catalogueGame.objectId ?? game.objectId : game.objectId) ?? [];
  for (const root of roots) {
    if (validRoots >= 24 || hasTrackedGamesRunning()) break;
    const remaining = MAX_MS - (Date.now() - scanStarted);
    if (remaining < 1000) break;
    if (!path.isAbsolute(root) || path.parse(root).root === root) continue;
    const st = await fs.lstat(root).catch(() => null);
    if (!st?.isDirectory() || st.isSymbolicLink()) continue;
    validRoots++;
    const candidates = rankKrystaExecutableSuggestions(
      await listExe(root, remaining),
      game.title,
      knownExecutables
    );
    for (const item of candidates) {
      const file = path.join(root, item.relativePath),
        key = process.platform === "win32" ? file.toLowerCase() : file;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({
        path: file,
        score: item.score,
        highConfidence: item.highConfidence,
      });
    }
  }
  found.sort(
    (a, b) =>
      b.score - a.score ||
      a.path.length - b.path.length ||
      a.path.localeCompare(b.path)
  );
  const safe = hasTrackedGamesRunning() ? null : chooseKrystaAutomaticExecutable(
    found.map((v) => ({ ...v, relativePath: v.path }))
  );
  return {
    automaticPath: safe,
    candidates: found
      .slice(0, 10)
      .map(({ path, highConfidence }) => ({ path, highConfidence })),
    searchedFolders: validRoots,
  };
}

/** Auto-link in the background, never replacing a user-selected EXE or official launcher.
 * Rechecks ownership inside the serialized library write queue to avoid racing manual edits.
 */
const automaticLinks = new Map<string, Promise<string | null>>();
const scanWaiters: Array<() => void> = [];
let activeAutomaticScans = 0;
async function withAutoScanSlot<T>(work: () => Promise<T>): Promise<T> {
  // Prevent automatic background scans from saturating disk I/O when many
  // games are added or imported at once.
  if (activeAutomaticScans >= 2) {
    // The slot is reserved by the completion handler before this waiter resumes.
    await new Promise<void>((resolve) => scanWaiters.push(resolve));
  } else {
    activeAutomaticScans++;
  }
  try {
    return await work();
  } finally {
    const next = scanWaiters.shift();
    if (next) next();
    else activeAutomaticScans--;
  }
}
export function autoLinkKrystaGameExecutable(
  shop: "steam" | "epic" | "custom",
  id: string
): Promise<string | null> {
  if (process.platform !== "win32") return Promise.resolve(null);
  const key = levelKeys.game(shop, id),
    previous = automaticLinks.get(key);
  if (previous) return previous;
  const task = (async () => {
    const first = await gamesSublevel.get(key);
    if (!canAutoLinkKrystaExecutable(first)) return null;
    const discovered = await withAutoScanSlot(() =>
      discoverKrystaGameExecutable(shop, id)
    );
    const proposed = discovered.automaticPath;
    if (!proposed) return null;
    const stat = await fs.lstat(proposed).catch(() => null);
    if (
      !stat?.isFile() ||
      stat.isSymbolicLink() ||
      !proposed.toLowerCase().endsWith(".exe")
    )
      return null;
    return libraryWriteQueue.run(async () => {
      const current = await gamesSublevel.get(key);
      if (!current || !canAutoLinkKrystaExecutable(current)) return null;
      const games = await gamesSublevel.iterator().all();
      if (
        games.some(
          ([otherKey, other]) =>
            otherKey !== key &&
            !other.isDeleted &&
            other.executablePath?.toLowerCase() === proposed.toLowerCase()
        )
      )
        return null;
      await gamesSublevel.put(key, updateGameExecutablePath(current, proposed));
      return proposed;
    });
  })().finally(() => automaticLinks.delete(key));
  automaticLinks.set(key, task);
  return task;
}
ipcMain.handle(
  "krysta:discover-game-exe",
  (_e, shop: unknown, id: unknown, folder?: unknown) =>
    withAutoScanSlot(() => discoverKrystaGameExecutable(shop, id, folder))
);
ipcMain.handle(
  "krysta:auto-link-game-exe",
  (_e, shop: unknown, id: unknown) => {
    if (
      (shop !== "steam" && shop !== "epic" && shop !== "custom") ||
      typeof id !== "string" ||
      !id ||
      id.length > 200
    )
      throw Error("Invalid game");
    return autoLinkKrystaGameExecutable(shop, id);
  }
);
