import {
  BrowserWindow,
  ipcMain,
  session,
  net,
  app,
  safeStorage,
} from "electron";
import { db, gamesSublevel, gamesShopAssetsSublevel, levelKeys } from "@main/level";
import { readFileSync, writeFileSync, rmSync, renameSync } from "node:fs";
import { logger } from "@main/services/logger";
import { join, win32 } from "node:path";
import { getGameAssets } from "./catalogue/get-game-assets";
import { updateGameRecord } from "@main/services/game-record-updater";
import { scanUbisoft, findUbisoftExecutableAsync, matchUbisoftInstallation, normalizeUbisoftTitle } from "./krysta-ubisoft";
import { randomUUID, createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { retryAccountRead } from "@main/services/account-session-retry";
import type { AccountObserver } from "@main/services/achievements/account-achievement-baseline";

const appId = "f68a4bb5-608a-4ff2-8123-be8ef797e0a6";
const origin = "https://connect.ubisoft.com";
type Account = {
  ticket: string;
  sessionId: string;
  userId: string;
  nameOnPlatform: string;
  rememberMeTicket?: string;
};
let account: Account | null = null;
let accountGeneration = 0;
let pending = false;
let requiresReconnect = false;
let refreshRetryAfter = 0;
let lastSync: string | null = null;
type OwnedGame = { id: string; title: string; spaceId?: string };
type UbisoftAchievement = {
  id: string;
  title: string;
  description: string;
  icon: string | null;
  unlocked: boolean;
  completionDate: string | null;
};
type AchievementSnapshot = {
  items: UbisoftAchievement[];
  total: number;
  completed: number;
  updatedAt: string;
};
let games: OwnedGame[] = [];
const achievementCache = new Map<string, AchievementSnapshot>();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let accountQueue: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const task = accountQueue.then(fn, fn);
  accountQueue = task.catch(() => {});
  return task;
}
const cleanTitle = normalizeUbisoftTitle;

