import type { AchievementFile, Game } from "@types";

import { Wine } from "../wine";
import {
  findAchievementFileInSteamPath,
  findAchievementFiles,
  findSmartSteamEmuAchievementFiles,
  getAlternativeObjectIds,
} from "./find-achievement-files";
import { findGameDirectoryAchievementFiles } from "./find-game-directory-achievement-files";
import { resolveGameExecutablePath } from "./resolve-game-executable-path";
import {
  findNestedAchievementFiles,
  type NestedAchievementFiles,
} from "./find-nested-achievement-files";

interface CollectGameAchievementFilesOptions {
  includeSteamCache?: boolean;
  staticFilesByObjectId?: Map<string, AchievementFile[]>;
  nestedFilesByObjectId?: NestedAchievementFiles;
  awaitGameDirectoryLocations?: boolean;
}

const getEffectiveWinePrefixPath = (game: Game) =>
  Wine.getEffectivePrefixPath(game.winePrefixPath, game.objectId) ?? "";

const dedupeAchievementFiles = (achievementFiles: AchievementFile[]) => {
  const filesByKey = new Map<string, AchievementFile>();

  for (const file of achievementFiles) {
    filesByKey.set(`${file.type}:${file.filePath}`, file);
  }

  return [...filesByKey.values()];
};

export const collectGameAchievementFiles = async (
  game: Game,
  {
    includeSteamCache = false,
    staticFilesByObjectId,
    nestedFilesByObjectId,
    awaitGameDirectoryLocations = false,
  }: CollectGameAchievementFilesOptions = {}
): Promise<AchievementFile[]> => {
  if (game.shop !== "steam") return [];

  const achievementFiles: AchievementFile[] = staticFilesByObjectId
    ? getAlternativeObjectIds(game.objectId).flatMap(
        (objectId) => staticFilesByObjectId.get(objectId) ?? []
      )
    : findAchievementFiles(game);

  const [nestedFiles, gameDirectoryFiles] = await Promise.all([
    nestedFilesByObjectId ??
      findNestedAchievementFiles(getEffectiveWinePrefixPath(game)),
    findGameDirectoryAchievementFiles(resolveGameExecutablePath(game), {
      awaitLocations: awaitGameDirectoryLocations,
      allowedObjectIds: getAlternativeObjectIds(game.objectId),
    }),
  ]);

  for (const objectId of getAlternativeObjectIds(game.objectId)) {
    achievementFiles.push(...(nestedFiles.get(objectId) ?? []));
  }

  achievementFiles.push(...gameDirectoryFiles, ...findSmartSteamEmuAchievementFiles(game));

  if (includeSteamCache) {
    achievementFiles.push(...await findAchievementFileInSteamPath(game));
  }

  return dedupeAchievementFiles(achievementFiles);
};
