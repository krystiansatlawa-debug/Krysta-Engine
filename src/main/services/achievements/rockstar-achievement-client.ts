import {
  parseRockstarAwardedAchievements,
  type RockstarAward,
} from "./rockstar-achievement-data.js";

/**
 * Read-only access to the Rockstar Social Club achievements endpoint.
 * The caller must obtain a valid user-authorized token through a supported
 * Rockstar login. This client does not request passwords or persist tokens.
 */
export const rockstarAchievementTitles = {
  "gtav-legacy": "gtav",
  "gtav-enhanced": "gtav",
  rdr2: "rdr2",
  gtaiv: "gtaiv",
  maxpayne3: "mp3",
  lanoire: "lan",
} as const;

export type RockstarAchievementTitle = keyof typeof rockstarAchievementTitles;

export class RockstarAchievementHttpError extends Error {
  constructor(public readonly status: number) {
    super(status === 401 || status === 403
      ? `Rockstar login expired or access denied (HTTP ${status})`
      : `Rockstar achievements unavailable (HTTP ${status})`);
    this.name = "RockstarAchievementHttpError";
  }
}

export async function fetchRockstarAwardedAchievements(
  title: RockstarAchievementTitle,
  rockstarId: string,
  bearerToken: string,
  request: typeof fetch = fetch
): Promise<RockstarAward[]> {
  if (!/^[0-9]{1,20}$/.test(rockstarId))
    throw Error("Invalid Rockstar account identifier");
  if (!bearerToken || bearerToken.length > 8192 || /[\r\n]/.test(bearerToken))
    throw Error("Invalid Rockstar authentication");
  const titleId = rockstarAchievementTitles[title];
  if (!titleId) throw Error("Unsupported Rockstar achievement title");

  const url = new URL(
    "https://scapi.rockstargames.com/achievements/awardedAchievements"
  );
  url.searchParams.set("title", titleId);
  url.searchParams.set("platform", title === "gtav-enhanced" ? "pcalt" : "pc");
  url.searchParams.set("rockstarId", rockstarId);

  const response = await request(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${bearerToken}`, Accept: "application/json" },
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });

  if (!response.ok)
    throw new RockstarAchievementHttpError(response.status);
  const declaredType = response.headers.get("content-type") ?? "";
  if (!declaredType.includes("json"))
    throw Error("Rockstar response is not JSON");
  const raw = await response.text();
  if (raw.length > 1024 * 1024)
    throw Error("Rockstar achievement response too large");
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw Error("Invalid Rockstar achievements JSON"); }
  return parseRockstarAwardedAchievements(parsed);
}