const sessionPath = () => join(app.getPath("userData"), "ubisoft-session.enc");
let restored = false;
function restore() {
  if (restored || account) return;
  // safeStorage is not guaranteed to be available before Electron is ready.
  // Never permanently cache a failed early restore as a disconnected account.
  if (!app.isReady() || !safeStorage.isEncryptionAvailable()) return;
  for (const file of [sessionPath(), sessionPath() + ".tmp"]) {
    try {
      const saved = JSON.parse(safeStorage.decryptString(readFileSync(file)));
      const candidate = saved.account;
      if (!candidate || !["ticket", "sessionId", "userId", "nameOnPlatform"].every(key =>
        typeof candidate[key] === "string" && candidate[key].length > 0)) continue;
      account = candidate;
      lastSync = saved.lastSync ?? null;
      if (Array.isArray(saved.games)) games = parseOwnedGames(saved.games.map((g: OwnedGame) => ({ id: g?.id, name: g?.title, spaceId: g?.spaceId })));
      restored = true;
      if (file !== sessionPath()) persist();
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT")
        logger.warn("[Ubisoft] Encrypted session could not be restored; preserving saved data");
    }
  }
  // Missing/corrupt credentials can be restored on a later invocation.
}
function persist() {
  if (!account || !app.isReady() || !safeStorage.isEncryptionAvailable()) {
    logger.warn("[Ubisoft] Secure session persistence unavailable");
    return;
  }
  try {
    const tmp = sessionPath() + ".tmp";
    writeFileSync(
      tmp,
      safeStorage.encryptString(JSON.stringify({ account, lastSync, games })),
      { mode: 0o600 }
    );
    renameSync(tmp, sessionPath());
    restored = true;
  } catch {
    logger.warn("[Ubisoft] Encrypted session write failed; retaining session in memory");
  }
}
const state = () => ({
  connected: !!account,
  requiresReconnect,
  username: account?.nameOnPlatform ?? null,
  lastSync,
  games,
});
async function achievementLocale() {
  const language = await db.get<string, string>(levelKeys.language, { valueEncoding: "utf8" }).catch(() => undefined);
  return /^pl(?:[-_]|$)/i.test(language ?? "") ? "pl-PL" : "en-US";
}
async function graphRequest(operationName: string, query: string, locale = "en-US") {
  restore();
  if (!account) throw new Error("Not connected");
  const current = account;
  const requestOnce = () =>
    net.fetch(
      "https://public-ubiservices.ubi.com/v1/profiles/me/uplay/graphql",
      {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          "Ubi-AppId": appId,
          "Ubi-SessionId": current.sessionId,
          "Ubi-LocaleCode": locale,
          Authorization: "Ubi_v1 t=" + current.ticket,
        },
        signal: AbortSignal.timeout(20000),
        body: JSON.stringify({ operationName, variables: {}, query }),
      }
    );
  const request = () => retryAccountRead(requestOnce, () => delay(1000), () => account === current);
  let response = await request();
  let result = await response.json().catch(() => null);
  if (
    response.status === 401 ||
    response.status === 403 ||
    result?.errors?.some(
      (e: { extensions?: { code?: string } }) =>
        e.extensions?.code === "INVALID_TICKET"
    )
  ) {
    if (Date.now() < refreshRetryAfter) throw Error(requiresReconnect ? "Ubisoft sign-in required" : "Ubisoft session refresh temporarily unavailable");
    // Do not repeatedly rotate an uncertain remember-me token after transport failures.
    refreshRetryAfter = Date.now() + 30_000;
    const refreshed = await net.fetch(
      "https://public-ubiservices.ubi.com/v3/profiles/sessions",
      {
        method: current.rememberMeTicket ? "POST" : "PUT",
        redirect: "error",
        signal: AbortSignal.timeout(20000),
        headers: {
          "Content-Type": "application/json",
          "Ubi-AppId": appId,
          "Ubi-SessionId": current.sessionId,
          Authorization: current.rememberMeTicket
            ? "rm_v1 t=" + current.rememberMeTicket
            : "Ubi_v1 t=" + current.ticket,
        },
        ...(current.rememberMeTicket
          ? { body: JSON.stringify({ rememberMe: true }) }
          : {}),
      }
    );
    if (!refreshed.ok) {
      if (account === current && refreshed.status === 401)
        requiresReconnect = true;
      // Preserve encrypted credentials, library and achievement history. Only
      // explicit disconnect removes them; a 403 or upstream error is not logout.
      throw new Error(requiresReconnect ? "Ubisoft sign-in required" : "Ubisoft session refresh temporarily unavailable");
    }
    const next = await refreshed.json();
    if (
      account !== current ||
      next.userId !== current.userId ||
      typeof next.ticket !== "string" ||
      typeof next.sessionId !== "string"
    )
      throw new Error("Invalid session");
    current.ticket = next.ticket;
    current.sessionId = next.sessionId;
    if (typeof next.rememberMeTicket === "string")
      current.rememberMeTicket = next.rememberMeTicket;
    requiresReconnect = false;
    refreshRetryAfter = 0;
    persist();
    response = await request();
    result = await response.json().catch(() => null);
  }
  if (!response.ok || !result || result.errors?.length || account !== current)
    throw new Error(
      "Ubisoft service did not return authorized data; reconnect or try again later."
    );
  requiresReconnect = false;
  refreshRetryAfter = 0;
  return result.data;
}
function parseOwnedGames(nodes: unknown[]): OwnedGame[] {
  const unique = new Map<string, OwnedGame>();
  for (const raw of nodes) {
    if (!raw || typeof raw !== "object") continue;
    const g = raw as { id?: unknown; name?: unknown; spaceId?: unknown };
    if (typeof g.id !== "string" || !g.id.trim() || typeof g.name !== "string" || !g.name.trim()) continue;
    if (!unique.has(g.id)) unique.set(g.id, {
      id: g.id,
      title: g.name,
      spaceId: typeof g.spaceId === "string" && uuid.test(g.spaceId) ? g.spaceId : undefined,
    });
  }
  return [...unique.values()];
}
async function loadOwnedGames() {
  const current = account;
  const data = await graphRequest(
    "AllGames",
    "query AllGames { viewer { ownedGames: games(filterBy: {isOwned: true}) { nodes { id name spaceId } } } }"
  );
  const nodes = data?.viewer?.ownedGames?.nodes;
  if (!Array.isArray(nodes) || account !== current)
    throw new Error("Invalid Ubisoft library response");
  games = parseOwnedGames(nodes);
  return games;
}
async function syncInternal(signal?: AbortSignal) {
  signal?.throwIfAborted();
  restore();
  const current = account;
  if (!current) throw Error("Not connected");
  const [ownedResult, localResult, existingResult] = await Promise.allSettled([
    loadOwnedGames(), scanUbisoft(), gamesSublevel.iterator().all(),
  ]);
  signal?.throwIfAborted();
  if (ownedResult.status === "rejected") throw ownedResult.reason;
  if (localResult.status === "rejected") throw localResult.reason;
  if (existingResult.status === "rejected") throw existingResult.reason;
  const local = localResult.value, existing = existingResult.value;
  const records = new Map(existing);
  const norm = normalizeUbisoftTitle;
  const importItem = async (item: OwnedGame) => {
    signal?.throwIfAborted();
    if (account !== current) throw new Error("Account changed");
    const shop = "custom" as const;
    const objectId =
      "ubi-owned-" +
      createHash("sha256")
        .update(current.userId + ":" + item.id)
        .digest("hex")
        .slice(0, 32);
    const key = levelKeys.game(shop, objectId);
    const old = records.get(key);
    const oldAssets = await gamesShopAssetsSublevel.get(key);
    const installed = matchUbisoftInstallation(item.title, local.games);
    const exe = installed && !old?.executablePath
      ? await findUbisoftExecutableAsync(installed.path, item.title)
      : null;
    let catalogueGame = old?.catalogueGame;
    let cover = oldAssets?.coverImageUrl ?? "",
      hero = oldAssets?.libraryHeroImageUrl ?? "";
    if ((!catalogueGame || !cover || !hero) && (!signal || !old || !oldAssets)) {
      try {
        const url = new URL("https://store.steampowered.com/api/storesearch/");
        url.searchParams.set("term", item.title);
        url.searchParams.set("l", "english");
        url.searchParams.set("cc", "US");
        const response = await net.fetch(url.toString(), {
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(7000)]) : AbortSignal.timeout(7000),
        });
        if (response.ok) {
          const data = await response.json();
          const candidates = (
            Array.isArray(data.items) ? data.items : []
          ).filter(
            (g: { name?: string; id?: number }) =>
              typeof g.name === "string" &&
              norm(g.name) === norm(item.title) &&
              /^\d+$/.test(String(g.id))
          );
          if (candidates.length === 1) {
            const steamId = String(candidates[0].id);
            const assets = await getGameAssets(steamId, "steam").catch(
              () => null
            );
            if (assets && norm(assets.title) === norm(item.title))
              catalogueGame = { shop: "steam", objectId: steamId };
            const prefix =
              "https://cdn.cloudflare.steamstatic.com/steam/apps/" +
              steamId +
              "/";
            cover = cover || prefix + "library_600x900.jpg";
            hero = hero || prefix + "library_hero.jpg";
          }
        }
      } catch {
        /* artwork not available */
      }
    }
    signal?.throwIfAborted();
    if (account !== current) throw Error("Account changed");
    if (!oldAssets || cover !== oldAssets.coverImageUrl || hero !== oldAssets.libraryHeroImageUrl)
      await gamesShopAssetsSublevel.put(key, {
      updatedAt: Date.now(),
      objectId,
      shop,
      title: item.title,
      iconUrl: null,
      libraryHeroImageUrl: hero,
      libraryImageUrl: cover,
      logoImageUrl: "",
      logoPosition: null,
      coverImageUrl: cover,
      downloadSources: [],
      ...oldAssets,
      ...(cover ? { coverImageUrl: cover, libraryImageUrl: cover } : {}),
      ...(hero ? { libraryHeroImageUrl: hero } : {}),
    });
    if (account !== current) throw Error("Account changed");
    const patch = {
      ...(catalogueGame ? { catalogueGame } : {}),
      ...(exe && !old?.executablePath
        ? { executablePath: exe, executablePathUpdatedAt: new Date() }
        : {}),
      ...(installed
        ? {
            ubisoftInstallPath: installed.path,
            ubisoftLauncherId: installed.id,
          }
        : {}),
    };
    signal?.throwIfAborted();
    if (old) {
      if (Object.entries(patch).some(([field, value]) => JSON.stringify(old[field as keyof typeof old]) !== JSON.stringify(value)))
        await updateGameRecord(key, patch);
    } else {
    await gamesSublevel.put(key, {
      title: item.title,
      iconUrl: null,
      logoImageUrl: null,
      libraryHeroImageUrl: hero || null,
      objectId,
      shop,
      remoteId: null,
      isDeleted: false,
      playTimeInMilliseconds: 0,
      lastTimePlayed: null,
      addedToLibraryAt: new Date(),
      executablePath: null,
      launchOptions: null,
      favorite: false,
      automaticCloudSync: false,
      hasManuallyUpdatedPlaytime: false,
      ...patch,
    });
    }

  };
  // Bounded artwork and database work: avoid hundreds of concurrent requests.
  for (let offset = 0; offset < games.length; offset += 3) {
    if (account !== current) throw Error("Account changed");
    signal?.throwIfAborted();
    const results = await Promise.allSettled(games.slice(offset, offset + 3).map(importItem));
    const failed = results.find(result => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }
  // Match existing library entries against verified local installations,
  // even when the catalogue title differs. Do not equate catalogue and account IDs.
  const ownedByInstall = new Map<string, OwnedGame[]>();
  for (const item of games) {
    const installed = matchUbisoftInstallation(item.title, local.games);
    if (!installed) continue;
    const matches = ownedByInstall.get(installed.id) ?? [];
    matches.push(item);
    ownedByInstall.set(installed.id, matches);
  }
  for (const [key, record] of existing) {
    signal?.throwIfAborted();
    if (account !== current) throw Error("Account changed");
    if (record.isDeleted || !record.executablePath ||
        record.hasActiveSteamImport || record.hasActiveEpicImport ||
        record.epicInstallation || record.source === "steam" || record.source === "epic" ||
        record.rockstarAchievementTitle || record.shop === "launchbox" ||
        /^(?:ubi-owned-|ubisoft-)/.test(record.objectId)) continue;
    const installations = local.games.filter(installed => {
      const rel = win32.relative(installed.path, record.executablePath!);
      return !!rel && rel !== ".." && !rel.startsWith("..\\") && !win32.isAbsolute(rel);
    });
    if (installations.length !== 1) continue;
    const installed = installations[0];
    const owned = ownedByInstall.get(installed.id) ?? [];
    // A verified launcher path suffices for the platform icon. Account progress
    // needs a separate unambiguous ownership and title match.
    const matchingOwned = owned.filter(item => norm(item.title) === norm(record.title));
    const accountGame = matchingOwned.length === 1 ? matchingOwned[0] : owned.length === 1 ? owned[0] : undefined;
    const achievementId = accountGame
      ? "ubi-owned-" + createHash("sha256").update(current.userId + ":" + accountGame.id).digest("hex").slice(0, 32)
      : undefined;
    if (record.ubisoftInstallPath === installed.path && record.ubisoftLauncherId === installed.id &&
        (!achievementId || record.ubisoftAchievementObjectId === achievementId)) continue;
    await updateGameRecord(key, {
      ubisoftInstallPath: installed.path,
      ubisoftLauncherId: installed.id,
      ...(achievementId ? { ubisoftAchievementObjectId: achievementId } : {}),
    });
  }
  if (account !== current) throw Error("Account changed");
  signal?.throwIfAborted();
  lastSync = new Date().toISOString();
  persist();
  return state();
}
function sync() {
  return serialized(() => syncInternal());
}

