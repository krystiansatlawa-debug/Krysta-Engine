import fs from "node:fs/promises";
import path from "node:path";

/** Rust canonical paths on Windows may include a Win32 extended-length prefix. */
export function normalizeNativePath(value: string, windows = process.platform === "win32") {
  if (!windows) return path.normalize(value);
  let normalized = value.replaceAll("/", "\\");
  if (/^\\\\\?\\UNC\\/i.test(normalized)) {
    normalized = "\\\\" + normalized.slice(8);
  } else if (/^\\\\\?\\[a-z]:\\/i.test(normalized)) {
    normalized = normalized.slice(4);
  }
  return path.win32.normalize(normalized);
}

export const nativePathKey = (value: string, windows = process.platform === "win32") => {
  const normalized = normalizeNativePath(value, windows);
  return windows ? normalized.toLowerCase() : normalized;
};

const escapes = (relative: string) =>
  relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative);

/** Accept an alias of the approved save root, but never a file symlink or a
 * nested redirect outside that root. Only locally resolved Hydra roots qualify. */
export async function canonicalHydraSaveSource(source: string, approvedRoot: string) {
  const file = normalizeNativePath(source);
  const root = normalizeNativePath(approvedRoot);
  if (!path.isAbsolute(file) || !path.isAbsolute(root))
    throw Error("Invalid Hydra save source");
  const info = await fs.lstat(file);
  if (!info.isFile() || info.isSymbolicLink())
    throw Error("Unsafe Hydra save source");
  const actual = normalizeNativePath(await fs.realpath(file));
  if (nativePathKey(actual) === nativePathKey(file)) return actual;
  const relative = path.relative(root, file);
  if (escapes(relative)) throw Error("Redirected Hydra save source");
  const canonicalRoot = normalizeNativePath(await fs.realpath(root));
  const canonicalExpected = path.resolve(canonicalRoot, relative);
  if (nativePathKey(actual) !== nativePathKey(canonicalExpected) ||
      escapes(path.relative(canonicalRoot, actual)))
    throw Error("Redirected Hydra save source");
  const resolvedInfo = await fs.lstat(actual);
  if (!resolvedInfo.isFile() || resolvedInfo.isSymbolicLink() ||
      info.dev !== resolvedInfo.dev || info.ino !== resolvedInfo.ino)
    throw Error("Unsafe Hydra save source");
  return actual;
}
