import { randomUUID } from "node:crypto";
import { db, gamesSublevel, levelKeys } from "@main/level";
import type { Game, UserAchievement, UserPreferences } from "@types";
import { isAchievementSouvenirsEnabled } from "@shared";
import { HydraApi } from "../hydra-api";
import { gamesPlaytime, onTrackedGamesRunningChange } from "../game-running-state";
import { resolveForegroundGame } from "../screenshots/foreground-game";
import { WindowManager } from "../window-manager";
import { ScreenshotService } from "../screenshot";
import { achievementsLogger } from "../logger";
import { PrivateAchievementCaptureStore } from "./grouped-souvenir-store";
import { publishAchievementUnlockNotifications } from "./achievement-unlock-notifications";
import { advanceAccountBaseline, isAccountAchievementGame, type AccountBaseline, type AccountObservation } from "./account-achievement-baseline";

import { isBlackFlagResyncedTitle } from "./profiles/black-flag-resynced";

const intervalMs = 15_000;
const fastIntervalMs = 2_000;
const sessions = new Map<string, { started: number; baseline?: AccountBaseline; fast: boolean; nextReadAt: number; nextFullSyncAt: number }>();
let timer: ReturnType<typeof setTimeout> | undefined;
let busy = false;

export function startAccountAchievementWatch(game: Game) {
  if (process.platform !== "win32" || !isAccountAchievementGame(game)) return;
  const key = levelKeys.game(game.shop, game.objectId);
  const started = gamesPlaytime.get(key)?.firstTick;
  if (started === undefined) return;
  if (sessions.get(key)?.started !== started) sessions.set(key, { started, fast: isBlackFlagResyncedTitle(game.title), nextReadAt: 0, nextFullSyncAt: 0 });
  if (!busy && !timer) schedule(0);
}

onTrackedGamesRunningChange(() => {
  for (const [key, session] of sessions)
    if (gamesPlaytime.get(key)?.firstTick !== session.started) sessions.delete(key);
  if (!sessions.size && timer) { clearTimeout(timer); timer = undefined; }
});

function schedule(delay = [...sessions.values()].some(session => session.fast) ? fastIntervalMs : intervalMs) {
  if (timer || !sessions.size) return;
  timer = setTimeout(() => { timer = undefined; void tick(); }, delay);
  timer.unref?.();
}

async function tick() {
  if (busy || !sessions.size) return;
  busy = true;
  try {
    const match = await resolveForegroundGame("deeplink");
    if (match.status !== "resolved" || !match.foreground?.windowHandle || match.foreground.processId === null) return;
    const key = match.target.gameKey;
    const session = sessions.get(key);
    if (!session || Date.now() < session.nextReadAt) return;
    session.nextReadAt = Date.now() + (session.fast ? fastIntervalMs : intervalMs);
    const game = await gamesSublevel.get(key);
    if (!game || game.isDeleted || !isAccountAchievementGame(game)) return;
    const auth = HydraApi.getAuthContext();
    const ownerId = auth?.userId ?? null;
    const currentSession = () => sessions.get(key) === session && gamesPlaytime.get(key)?.firstTick === session.started &&
      (auth ? HydraApi.isAuthContextCurrent(auth) : HydraApi.getAuthContext() === null);
    let account: AccountObservation | undefined;
    const { getUnlockedAchievements } = await import("@main/events/user/get-unlocked-achievements");
    // Fast Resynced reads use the existing account catalogue and re-read local
    // events. Full provider requests remain on the normal interval.
    const useCachedData = session.fast && Date.now() < session.nextFullSyncAt;
    if (!useCachedData) session.nextFullSyncAt = Date.now() + intervalMs;
    const rows = await getUnlockedAchievements(game.objectId, game.shop, useCachedData, currentSession, value => { account = value; });
    const observation = account as AccountObservation | undefined;
    const current = () => currentSession() && observation?.current() === true;
    if (!observation || !current()) return;
    const scope = JSON.stringify([ownerId, observation.scope, key, session.started]);
    const result = advanceAccountBaseline(session.baseline, scope, rows, Date.now());
    session.baseline = result.baseline;
    WindowManager.mainWindow?.webContents.send(`on-account-achievements-${game.objectId}-${game.shop}`, rows);
    if (!result.fresh.length) return;
    const prefs = await db.get<string, UserPreferences | null>(levelKeys.userPreferences, { valueEncoding: "json" }).catch(() => null);
    if (!current()) return;
    const foreground = await resolveForegroundGame("deeplink");
    if (!current() || foreground.status !== "resolved" || foreground.target.gameKey !== key ||
        !foreground.foreground?.windowHandle || foreground.foreground.processId === null) return;
    if (isAchievementSouvenirsEnabled(prefs?.enableAchievementSouvenirs, process.platform)) {
      await capturePrivate(game, key, ownerId, result.fresh, foreground, current);
    }
    if (!current()) return;
    publishAchievementUnlockNotifications({
      game, achievements: result.fresh, completesGame: rows.length > 0 && rows.every(row => row.unlocked),
      unlockedAchievementCount: rows.filter(row => row.unlocked).length, totalAchievementCount: rows.length,
      userPreferences: prefs,
    });
  } catch (error) {
    achievementsLogger.debug("Account achievement observation unavailable", error instanceof Error ? error.message : "unknown");
  } finally { busy = false; schedule(); }
}

async function capturePrivate(
  game: Game, key: string, ownerId: string | null, rows: UserAchievement[],
  foreground: Extract<Awaited<ReturnType<typeof resolveForegroundGame>>, { status: "resolved" }>,
  current: () => boolean
) {
  const clientId = randomUUID();
  const capturedAt = Date.now();
  let screenshotPath: string | undefined;
  try {
    if (!current()) return;
    screenshotPath = await ScreenshotService.captureGameScreenshot(
      game.title, rows[0].displayName, game.remoteId ?? key, clientId, {
        processId: foreground.foreground?.processId ?? undefined,
        windowHandle: foreground.foreground?.windowHandle,
        executablePaths: foreground.target.executablePaths,
        gameKey: key,
      }
    );
    if (!current()) throw Error("Achievement account or game changed");
    await PrivateAchievementCaptureStore.put({ clientId, ownerId, gameKey: key, screenshotPath, capturedAt,
      achievementNames: rows.map(row => row.displayName) });
  } catch (error) {
    if (screenshotPath) await ScreenshotService.deleteScreenshot(screenshotPath).catch(() => {});
    achievementsLogger.error("Account achievement screenshot failed", game.objectId, error);
  }
}