export async function syncUbisoftOnStartup(signal: AbortSignal) {
  await serialized(async () => {
    restore();
    signal.throwIfAborted();
    if (!account || pending || requiresReconnect) return;
    await syncInternal(signal);
  });
}

function resolveAchievementSpace(userId: string, objectId: string, title: string) {
  const ownedId = (id: string) =>
    "ubi-owned-" + createHash("sha256").update(userId + ":" + id).digest("hex").slice(0, 32);
  const exact = games.filter(g => objectId.startsWith("ubi-owned-")
    ? ownedId(g.id) === objectId
    : g.id === objectId.slice("ubisoft-".length));
  const matches = exact.length || objectId.startsWith("ubi-owned-")
    ? exact : games.filter(g => cleanTitle(title) === cleanTitle(g.title));
  if (matches.length !== 1 || !matches[0].spaceId)
    throw Error("No unique Ubisoft game ID; synchronize the library first.");
  return matches[0].spaceId;
}

async function getUbisoftAchievementsInternal(
  objectId: unknown,
  force: boolean
) {
  restore();
  const current = account;
  if (!current) throw Error("Connect Ubisoft account first");
  if (
    typeof objectId !== "string" ||
    !/^(?:ubi-owned-[a-f0-9]{32}|ubisoft-\d+)$/.test(objectId)
  )
    throw Error("Invalid Ubisoft game");
  const game = await gamesSublevel.get(levelKeys.game("custom", objectId));
  if (!game || game.isDeleted) throw Error("Game not found");
  if (!games.length) await loadOwnedGames();
  if (account !== current) throw Error("Account changed");
  let spaceId: string;
  try {
    spaceId = resolveAchievementSpace(current.userId, objectId, game.title);
  } catch {
    // A persisted library can predate a game or its achievement space ID.
    await loadOwnedGames();
    if (account !== current) throw Error("Account changed");
    spaceId = resolveAchievementSpace(current.userId, objectId, game.title);
    persist();
  }
  const locale = await achievementLocale();
  if (account !== current) throw Error("Account changed");
  const cacheKey = JSON.stringify([current.userId, spaceId, locale]);
  const cached = achievementCache.get(cacheKey);
  if (!force && cached && Date.now() - Date.parse(cached.updatedAt) < 60000)
    return cached;
  const data = await graphRequest(
    "GetAchievements",
    `query GetAchievements { game(spaceId: ${JSON.stringify(spaceId)}) { id viewer { meta { id achievements { totalCount completedCount nodes { id achievementId title description icon viewer { meta { id completionDate isCompleted } } } } } } } }`,
    locale
  );
  if (account !== current) throw Error("Account changed");
  const set = data?.game?.viewer?.meta?.achievements;
  if (
    !set ||
    !Array.isArray(set.nodes) ||
    !Number.isInteger(set.totalCount) ||
    !Number.isInteger(set.completedCount) ||
    set.totalCount < 0 ||
    set.completedCount < 0 ||
    set.completedCount > set.totalCount ||
    set.nodes.length !== set.totalCount ||
    set.nodes.length > 2000
  )
    throw Error("Ubisoft achievement data unavailable or incomplete");
  const items: UbisoftAchievement[] = [],
    ids = new Set<string>();
  for (const node of set.nodes) {
    const meta = node?.viewer?.meta;
    if (
      typeof node?.id !== "string" ||
      ids.has(node.id) ||
      typeof node.title !== "string" ||
      (meta?.isCompleted != null && typeof meta.isCompleted !== "boolean")
    )
      throw Error("Incomplete Ubisoft achievement entry");
    ids.add(node.id);
    let icon: string | null = null;
    try {
      const u = new URL(node.icon);
      if (u.protocol === "https:" && u.hostname === "ubiservices.cdn.ubi.com")
        icon = u.href;
    } catch {
      // Keep the achievement when its optional icon URL is invalid.
    }
    items.push({
      id: node.id,
      title: node.title.slice(0, 500),
      description:
        typeof node.description === "string"
          ? node.description.slice(0, 4000)
          : "",
      icon,
      unlocked: meta?.isCompleted === true,
      completionDate:
        meta?.isCompleted === true &&
        typeof meta.completionDate === "string" &&
        Number.isFinite(Date.parse(meta.completionDate))
          ? meta.completionDate
          : null,
    });
  }
  if (items.filter((i) => i.unlocked).length !== set.completedCount)
    throw Error("Ubisoft achievement totals do not match");
  // Preserve verified unlocks only within the same account and game scope.
  const previous = new Map((cached?.items ?? []).filter((item) => item.unlocked).map((item) => [item.id, item]));
  const reconciled = items.map((item) => {
    const known = previous.get(item.id);
    return known ? { ...item, unlocked: true, completionDate: item.completionDate ?? known.completionDate } : item;
  });
  const snapshot = {
    items: reconciled,
    total: set.totalCount,
    completed: reconciled.filter((item) => item.unlocked).length,
    updatedAt: new Date().toISOString(),
  };
  achievementCache.set(cacheKey, snapshot);
  return snapshot;
}
/**
 * Ubisoft's trophy state is a read-only display projection. Never insert
 * these unlocks into Steam/Epic's achievement caches or sync records.
 */
