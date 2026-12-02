// Filename-only inspection of existing file-list metadata. No file content is
// fetched and a matching name is never treated as proof of achievement support.
export type AchievementFileHint = "achievement" | "statistics";

export function classifyAchievementFilePath(path: string): AchievementFileHint | null {
  const name = path.replaceAll("\\", "/").split("/").at(-1)?.toLowerCase() ?? "";
  if (/^(?:achievements?|achievement[_-]?(?:data|state|schema|progress)|achiev)\.(?:json|ini|bin|dat|xml|txt|db|vdf)$/.test(name))
    return "achievement";
  if (/^(?:user[_-]?stats|gamestats|game[_-]stats|stats)\.(?:json|ini|bin|dat|xml|db|vdf)$/.test(name))
    return "statistics";
  return null;
}

export function inspectAchievementFilePaths<T extends {index: number; path: string}>(files: readonly T[]) {
  const matches = new Map<number, AchievementFileHint>();
  let archiveCount = 0;
  for (const file of files) {
    const hint = classifyAchievementFilePath(file.path);
    if (hint) matches.set(file.index, hint);
    if (/\.(?:zip|rar|7z|tar|gz|xz|zst|cab|iso|pak|arc|bin|exe)(?:\.\d+)?$/i.test(file.path) && !hint) archiveCount++;
  }
  return { matches, archiveCount };
}
