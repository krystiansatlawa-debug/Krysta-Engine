import { ipcMain } from "electron";
import fs from "node:fs/promises";
import path from "node:path";
import { HydraApi } from "@main/services/hydra-api";
import { gamesSublevel } from "@main/level";
import {
  LocalSouvenirAssetStore,
  PendingGroupedSouvenirStore,
  PrivateAchievementCaptureStore,
} from "@main/services/achievements/grouped-souvenir-store";

type Entry = {
  id: string;
  gameKey: string;
  path: string;
  capturedAt: number;
  achievementNames: string[];
};
type GalleryRow = {
  id: string;
  gameKey: string;
  gameTitle: string;
  path: string;
  capturedAt: number;
  achievementNames: string[];
};
/** Read-only gallery index. Only media owned by the currently authenticated user is exposed. */
ipcMain.handle("krysta:souvenir-gallery", async (_event, gameKey?: string): Promise<GalleryRow[]> => {
  if (gameKey !== undefined && (typeof gameKey !== "string" || !gameKey || gameKey.length > 300)) return [];
  const context = HydraApi.getAuthContext();
  const ownerId = context?.userId ?? null;
  const [assets, pending, privateCaptures] = await Promise.all([
    ownerId ? LocalSouvenirAssetStore.list() : Promise.resolve([]),
    ownerId ? PendingGroupedSouvenirStore.list() : Promise.resolve([]),
    PrivateAchievementCaptureStore.list(),
  ]);
  const entries: Entry[] = [
    ...privateCaptures.map(e=>({id:"private:"+e.clientId,gameKey:e.gameKey,path:e.screenshotPath,capturedAt:e.capturedAt,achievementNames:e.achievementNames})),
    ...pending
      .filter((e) => e.ownerId === ownerId)
      .map((e) => ({
        id: "pending:" + e.clientId,
        gameKey: e.gameKey,
        path: e.screenshotPath,
        capturedAt: e.capturedAt,
        achievementNames: e.achievements.map((a) => a.name).slice(0, 8),
      })),
    ...assets
      .filter((e) => e.ownerId === ownerId)
      .map((e) => ({
        id: "saved:" + e.souvenirId,
        gameKey: e.gameKey,
        path: e.screenshotPath,
        capturedAt: 0,
        achievementNames: [],
      })),
  ];
  const seen = new Set<string>();
  const gameNames = new Map<string, Promise<string>>();
  const rows: GalleryRow[] = [];
  for (const entry of entries) {
    if (gameKey !== undefined && entry.gameKey !== gameKey) continue;
    if (!path.isAbsolute(entry.path) || !/[.](?:jpe?g|png|webp)$/i.test(entry.path))
      continue;
    const key =
      process.platform === "win32" ? entry.path.toLowerCase() : entry.path;
    if (seen.has(key)) continue;
    const info = await fs.lstat(entry.path).catch(() => null);
    if (
      !info?.isFile() ||
      info.isSymbolicLink() ||
      info.size === 0
    )
      continue;
    seen.add(key);
    if (!gameNames.has(entry.gameKey)) {
      gameNames.set(
        entry.gameKey,
        gamesSublevel
          .get(entry.gameKey)
          .then((g) => g?.title ?? "")
          .catch(() => "")
      );
    }
    const gameTitle = await gameNames.get(entry.gameKey)!;
    rows.push({
      id: entry.id,
      gameKey: entry.gameKey,
      gameTitle: gameTitle || "Gra",
      path: entry.path,
      capturedAt: entry.capturedAt > 0 ? entry.capturedAt : info.mtimeMs,
      achievementNames: entry.achievementNames,
    });
  }
  if (context ? !HydraApi.isAuthContextCurrent(context) : HydraApi.getAuthContext() !== null) return [];
  return rows.sort((a, b) => b.capturedAt - a.capturedAt);
});