export const getUbisoftAchievementsForLibrary = async (
  objectId: string,
  force = false,
  observe?: AccountObserver
) => {
  restore();
  // A recent, account-scoped snapshot need not wait behind a lengthy library import.
  const owner = account;
  const generation = accountGeneration;
  if (!force && owner && !pending && !requiresReconnect &&
      /^(?:ubi-owned-[a-f0-9]{32}|ubisoft-\d+)$/.test(objectId)) {
    const game = await gamesSublevel.get(levelKeys.game("custom", objectId)).catch(() => undefined);
    if (game && !game.isDeleted && account === owner && generation === accountGeneration && !pending && !requiresReconnect) {
      let cached: AchievementSnapshot | undefined;
      try {
        const spaceId = resolveAchievementSpace(owner.userId, objectId, game.title);
        const locale = await achievementLocale();
        cached = achievementCache.get(JSON.stringify([owner.userId, spaceId, locale]));
      } catch {
        // Missing or ambiguous identity is resolved only by the normal serialized read.
      }
      if (cached && account === owner && generation === accountGeneration && !pending && !requiresReconnect && Date.now() - Date.parse(cached.updatedAt) < 60_000) {
        observe?.({ scope: "ubisoft:" + owner.userId + ":" + generation, current: () => account === owner && !pending && accountGeneration === generation });
        return cached;
      }
    }
  }
  return serialized(async () => {
    restore();
    const owner = account;
    const generation = accountGeneration;
    const snapshot = await getUbisoftAchievementsInternal(objectId, force);
    if (!owner || account !== owner || generation !== accountGeneration) throw Error("Account changed");
    observe?.({ scope: "ubisoft:" + owner.userId + ":" + generation, current: () => account === owner && !pending && accountGeneration === generation });
    return snapshot;
  });
};

