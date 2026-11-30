import {
  isGameBoostBackgroundSyncPaused,
  onGameBoostBackgroundSyncChange,
  waitForGameBoostBackgroundSync,
} from "./game-boost-background-sync";
import { sleep } from "@main/helpers";
import { DownloadManager } from "./download";
import { gamesPlaytime, watchProcesses } from "./process-watcher";
import { hasTrackedGamesRunning, onTrackedGamesRunningChange } from "./game-running-state";
import { AchievementWatcherManager } from "./achievements/achievement-watcher-manager";
import { UpdateManager } from "./update-manager";
import { INTERVALS } from "@main/constants";
import { PowerSaveBlockerManager } from "./power-save-blocker";
import { logger } from "./logger";
import { DownloadOrchestrator } from "./download-orchestrator";
import { refreshQueuedStoryProgress } from "./automatic-story-progress";
import { exportKrystaCloudBackup } from "./krysta-cloud-backup";

const wrapInLoop = (
  fn: () => unknown,
  interval: number | (() => number),
  deferDuringGame = false,
  wakeOnGameChange = false
) => {
  const loop = async () => {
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

      if (!deferDuringGame && !wakeOnGameChange) {
        await sleep(typeof interval === "function" ? interval() : interval);
      } else if (!deferDuringGame || !isGameBoostBackgroundSyncPaused()) {
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            unsubscribe();
            resolve();
          };
          const timer = setTimeout(finish, typeof interval === "function" ? interval() : interval);
          const unsubscribe = wakeOnGameChange
            ? onTrackedGamesRunningChange(finish)
            : onGameBoostBackgroundSyncChange(finish);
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
  wrapInLoop(async () => {
    await watchProcesses();
    if (!isGameBoostBackgroundSyncPaused()) refreshQueuedStoryProgress();
  }, () => isGameBoostBackgroundSyncPaused() ? 15_000 : INTERVALS.processWatcher);
  wrapInLoop(() => DownloadManager.watchDownloads(), INTERVALS.downloadWatcher, true);
  wrapInLoop(
    () => DownloadOrchestrator.pollAwaitingDebridDownloads(),
    INTERVALS.debridReadinessWatcher,
    true
  );
  wrapInLoop(
    () => AchievementWatcherManager.watchAchievements(),
    // The watcher itself restricts discovery to active games during gameplay.
    // Wake on launch/exit so achievement screenshots are not delayed by idle sleep.
    () => hasTrackedGamesRunning() ? INTERVALS.achievementWatcher : 30_000,
    false,
    true
  );
  wrapInLoop(
    () => DownloadManager.getSeedStatus(),
    INTERVALS.seedStatusWatcher,
    true
  );
  wrapInLoop(
    () => UpdateManager.checkForUpdates(),
    INTERVALS.updateChecker,
    true
  );

  wrapInLoop(() => {
    PowerSaveBlockerManager.syncState({
      downloadActive: DownloadManager.hasActiveDownload(),
      compatibilityGameActive:
        PowerSaveBlockerManager.hasRunningCompatibilityGame(
          gamesPlaytime.keys()
        ),
    });
  }, INTERVALS.powerSaveBlockerSync);
};
