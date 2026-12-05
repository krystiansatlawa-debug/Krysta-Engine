import {
  isGameBoostBackgroundSyncPaused,
  onGameBoostBackgroundSyncChange,
  waitForGameBoostBackgroundSync,
} from "./game-boost-background-sync";
import { sleep } from "@main/helpers";
import { DownloadManager } from "./download";
import { gamesPlaytime, watchProcesses } from "./process-watcher";
import { AchievementWatcherManager } from "./achievements/achievement-watcher-manager";
import { UpdateManager } from "./update-manager";
import { INTERVALS } from "@main/constants";
import { PowerSaveBlockerManager } from "./power-save-blocker";
import { logger } from "./logger";
import { DownloadOrchestrator } from "./download-orchestrator";
import { hasTrackedGamesRunning } from "./game-running-state";
import { exportKrystaCloudBackup } from "./krysta-cloud-backup";

const wrapInLoop = (
  fn: () => unknown,
  interval: number | (() => number),
  deferDuringGame = false,
  initialDelay = 0
) => {
  const loop = async () => {
    if (initialDelay > 0) await sleep(initialDelay);
    // eslint-disable-next-line no-constant-condition
    while (true) {
      if (deferDuringGame && isGameBoostBackgroundSyncPaused()) {
        await waitForGameBoostBackgroundSync();
        continue;
      }

      try {
        await fn();
      } catch (error) {
        logger.error(
          `Error in loop: ${error instanceof Error ? error.stack : String(error)}`
        );
      }

      if (!deferDuringGame) {
        await sleep(typeof interval === "function" ? interval() : interval);
      } else if (!isGameBoostBackgroundSyncPaused()) {
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            unsubscribe();
            resolve();
          };
          const timer = setTimeout(finish, typeof interval === "function" ? interval() : interval);
          const unsubscribe = onGameBoostBackgroundSyncChange(finish);
        });
      }
    }
  };
  loop();
};

let mainLoopStarted = false;
export const startMainLoop = async () => {
  if (mainLoopStarted) return;
  mainLoopStarted = true;
  if (process.env.KRYSTA_BACKUP_FOLDER) wrapInLoop(() => exportKrystaCloudBackup(), 60_000, true);
  // Keep the lifecycle watcher responsive enough for exit/save sync, even
  // with Game Boost active. Removed obsolete story-progress polling.
  wrapInLoop(() => watchProcesses(),
    () => isGameBoostBackgroundSyncPaused() ? 15_000 : INTERVALS.processWatcher);
  wrapInLoop(() => DownloadManager.watchDownloads(), INTERVALS.downloadWatcher, true);
  wrapInLoop(
    () => DownloadOrchestrator.pollAwaitingDebridDownloads(),
    INTERVALS.debridReadinessWatcher,
    true
  );
  wrapInLoop(
    () => AchievementWatcherManager.watchAchievements(),
    () => isGameBoostBackgroundSyncPaused() ? 30_000 : hasTrackedGamesRunning() ? INTERVALS.achievementWatcher : 10_000
  );
  wrapInLoop(
    () => DownloadManager.getSeedStatus(),
    INTERVALS.seedStatusWatcher,
    true
  );
  wrapInLoop(
    () => UpdateManager.checkForUpdates(),
    INTERVALS.updateChecker,
    true,
    5000
  );

  wrapInLoop(() => {
    PowerSaveBlockerManager.syncState({
      downloadActive: DownloadManager.hasActiveDownload(),
      compatibilityGameActive:
        PowerSaveBlockerManager.hasRunningCompatibilityGame(
          gamesPlaytime.keys()
        ),
    });
  }, () => isGameBoostBackgroundSyncPaused() ? 30_000 : INTERVALS.powerSaveBlockerSync);
};
