import type { SteamAchievement, UserAchievement } from "@types";
import type { EpicSnapshotAchievement } from "../../../types/epic-integration.types";

const key = (set: string, id: string) => JSON.stringify([set, id]);

/** Epic's identifiers are set-scoped. Never infer unlocks by Steam names or catalogue order. */
export function presentEpicAccountAchievements(
  catalogue: readonly SteamAchievement[],
  awards: readonly EpicSnapshotAchievement[],
  objectId: string
): UserAchievement[] {
  const available = new Map(awards.map(a => [key(a.externalSetId, a.externalId), a]));
  const known = new Set<string>();
  const entries = catalogue.map((definition): UserAchievement => {
    const identity = definition.externalSetId && definition.externalId
      ? key(definition.externalSetId, definition.externalId) : null;
    if (!identity || known.has(identity)) throw Error("Epic catalogue identity unavailable or ambiguous");
    known.add(identity);
    const award = available.get(identity);
    return {
      ...definition, unlocked: !!award, unlockTime: award ? Date.parse(award.unlockTime) : null,
      ...(award ? { source: "epic" as const, sourceObjectId: objectId } : {}),
    };
  });
  if ([...available.keys()].some(id => !known.has(id)))
    throw Error("Epic unlocks could not be matched to the current catalogue");
  return entries.sort((a,b) => Number(b.unlocked) - Number(a.unlocked) || (b.unlockTime ?? 0) - (a.unlockTime ?? 0));
}