ipcMain.handle("krysta:ubi-achievements", (_e, id: unknown, force: unknown) =>
  getUbisoftAchievementsForLibrary(id as string, force === true)
);
ipcMain.handle("krysta:ubi-account-state", () => {
  restore();
  return state();
});
ipcMain.handle("krysta:ubi-account-sync", sync);
ipcMain.handle("krysta:ubi-account-disconnect", () => {
  if (pending) throw new Error("Login in progress");
  restored = true;
  rmSync(sessionPath(), { force: true });
  rmSync(sessionPath() + ".tmp", { force: true });
  accountGeneration++;
  account = null;
  requiresReconnect = false;
  refreshRetryAfter = 0;
  games = [];
  lastSync = null;
  achievementCache.clear();
  return state();
});
ipcMain.handle("krysta:ubi-account-connect", async () => {
  if (pending) throw new Error("Login in progress");
  restore();
  pending = true;
  const authSession = session.fromPartition("krysta-ubi-" + randomUUID());
  const win = new BrowserWindow({
    width: 460,
    height: 690,
    title: "Ubisoft Connect",
    webPreferences: {
      session: authSession,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  let timer: ReturnType<typeof setInterval> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const data = await new Promise<Account>((resolve, reject) => {
      let reading = false;
      win.once("closed", () => reject(new Error("Login cancelled")));
      timeout = setTimeout(() => reject(new Error("Login timed out")), 300000);
      timer = setInterval(async () => {
        if (reading || win.isDestroyed()) return;
        reading = true;
        try {
          if (new URL(win.webContents.getURL()).origin !== origin) return;
          const value = await win.webContents.executeJavaScript(
            "location.origin === 'https://connect.ubisoft.com' ? localStorage.getItem('PRODloginData') : null"
          );
          const v = JSON.parse(value || "null");
          if (
            v &&
            ["ticket", "sessionId", "userId", "nameOnPlatform"].every(
              (k) => typeof v[k] === "string" && v[k]
            )
          )
            resolve({
              ticket: v.ticket,
              sessionId: v.sessionId,
              userId: v.userId,
              nameOnPlatform: v.nameOnPlatform,
              rememberMeTicket:
                typeof v.rememberMeTicket === "string"
                  ? v.rememberMeTicket
                  : undefined,
            });
        } catch {
          /* login still in progress */
        } finally {
          reading = false;
        }
      }, 700);
      void win
        .loadURL(
          origin +
            "/login?appId=" +
            appId +
            "&genomeId=954e66a0-be1b-4aa0-9690-fb75201e4e9e&lang=en-US&nextUrl=https%3A%2F%2Fconnect.ubisoft.com%2F"
        )
        .catch(reject);
    });
    return await serialized(async () => {
      const previous = { account, games, lastSync, requiresReconnect, refreshRetryAfter, achievements: new Map(achievementCache) };
      accountGeneration++;
      account = data;
      games = [];
      lastSync = null;
      requiresReconnect = false;
      refreshRetryAfter = 0;
      achievementCache.clear();
      try {
        // Verify ownership using Ubisoft before committing the new identity.
        await loadOwnedGames();
        persist();
      } catch {
        account = previous.account;
        games = previous.games;
        lastSync = previous.lastSync;
        requiresReconnect = previous.requiresReconnect;
        refreshRetryAfter = previous.refreshRetryAfter;
        achievementCache.clear();
        for (const [key, value] of previous.achievements) achievementCache.set(key, value);
        if (account) persist();
        // A failed login must not erase a saved session that was not readable yet.
        throw new Error("Could not verify Ubisoft account");
      }
      // Library artwork, disk or import failure must not undo a verified login.
      try { return await syncInternal(); }
      catch {
        logger.warn("[Ubisoft] Login verified; library import incomplete");
        return state();
      }
    });
  } finally {
    if (timer) clearInterval(timer);
    if (timeout) clearTimeout(timeout);
    if (!win.isDestroyed()) win.destroy();
    await authSession.clearStorageData().catch(() => {});
    pending = false;
  }
});

