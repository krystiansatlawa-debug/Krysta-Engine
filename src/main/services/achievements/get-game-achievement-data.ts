import { achievementSyncCoordinator } from "./achievement-sync-coordinator";
import { HydraApi } from "../hydra-api";
import type { HydraApiOptions } from "../hydra-api";
import type { GameShop, SteamAchievement } from "@types";
import { UserNotLoggedInError } from "@shared";
import { logger } from "../logger";
import { db, levelKeys } from "@main/level";
import { AchievementMemoryStore } from "./achievement-memory-store";

export const getGameAchievementData = async (
  objectId: string,
  shop: GameShop,
  useCachedData: boolean,
  current?: () => boolean,
  requestOptions?: Pick<HydraApiOptions, "signal" | "timeout">
) => {
  const context = HydraApi.getAuthContext();
  const valid =
    current ??
    achievementSyncCoordinator.captureCurrent(
      levelKeys.game(shop, objectId),
      () =>
        context
          ? HydraApi.isAuthContextCurrent(context)
          : HydraApi.getAuthContext() === null
    );

  if (shop === "custom") {
    return [];
  }

  const cachedAchievements = AchievementMemoryStore.get(shop, objectId);

  const language = await db
    .get<string, string>(levelKeys.language, {
      valueEncoding: "utf8",
    })
    .catch(() => undefined)
    .then((language) => /^pl(?:[-_]|$)/i.test(language ?? "") ? "pl" : language || "en");

  if (!valid()) return [];

  if (
    useCachedData &&
    cachedAchievements?.achievements &&
    cachedAchievements.language === language
  ) {
    return cachedAchievements.achievements;
  }

  // Catalogue definitions are public metadata, separate from unlock state.
  // Cache only the exact game and language in Krysta's own database.
  type DefinitionBackup = { savedAt: number; achievements: SteamAchievement[] };
  const definitionKey = shop === "steam" && /^\d+$/.test(objectId)
    ? "krysta:achievement-definitions-v1:" + JSON.stringify([context?.environment ?? null, shop, objectId, language])
    : null;
  const disk = definitionKey
    ? await db.get<string, DefinitionBackup>(definitionKey, { valueEncoding: "json" }).catch(() => undefined)
    : undefined;
  const diskDefinitions = Array.isArray(disk?.achievements) ? disk.achievements : [];
  if (!valid()) return [];
  const fallbackDefinitions = cachedAchievements?.language === language && cachedAchievements.achievements.length
    ? cachedAchievements.achievements : diskDefinitions;
  if (useCachedData && diskDefinitions.length && (disk?.savedAt ?? 0) + 24 * 60 * 60_000 > Date.now()) {
    AchievementMemoryStore.set(shop, objectId, {
      achievements: diskDefinitions,
      unlockedAchievements: AchievementMemoryStore.get(shop, objectId)?.unlockedAchievements ?? [],
      language,
    });
    return diskDefinitions;
  }

  return HydraApi.getResponse<SteamAchievement[]>(
    `/games/${shop}/${objectId}/achievements`,
    { language },
    {
      ...requestOptions,
      ifNoneMatch:
        cachedAchievements?.language === language
          ? cachedAchievements.catalogueValidator
          : undefined,
      validateStatus: (status) =>
        (status >= 200 && status < 300) || status === 304,
    }
  )
    .then(async (response) => {
      if (!valid()) return [];
      if (response.status === 304) {
        return fallbackDefinitions;
      }

      const achievements =
        response.data.length > 0 || shop === "epic"
          ? response.data
          : fallbackDefinitions;

      AchievementMemoryStore.set(shop, objectId, {
        unlockedAchievements:
          AchievementMemoryStore.get(shop, objectId)?.unlockedAchievements ??
          [],
        achievements,
        language,
        catalogueValidator:
          typeof response.headers.etag === "string"
            ? response.headers.etag
            : undefined,
      });

      if (definitionKey && response.data.length > 0 && valid()) {
        await db.put(definitionKey, { savedAt: Date.now(), achievements: response.data }, { valueEncoding: "json" })
          .catch(() => undefined);
      }
      return valid() ? achievements : [];
    })
    .catch((err) => {
      if (err instanceof UserNotLoggedInError) {
        throw err;
      }

      logger.error("Failed to get game achievements for", objectId, err);

      return valid() ? fallbackDefinitions : [];
    });
};
