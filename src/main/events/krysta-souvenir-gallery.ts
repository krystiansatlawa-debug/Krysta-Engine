import { ipcMain } from "electron";
import fs from "node:fs/promises";
import path from "node:path";
import { HydraApi } from "@main/services/hydra-api";
import { db, gamesSublevel, levelKeys } from "@main/level";
import { ScreenshotService } from "@main/services/screenshot";
import type { GameShop } from "@types";
import {
  LocalSouvenirAssetStore,
  PendingGroupedSouvenirStore,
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
ipcMain.handle("krysta:souvenir-gallery", async (): Promise<GalleryRow[]> => {
  const context = HydraApi.getAuthContext();
  if (!HydraApi.isLoggedIn() || !context?.userId) return [];
  const ownerId = context.userId;
  const [assets, pending] = await Promise.all([
    LocalSouvenirAssetStore.list(),
    PendingGroupedSouvenirStore.list(),
  ]);
  const entries: Entry[] = [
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
    if (!path.isAbsolute(entry.path) || !/[.](?:jpe?g|png|webp)$/i.test(entry.path))
      continue;
    const key =
      process.platform === "win32" ? entry.path.toLowerCase() : entry.path;
    if (seen.has(key)) continue;
    const info = await fs.lstat(entry.path).catch(() => null);
    if (
      !info?.isFile() ||
      info.isSymbolicLink() ||
      info.size === 0 ||
      info.size > 100 * 1024 * 1024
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
  if (!HydraApi.isAuthContextCurrent(context)) return [];
  return rows.sort((a, b) => b.capturedAt - a.capturedAt);
});

const localSouvenirs = db.sublevel<string, { screenshotPath: string; capturedAt: number; achievementNames: string[] }>("krysta-local-souvenirs", { valueEncoding: "json" });

// Device-local achievement captures are independent of Hydra account assets.
ipcMain.handle("krysta:local-game-souvenirs", async (_event, shop: GameShop, objectId: string): Promise<GalleryRow[]> => {
  if (typeof shop !== "string" || typeof objectId !== "string") return [];
  const gameKey = levelKeys.game(shop, objectId);
  const game = await gamesSublevel.get(gameKey);
  if (!game) return [];
  const root = await fs.realpath(await ScreenshotService.getScreenshotsPath()).catch(() => null);
  if (!root) return [];
  const prefix = JSON.stringify([gameKey]).slice(0, -1) + ",";
  const rows: GalleryRow[] = [];
  for await (const [id, entry] of localSouvenirs.iterator({ gte: prefix, lt: prefix + "\uffff" })) {
    try {
      if (typeof entry.screenshotPath !== "string" || !Number.isFinite(entry.capturedAt) || !Array.isArray(entry.achievementNames)) continue;
      const real = await fs.realpath(entry.screenshotPath);
      const relative = path.relative(root, real);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || !/\.jpe?g$/i.test(real)) continue;
      const stat = await fs.stat(real);
      if (!stat.isFile() || stat.size < 2 || stat.size > 8 * 1024 * 1024) continue;
      rows.push({ id, gameKey, gameTitle: game.title, path: real, capturedAt: entry.capturedAt, achievementNames: entry.achievementNames.filter(name => typeof name === "string") });
    } catch {
      // A deleted or inaccessible screenshot is not a gallery item.
    }
  }
  return rows.sort((a,b) => b.capturedAt - a.capturedAt);
});
