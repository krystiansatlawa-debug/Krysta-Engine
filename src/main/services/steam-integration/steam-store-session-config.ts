const STEAM_ID_64_PATTERN = /^\d{17}$/;

export class SteamSessionRequiredError extends Error {
  constructor() {
    super("steam-session-required");
    this.name = "SteamSessionRequiredError";
  }
}

export class SteamSessionUnavailableError extends Error {
  constructor() {
    super("steam-upstream-unavailable");
    this.name = "SteamSessionUnavailableError";
  }
}

export type SteamWebApiToken = {
  steamId64: string;
  accessToken: string;
};

export type SteamStoreConfigAttributes = {
  userInfoRaw: string | null;
  storeConfigRaw: string | null;
  currentUrl: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asTrimmedString = (value: unknown): string => {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value).trim();
  }
  return "";
};

export const parseSteamStoreSessionConfig = (
  input: SteamStoreConfigAttributes
): SteamWebApiToken => {
  let url: URL;
  try {
    url = new URL(input.currentUrl);
  } catch {
    throw new SteamSessionUnavailableError();
  }
  // An intermediate JWT refresh page is not a login prompt.
  const loginPath = url.pathname === "/login" || url.pathname.startsWith("/login/");
  if (url.protocol === "https:" &&
      (url.hostname === "store.steampowered.com" || url.hostname === "login.steampowered.com") &&
      loginPath) throw new SteamSessionRequiredError();
  if (url.protocol !== "https:" || url.hostname !== "store.steampowered.com" || !input.userInfoRaw)
    throw new SteamSessionUnavailableError();

  let userInfo: unknown;
  try {
    userInfo = JSON.parse(input.userInfoRaw);
  } catch {
    throw new SteamSessionUnavailableError();
  }
  if (isRecord(userInfo) && userInfo.logged_in === false)
    throw new SteamSessionRequiredError();
  if (!isRecord(userInfo) || userInfo.logged_in !== true || !input.storeConfigRaw)
    throw new SteamSessionUnavailableError();

  let storeConfig: unknown;
  try {
    storeConfig = JSON.parse(input.storeConfigRaw);
  } catch {
    throw new SteamSessionUnavailableError();
  }
  if (!isRecord(storeConfig)) throw new SteamSessionUnavailableError();

  const steamId64 = asTrimmedString(userInfo.steamid);
  const accessToken = asTrimmedString(storeConfig.webapi_token);

  if (!STEAM_ID_64_PATTERN.test(steamId64) || !accessToken) {
    throw new SteamSessionUnavailableError();
  }

  return { steamId64, accessToken };
};

export type SteamCommunityPageState = {
  currentUrl: string;
  steamIdRaw: unknown;
};

// Match the login path only: vanity profile URLs such as /id/loginking/ also contain "/login".
const isSteamCommunityLoginPageUrl = (value: string) => {
  try {
    const url = new URL(value);
    return (
      url.hostname === "login.steampowered.com" ||
      url.pathname === "/login" ||
      url.pathname.startsWith("/login/")
    );
  } catch {
    return true;
  }
};

/** Reads the SteamID64 Steam Community exposes as `g_steamID` (false when logged out). */
export const parseSteamCommunityPageSteamId = (
  input: SteamCommunityPageState
): string | null => {
  if (isSteamCommunityLoginPageUrl(input.currentUrl)) return null;

  const steamId64 = asTrimmedString(input.steamIdRaw);
  return STEAM_ID_64_PATTERN.test(steamId64) ? steamId64 : null;
};

export type SteamCommunityLogin =
  | { status: "logged-in"; steamId64: string }
  | { status: "logged-out" }
  // The Community page could not be loaded, so the stored cookies are used as-is.
  | { status: "unverified" };

/**
 * `refreshed` is null when the Community page failed to load; the sync then
 * falls back to the stored cookies, as it did before the page was loaded.
 */
export const resolveSteamCommunityLogin = ({
  refreshed,
  hasLoginCookie,
}: {
  refreshed: { steamId64: string | null } | null;
  hasLoginCookie: boolean;
}): SteamCommunityLogin => {
  if (refreshed?.steamId64) {
    return { status: "logged-in", steamId64: refreshed.steamId64 };
  }
  if (refreshed || !hasLoginCookie) {
    return { status: "logged-out" };
  }
  return { status: "unverified" };
};
