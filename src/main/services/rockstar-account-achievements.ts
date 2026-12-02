import { BrowserWindow, session } from "electron";
import { setTimeout as delay } from "node:timers/promises";
import { retryAccountRead } from "./account-session-retry";
import type { AccountObserver } from "./achievements/account-achievement-baseline";
import {
  fetchRockstarAwardedAchievements,
  RockstarAchievementHttpError,
  type RockstarAchievementTitle,
} from "./achievements/rockstar-achievement-client.js";

const rockstarPartition = "persist:krysta-rockstar-account";
const profileUrl = "https://scapi.rockstargames.com/profile/getbasicprofile";
let loginWindow: BrowserWindow | null = null;
const awardCache = new Map<string, { awards: Awaited<ReturnType<typeof fetchRockstarAwardedAchievements>>; updatedAt: string }>();
let accountGeneration = 0;
let renewalWindow: BrowserWindow | null = null;
let renewal: Promise<string | null> | null = null;
let nextRenewalAt = 0;
let lastProfile: { checkedAt: number; token: string; generation: number; profile: { rockstarId: string; username: string } } | null = null;
class RockstarAuthRejected extends Error {}
function resetRenewal() {
  nextRenewalAt = 0;
  lastProfile = null;
  if (renewalWindow && !renewalWindow.isDestroyed()) renewalWindow.destroy();
  renewalWindow = null;
  renewal = null;
}

function authSession() {
  return session.fromPartition(rockstarPartition);
}

function authorizedRockstarUrl(raw: string) {
  try {
    const u = new URL(raw);
    return (
      u.protocol === "https:" &&
      (u.hostname === "rockstargames.com" ||
        u.hostname.endsWith(".rockstargames.com"))
    );
  } catch {
    return false;
  }
}

/** User signs in only on Rockstar-owned sites in an isolated browser session. */
export async function connectRockstarAchievements() {
  if (process.platform !== "win32")
    throw Error("Rockstar account sign-in is currently Windows-only");
  if (loginWindow && !loginWindow.isDestroyed()) {
    loginWindow.focus();
    return;
  }
  accountGeneration++;
  resetRenewal();
  awardCache.clear();
  const win = new BrowserWindow({
    width: 980,
    height: 760,
    title: "Rockstar Games — logowanie",
    autoHideMenuBar: true,
    webPreferences: {
      partition: rockstarPartition,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
  });
  loginWindow = win;
  win.on("closed", () => {
    if (loginWindow === win) loginWindow = null;
  });
  win.webContents.setWindowOpenHandler(({ url }) => ({
    action: authorizedRockstarUrl(url) ? "allow" : "deny",
    overrideBrowserWindowOptions: {
      webPreferences: {
        partition: rockstarPartition,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
      },
    },
  }));
  win.webContents.on("will-navigate", (e, url) => {
    if (!authorizedRockstarUrl(url)) e.preventDefault();
  });
  await win.loadURL("https://www.rockstargames.com/");
}

async function bearerToken(): Promise<string | null> {
  const cookies = await authSession().cookies.get({ name: "BearerToken" });
  const valid = cookies.find(
    (cookie) =>
      ((cookie.domain ?? "") === "rockstargames.com" ||
        (cookie.domain ?? "").endsWith(".rockstargames.com")) &&
      cookie.value.length > 20 &&
      cookie.value.length < 8192
  );
  return valid?.value ?? null;
}

// Allow Rockstar's own site to renew its session; never manufacture a token.
async function renewRockstarToken(generation: number) {
  if (generation !== accountGeneration || loginWindow) return null;
  if (renewal) return renewal;
  if (Date.now() < nextRenewalAt) return null;
  nextRenewalAt = Date.now() + 60_000;
  const operation = (async () => {
    const cookies = await authSession().cookies.get({});
    if (generation !== accountGeneration || !cookies.some(cookie =>
      authorizedRockstarUrl("https://" + (cookie.domain ?? "").replace(/^\./, "")) && !cookie.expirationDate ||
      authorizedRockstarUrl("https://" + (cookie.domain ?? "").replace(/^\./, "")) && (cookie.expirationDate ?? 0) > Date.now() / 1000
    )) return null;
    const before = await bearerToken();
    if (generation !== accountGeneration) return null;
    const win = new BrowserWindow({
      show: false,
      webPreferences: { partition: rockstarPartition, nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true },
    });
    renewalWindow = win;
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    const restrict = (event: Electron.Event, url: string) => {
      if (!authorizedRockstarUrl(url)) event.preventDefault();
    };
    win.webContents.on("will-navigate", restrict);
    win.webContents.on("will-redirect", restrict);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        (async () => {
          await win.loadURL("https://www.rockstargames.com/");
          for (let attempt = 0; attempt < 8 && generation === accountGeneration && !win.isDestroyed(); attempt++) {
            const token = await bearerToken();
            if (token && token !== before) return token;
            await delay(500);
          }
          return null;
        })(),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 12_000); }),
      ]);
    } catch { return null; }
    finally {
      if (timer) clearTimeout(timer);
      if (renewalWindow === win) renewalWindow = null;
      if (!win.isDestroyed()) win.destroy();
    }
  })();
  renewal = operation;
  try { return await operation; }
  finally { if (renewal === operation) renewal = null; }
}

