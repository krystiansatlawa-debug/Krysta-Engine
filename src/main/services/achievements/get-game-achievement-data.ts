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

  // Hydra's backend keeps ISO language codes. Official Steam text is read
  // separately for the foreground display, without changing sync identifiers.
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
        return cachedAchievements?.achievements ?? [];
      }

      if (!Array.isArray(response.data)) throw Error("Invalid achievement catalogue");
      const achievements =
        response.data.length > 0 || shop === "epic"
          ? response.data
          : (cachedAchievements?.language === language ? cachedAchievements.achievements ?? [] : []);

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

      return achievements;
    })
    .catch((err) => {
      if (err instanceof UserNotLoggedInError) {
        throw err;
      }

      logger.error("Failed to get game achievements for", objectId, err);

      return cachedAchievements?.language === language ? cachedAchievements.achievements ?? [] : [];
    });
};
