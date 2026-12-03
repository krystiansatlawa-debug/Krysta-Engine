import type { Game, UserAchievement } from "@types";

export type AccountObservation = { scope: string; current: () => boolean };
export type AccountObserver = (observation: AccountObservation) => void;

export const isAccountAchievementGame = (game: Game) =>
  game.shop === "epic" ? game.hasActiveEpicImport === true :
    !game.hasActiveSteamImport && !game.hasActiveEpicImport && !game.epicInstallation &&
    game.source !== "steam" && game.source !== "epic" &&
    Boolean(game.ubisoftAchievementObjectId || game.rockstarAchievementTitle ||
      (game.shop === "custom" && /^(?:ubi-owned-[a-f0-9]{32}|ubisoft-\d+)$/.test(game.objectId)));

export type AccountBaseline = { scope: string; observedAt: number; startedAt: number; seen: ReadonlySet<string> };
const identity = (row: UserAchievement) => row.externalSetId && row.externalId
  ? JSON.stringify([row.externalSetId, row.externalId]) : row.name;

export function advanceAccountBaseline(
  previous: AccountBaseline | undefined, scope: string, rows: readonly UserAchievement[], now: number
) {
  // Scope includes the verified account and current game session. A slow
  // provider or brief loss of focus must not discard the known unlocks.
  const continuous = previous?.scope === scope && now >= previous.observedAt;
  const startedAt = continuous ? previous.startedAt : now;
  const seen = new Set(continuous ? previous.seen : []);
  const fresh: UserAchievement[] = [];
  for (const row of rows) {
    const id = identity(row);
    if (!row.unlocked || !id || seen.has(id)) continue;
    seen.add(id);
    // Initial sync, old unlocks, unknown dates and clock anomalies never produce a live event.
    if (continuous && row.unlockTime !== null && Number.isFinite(row.unlockTime) &&
        row.unlockTime >= startedAt - 5_000 && row.unlockTime >= now - 120_000 &&
        row.unlockTime <= now + 5_000) fresh.push(row);
  }
  return { baseline: { scope, observedAt: now, startedAt, seen }, fresh };
}
