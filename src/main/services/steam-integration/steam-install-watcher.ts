import fs from "node:fs";
import path from "node:path";
import { gamesSublevel, levelKeys } from "@main/level";
import { getSteamLibraryFolders, getSteamLocation } from "../steam";
import { steamSyncLogger } from "../logger";
import { WindowManager } from "../window-manager";
import { refreshSteamGameExecutable } from "./link-imported-steam-executables";
import { steamAppIdFromManifestFileName } from "./steam-installation-core";
import { getInstalledSteamApps } from "./steam-launch-executables";
import { isGameBoostBackgroundSyncPaused, onGameBoostBackgroundSyncChange } from "../game-boost-background-sync";

const MANIFEST_CHECK_DELAY_MS = 3000;
const MANIFEST_RECHECK_DELAY_MS = 30000;

const checkTimers = new Map<string, NodeJS.Timeout>();
const recheckTimers = new Map<string, NodeJS.Timeout>();
const directoryWatchers = new Map<string, fs.FSWatcher>();
const LIBRARY_FOLDERS_FILE_NAME = "libraryfolders.vdf";
let libraryRewatchTimer: NodeJS.Timeout | undefined;
const reconcileTimers: NodeJS.Timeout[] = [];
let deferredReconcile = false;
let deferredRewatch = false;

const isImportedSteamGame = async (steamAppId: string) => {
  const game = await gamesSublevel.get(levelKeys.game("steam", steamAppId));
  return game?.hasActiveSteamImport === true && game.isDeleted !== true;
};

const refreshInstalledState = async (steamAppId: string) => {
  if (isGameBoostBackgroundSyncPaused()) { deferredReconcile = true; return; }
  if (!(await isImportedSteamGame(steamAppId))) return;
  if (isGameBoostBackgroundSyncPaused()) { deferredReconcile = true; return; }
  if (!(await refreshSteamGameExecutable(steamAppId))) return;

  steamSyncLogger.log(`Steam install state changed for ${steamAppId}`);
  WindowManager.sendToAppWindows("on-library-batch-complete");
};

const scheduleRefresh = (
  timers: Map<string, NodeJS.Timeout>,
  steamAppId: string,
  delayMs: number
) => {
  clearTimeout(timers.get(steamAppId));
  timers.set(
    steamAppId,
    setTimeout(() => {
      timers.delete(steamAppId);
      void refreshInstalledState(steamAppId).catch(error => steamSyncLogger.error("Failed to refresh Steam installation", error));
    }, delayMs)
  );
};

const reconcileImportedSteamGames = async () => {
  if (isGameBoostBackgroundSyncPaused()) { deferredReconcile = true; return; }
  const installedAppIds = new Set(
    (await getInstalledSteamApps()).map((app) => app.appId)
  );
  const importedGames = (await gamesSublevel.values().all()).filter(
    (game) =>
      game.shop === "steam" &&
      game.hasActiveSteamImport === true &&
      game.isDeleted !== true
  );

  for (const game of importedGames) {
    if (isGameBoostBackgroundSyncPaused()) { deferredReconcile = true; return; }
    if (!game.executablePath && !installedAppIds.has(game.objectId)) continue;

    await refreshInstalledState(game.objectId);
  }
};

const scheduleReconcile = () => {
  reconcileTimers.splice(0).forEach(clearTimeout);

  for (const delayMs of [MANIFEST_CHECK_DELAY_MS, MANIFEST_RECHECK_DELAY_MS]) {
    reconcileTimers.push(
      setTimeout(() => {
        reconcileImportedSteamGames().catch((error) =>
          steamSyncLogger.error("Failed to reconcile Steam libraries", error)
        );
      }, delayMs)
    );
  }
};

const scheduleLibraryRewatch = () => {
  clearTimeout(libraryRewatchTimer);
  libraryRewatchTimer = setTimeout(
    () => void watchSteamLibraries(),
    MANIFEST_CHECK_DELAY_MS
  );
};

const handleSteamAppsChange = (fileName: string | Buffer | null) => {
  if (isGameBoostBackgroundSyncPaused()) {
    if (!fileName || fileName.toString() === LIBRARY_FOLDERS_FILE_NAME) {
      deferredRewatch = true;
      deferredReconcile = true;
    } else if (steamAppIdFromManifestFileName(fileName.toString())) {
      deferredReconcile = true;
    }
    return;
  }
  if (!fileName) {
    scheduleLibraryRewatch();
    scheduleReconcile();
    return;
  }

  if (fileName.toString() === LIBRARY_FOLDERS_FILE_NAME) {
    scheduleLibraryRewatch();
    return;
  }

  const steamAppId = steamAppIdFromManifestFileName(fileName.toString());
  if (!steamAppId) return;

  scheduleRefresh(checkTimers, steamAppId, MANIFEST_CHECK_DELAY_MS);
  scheduleRefresh(recheckTimers, steamAppId, MANIFEST_RECHECK_DELAY_MS);
};

export const watchSteamLibraries = async () => {
  if (isGameBoostBackgroundSyncPaused()) { deferredRewatch = true; return; }
  const libraryFolders = await getSteamLibraryFolders().catch(() => []);
  const steamLocation = await getSteamLocation().catch(() => null);
  const watchedDirectories = [
    ...libraryFolders.map((libraryFolder) =>
      path.join(libraryFolder, "steamapps")
    ),
    ...(steamLocation ? [path.join(steamLocation, "config")] : []),
  ];

  for (const watchedDirectory of watchedDirectories) {
    if (directoryWatchers.has(watchedDirectory)) continue;

    try {
      const watcher = fs.watch(watchedDirectory, (_eventType, fileName) =>
        handleSteamAppsChange(fileName)
      );
      watcher.on("error", (error) => {
        steamSyncLogger.error(
          `Stopped watching Steam library ${watchedDirectory}`,
          error
        );
        watcher.close();
        directoryWatchers.delete(watchedDirectory);
      });
      directoryWatchers.set(watchedDirectory, watcher);
    } catch (error) {
      steamSyncLogger.error(
        `Failed to watch Steam library ${watchedDirectory}`,
        error
      );
    }
  }
};

export const watchSteamAppInstall = async (steamAppId: string) => {
  await watchSteamLibraries();
  scheduleRefresh(checkTimers, steamAppId, MANIFEST_CHECK_DELAY_MS);
};

// Coalesce changes received during gameplay into a single reconciliation after
// Game Boost releases its background-work gate. No polling timer is needed.
onGameBoostBackgroundSyncChange(() => {
  if (isGameBoostBackgroundSyncPaused()) return;
  const rewatch = deferredRewatch;
  const reconcile = deferredReconcile;
  deferredRewatch = false;
  deferredReconcile = false;
  if (rewatch) scheduleLibraryRewatch();
  if (reconcile) scheduleReconcile();
});
