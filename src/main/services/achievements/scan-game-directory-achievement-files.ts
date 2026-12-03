import path from "node:path";
import fs from "node:fs/promises";

import type { AchievementFile } from "@types";
import { Cracker } from "../../../shared/constants.js";

import {
  ACHIEVEMENTS_FILE_NAME,
  collectEmulatorDirectories,
  isFile,
  isWithin,
  realPathOrNull,
  readDirectorySafe,
} from "./game-directory.js";
import { findSteamSettingsDirectories } from "./metadata-export/find-steam-settings-directories.js";

const OBJECT_ID_DIR_PATTERN = /^\d+$/;

const ANY_PROFILE_DIR = "*";

const RELATIVE_FILE_LOCATIONS: { type: Cracker; segments: string[] }[] = [
  { type: Cracker.userstats, segments: ["SteamData", "user_stats.ini"] },
  { type: Cracker.localAchievementState, segments: ["SteamEmu", "UserStats", "achiev.ini"] },
  { type: Cracker.localAchievementState, segments: ["SteamEmu", "stats.ini"] },
  {
    type: Cracker._3dm,
    segments: ["3DMGAME", ANY_PROFILE_DIR, "stats", "achievements.ini"],
  },
  {
    type: Cracker.ali213,
    segments: ["Profile", ANY_PROFILE_DIR, "Stats", "Achievements.Bin"],
  },
];

export interface GameDirectoryLocations {
  bases: string[];
  steamSettingsDirectories: string[];
}

export const EMPTY_GAME_DIRECTORY_LOCATIONS: GameDirectoryLocations = {
  bases: [],
  steamSettingsDirectories: [],
};

export const resolveGameDirectoryLocations = async (
  executablePath: string
): Promise<GameDirectoryLocations> => {
  if (!executablePath) return EMPTY_GAME_DIRECTORY_LOCATIONS;

  const [bases, steamSettingsDirectories] = await Promise.all([
    collectEmulatorDirectories(executablePath),
    findSteamSettingsDirectories(executablePath),
  ]);

  return { bases, steamSettingsDirectories };
};

const resolveCandidatePaths = async (base: string, segments: string[]) => {
  const profileIndex = segments.indexOf(ANY_PROFILE_DIR);

  if (profileIndex === -1) return [path.join(base, ...segments)];

  const profilesDirectory = path.join(base, ...segments.slice(0, profileIndex));
  const remainingSegments = segments.slice(profileIndex + 1);

  const entries = await readDirectorySafe(profilesDirectory);

  return (entries ?? [])
    .filter((entry) => entry.isDirectory())
    .map((entry) =>
      path.join(profilesDirectory, entry.name, ...remainingSegments)
    );
};

const findRelativeFiles = async (bases: string[]) => {
  const achievementFiles: AchievementFile[] = [];

  await Promise.all(
    bases.flatMap((base) =>
      RELATIVE_FILE_LOCATIONS.map(async ({ type, segments }) => {
        const candidatePaths = await resolveCandidatePaths(base, segments);

        await Promise.all(
          candidatePaths.map(async (filePath) => {
            if (type === Cracker.localAchievementState || type === Cracker.userstats) {
              const root = await realPathOrNull(base);
              const actual = await realPathOrNull(filePath);
              if (!root || !actual || !isWithin(root, actual) || path.resolve(actual) !== path.resolve(filePath)) return;
              const info = await fs.lstat(filePath).catch(() => null);
              if (!info?.isFile() || info.isSymbolicLink() || info.size > 4 * 1024 * 1024) return;
              achievementFiles.push({ type, filePath });
            } else if (await isFile(filePath)) {
              achievementFiles.push({ type, filePath });
            }
          })
        );
      })
    )
  );

  return achievementFiles;
};

const findSteamSettingsFiles = async (steamSettingsDirectories: string[], allowedObjectIds?: readonly string[]) => {
  const achievementFiles: AchievementFile[] = [];

  await Promise.all(
    steamSettingsDirectories.map(async (steamSettingsDirectory) => {
      const entries = await readDirectorySafe(steamSettingsDirectory);

      for (const entry of entries ?? []) {
        if (!entry.isDirectory()) continue;
        if (!OBJECT_ID_DIR_PATTERN.test(entry.name)) continue;
        if (allowedObjectIds && !allowedObjectIds.includes(entry.name)) continue;

        const filePath = path.join(
          steamSettingsDirectory,
          entry.name,
          ACHIEVEMENTS_FILE_NAME
        );

        if (await isFile(filePath)) {
          achievementFiles.push({ type: Cracker.goldberg, filePath });
        }
      }
    })
  );

  return achievementFiles;
};

