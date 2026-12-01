import type { ProcessPayload } from "./download/types";

const normalizeWindowsExecutablePath = (value: string) =>
  value
    .trim()
    .replace(/^\\\\\?\\/, "")
    .replaceAll("\\", "/")
    .replace(/\/{2,}/g, "/")
    .toLowerCase();

// Unreal's bootstrap can exit after spawning the actual Win64 Shipping EXE.
 // Require the matching project name and the exact Binaries subdirectory layout.
export const matchesWindowsGameExecutable = (actual: string, configured: string): boolean => {
  const running = normalizeWindowsExecutablePath(actual);
  const expected = normalizeWindowsExecutablePath(configured);
  if (running === expected) return true;
  const match = /^(.*)\/([^/]+)\/binaries\/win(?:32|64)\/([^/]+)-win(?:32|64)-(?:shipping|development|test)\.exe$/.exec(running);
  if (!match) return false;
  const [, root, project, binary] = match;
  const key = (name: string) => name.replace(/[^a-z0-9]/g, "");
  const projectKey = key(project);
  if (projectKey.length < 3 || key(binary) !== projectKey) return false;
  return expected === root + "/" + project + ".exe" ||
    (expected.startsWith(root + "/") &&
      expected.slice(root.length + 1).split("/").length === 1 &&
      expected.endsWith(".exe") &&
      key(expected.slice(root.length + 1, -4)) === projectKey);
};

export const isWindowsGameForegroundProcess = (
  processes: Pick<ProcessPayload, "exe" | "pid" | "parentPid">[],
  foregroundProcessId: number,
  launchedProcessId: number | undefined,
  executablePaths: string[]
) => {
  const processById = new Map(
    processes.map((candidate) => [candidate.pid, candidate])
  );

  const visited = new Set<number>();
  let currentProcessId: number | null | undefined = foregroundProcessId;

  while (currentProcessId != null && !visited.has(currentProcessId)) {
    if (currentProcessId === launchedProcessId) return true;

    visited.add(currentProcessId);
    const currentProcess = processById.get(currentProcessId);
    if (!currentProcess) return false;

    if (
      currentProcess.exe &&
      executablePaths.some(executable => matchesWindowsGameExecutable(currentProcess.exe!, executable))
    ) {
      return true;
    }

    currentProcessId = currentProcess.parentPid;
  }

  return false;
};

export const getWindowsProcessAncestryDiagnostics = (
  processes: Pick<ProcessPayload, "exe" | "name" | "pid" | "parentPid">[],
  foregroundProcessId: number
) => {
  const processById = new Map(
    processes.map((candidate) => [candidate.pid, candidate])
  );
  const ancestry: Array<{
    exe?: string | null;
    name?: string;
    parentPid?: number | null;
    pid: number;
    processFound: boolean;
  }> = [];
  const visited = new Set<number>();
  let currentProcessId: number | null | undefined = foregroundProcessId;

  while (currentProcessId != null && !visited.has(currentProcessId)) {
    visited.add(currentProcessId);
    const currentProcess = processById.get(currentProcessId);

    if (!currentProcess) {
      ancestry.push({ pid: currentProcessId, processFound: false });
      break;
    }

    ancestry.push({
      exe: currentProcess.exe,
      name: currentProcess.name,
      parentPid: currentProcess.parentPid,
      pid: currentProcess.pid,
      processFound: true,
    });
    currentProcessId = currentProcess.parentPid;
  }

  return ancestry;
};

const normalizeWindowsHandle = (value: string) => {
  try {
    return BigInt(value).toString();
  } catch {
    return null;
  }
};

export const buildWindowsWindowSourceId = (windowHandle: string) => {
  const handle = normalizeWindowsHandle(windowHandle);
  if (!handle || BigInt(handle) <= 0n) return null;
  return `window:${handle}:0`;
};

export const isWindowsWindowSource = (
  sourceId: string,
  windowHandle: string
) => {
  const match = /^window:([^:]+):/.exec(sourceId);

  return (
    match !== null &&
    normalizeWindowsHandle(match[1]) === normalizeWindowsHandle(windowHandle)
  );
};