async function getRockstarProfile(token: string, generation: number) {
  const request = () => fetch(profileUrl, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "X-Requested-With": "XMLHttpRequest",
    },
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(15000),
  });
  const response = await retryAccountRead(request, () => delay(1000), () => generation === accountGeneration);
  if (response.status === 401) throw new RockstarAuthRejected("Rockstar authorization rejected");
  if (!response.ok) throw Error(`Rockstar profile unavailable (HTTP ${response.status})`);
  const body = await response.text();
  if (body.length > 512 * 1024) throw Error("Invalid Rockstar profile response");
  const data: unknown = JSON.parse(body);
  if (!data || typeof data !== "object") throw Error("Invalid Rockstar profile");
  const accounts = (data as Record<string, unknown>).accounts;
  if (!Array.isArray(accounts) || !accounts.length) throw Error("Missing Rockstar account");
  const first: unknown = accounts[0];
  const account = first && typeof first === "object"
    ? (first as Record<string, unknown>).rockstarAccount
    : undefined;
  if (!account || typeof account !== "object") throw Error("Missing Rockstar identity");
  const profile = account as Record<string, unknown>;
  const rockstarId = String(profile.rockstarId ?? "");
  if (!/^[0-9]{1,20}$/.test(rockstarId))
    throw Error("Invalid Rockstar ID returned by the server");
  const username = typeof profile.displayName === "string"
    ? profile.displayName.slice(0, 128)
    : "";
  return { rockstarId, username };
}

async function resolveRockstarProfile(generation: number) {
  let token = await bearerToken();
  if (!token) token = await renewRockstarToken(generation);
  if (generation !== accountGeneration) throw Error("Rockstar account changed");
  if (!token) return null;
  if (lastProfile && lastProfile.generation === generation && lastProfile.token === token && Date.now() - lastProfile.checkedAt < 60_000)
    return { token, profile: lastProfile.profile };
  let profile: Awaited<ReturnType<typeof getRockstarProfile>>;
  try {
    profile = await getRockstarProfile(token, generation);
  } catch (error) {
    if (!(error instanceof RockstarAuthRejected)) throw error;
    const renewed = await renewRockstarToken(generation);
    if (!renewed) throw error;
    token = renewed;
    profile = await getRockstarProfile(token, generation);
  }
  if (generation !== accountGeneration || token !== await bearerToken()) throw Error("Rockstar account changed");
  lastProfile = { checkedAt: Date.now(), generation, token, profile };
  return { token, profile };
}

export async function rockstarAccountState(): Promise<{ connected: boolean; username: string | null; unverified?: boolean; requiresReconnect?: boolean }> {
  if (process.platform !== "win32") return { connected: false, username: null };
  const generation = accountGeneration;
  try {
    const resolved = await resolveRockstarProfile(generation);
    if (!resolved) return { connected: false, username: null };
    return { connected: true, username: resolved.profile.username };
  } catch (error) {
    if (generation !== accountGeneration) return { connected: false, username: null, unverified: true };
    const previous = lastProfile;
    const token = await bearerToken().catch(() => null);
    const known = previous?.generation === generation && previous.token === token;
    return {
      connected: Boolean(known),
      username: known ? previous!.profile.username : null,
      unverified: !(error instanceof RockstarAuthRejected),
      requiresReconnect: error instanceof RockstarAuthRejected,
    };
  }
}

export async function readRockstarAccountAwards(
  title: RockstarAchievementTitle,
  observe?: AccountObserver
) {
  if (process.platform !== "win32") throw Error("Windows only");
  const generation = accountGeneration;
  const resolved = await resolveRockstarProfile(generation);
  if (!resolved) throw Error("Connect your Rockstar Games account first");
  let { token } = resolved;
  const { profile } = resolved;
  const current = () => generation === accountGeneration;
  const verifyCurrent = async () => {
    if (!current() || token !== await bearerToken() || !current())
      throw Error("Rockstar account changed");
  };
  const request: typeof fetch = (input, init) => retryAccountRead(
    async () => {
      await verifyCurrent();
      // A retry needs a fresh timeout rather than the first request's expired signal.
      return fetch(input, { ...init, signal: AbortSignal.timeout(15000) });
    },
    () => delay(1000),
    current
  );
  const read = () => fetchRockstarAwardedAchievements(title, profile.rockstarId, token, request);
  const key = JSON.stringify([profile.rockstarId, title]);
  await verifyCurrent();
  let awards: Awaited<ReturnType<typeof fetchRockstarAwardedAchievements>>;
  try {
    awards = await read();
  } catch (error) {
    // Only an explicit authentication failure warrants a token refresh.
    // Permission denial and rate limiting are not retried.
    if (!(error instanceof RockstarAchievementHttpError) || error.status !== 401 || !current())
      throw error;
    const existing = await bearerToken();
    const renewed = existing && existing !== token ? existing : await renewRockstarToken(generation);
    if (!renewed || !current()) throw error;
    const renewedProfile = await getRockstarProfile(renewed, generation);
    if (renewedProfile.rockstarId !== profile.rockstarId)
      throw Error("Rockstar account changed");
    token = renewed;
    await verifyCurrent();
    lastProfile = { checkedAt: Date.now(), generation, token, profile: renewedProfile };
    awards = await read();
  }
  await verifyCurrent();
  // Never replace a successful snapshot with an empty result from a failed read.
  const merged = new Map((awardCache.get(key)?.awards ?? []).map((award) => [award.id, award]));
  for (const award of awards) merged.set(award.id, award);
  const snapshot = { awards: [...merged.values()].sort((a,b) => (b.unlockTime ?? 0) - (a.unlockTime ?? 0)), updatedAt: new Date().toISOString() };
  awardCache.set(key, snapshot);
  observe?.({ scope: "rockstar:" + profile.rockstarId + ":" + generation, current });
  return { title, username: profile.username, ...snapshot };
}

export async function disconnectRockstarAchievements() {
  accountGeneration++;
  resetRenewal();
  awardCache.clear();
  if (loginWindow && !loginWindow.isDestroyed()) loginWindow.close();
  await authSession().clearStorageData();
}