// Only exact achievement-state filenames in already resolved game directories.
async function findExplicitLocalStateFiles(bases: string[]): Promise<AchievementFile[]> {
  const files: AchievementFile[] = [];
  for (const base of bases) {
    const root = await realPathOrNull(base);
    if (!root || path.resolve(root) !== path.resolve(base)) continue;
    for (const folder of [base,path.join(base,"stats")]) {
      const actual = await realPathOrNull(folder);
      if (!actual || !isWithin(root,actual) || path.resolve(actual)!==path.resolve(folder)) continue;
      for (const entry of (await readDirectorySafe(folder)) ?? []) {
        if (!entry.isFile() || entry.isSymbolicLink() || !/^achievements\.(?:json|ini)$/i.test(entry.name)) continue;
        const filePath = path.join(folder,entry.name);
        const info = await fs.lstat(filePath).catch(()=>null);
        if (!info?.isFile() || info.isSymbolicLink() || info.size > 4*1024*1024) continue;
        files.push({type:Cracker.localAchievementState,filePath});
      }
    }
  }
  return files;
}

// Bounded read-only discovery of explicit achievement state in game-local
// save/profile/stat directories. Never inspect arbitrary archives or libraries.
export async function findAdditionalLocalStateFiles(
  bases: readonly string[], allowedObjectIds: readonly string[] = []
): Promise<AchievementFile[]> {
  const files: AchievementFile[] = [];
  const visited = new Set<string>();
  const allowedIds = new Set(allowedObjectIds);
  const stateDirectory = /^(?:save|saves|savegames|savegame|saved|userdata|userstats|user_stats|stats|statistics|profile|profiles|progress|achievements)$/i;
  const stateFile = /^(?:achievements?|achiev|achievement[_-]state|user_stats)\.(?:json|ini)$/i;
  const queue = [...new Set(bases)].slice(0, 64).map(base => ({ dir: path.resolve(base), root: path.resolve(base), depth: 0 }));
  let inspected = 0;
  while (queue.length && inspected < 96 && files.length < 48) {
    const {dir,root,depth} = queue.shift()!;
    const actual = await realPathOrNull(dir);
    if (!actual || !isWithin(root, actual) || path.resolve(actual) !== dir || visited.has(actual)) continue;
    visited.add(actual);
    inspected++;
    const entries = await readDirectorySafe(dir);
    for (const entry of (entries ?? []).slice(0, 2048)) {
      if (entry.isSymbolicLink()) continue;
      const child = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < 4 && queue.length < 96 &&
          (stateDirectory.test(entry.name) || allowedIds.has(entry.name))) {
        queue.push({dir:child, root, depth:depth+1});
      } else if (entry.isFile() && stateFile.test(entry.name) && files.length < 48) {
        const info = await fs.lstat(child).catch(()=>null);
        const resolved = await realPathOrNull(child);
        if (!info?.isFile() || info.isSymbolicLink() || info.size > 4*1024*1024 ||
            !resolved || !isWithin(root,resolved) || path.resolve(resolved)!==child) continue;
        files.push({type:Cracker.localAchievementState,filePath:child});
      }
    }
  }
  return files;
}

export const findAchievementFilesInLocations = async ({
  bases,
  steamSettingsDirectories,
}: GameDirectoryLocations, allowedObjectIds?: readonly string[], includeAdditionalLocalSources = false): Promise<AchievementFile[]> => {
  if (!bases.length && !steamSettingsDirectories.length) return [];

  const [relativeFiles, steamSettingsFiles, localStateFiles, additionalFiles] = await Promise.all([
    findRelativeFiles(bases),
    findSteamSettingsFiles(steamSettingsDirectories, allowedObjectIds),
    findExplicitLocalStateFiles(bases),
    includeAdditionalLocalSources ? findAdditionalLocalStateFiles(bases, allowedObjectIds) : [],
  ]);

  const known = [...relativeFiles, ...steamSettingsFiles, ...localStateFiles];
  const paths = new Set(known.map(file => file.filePath));
  return [...known, ...additionalFiles.filter(file => !paths.has(file.filePath))];
};
