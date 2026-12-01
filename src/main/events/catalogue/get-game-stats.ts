import type { GameShop, GameStats } from "@types";
import { registerEvent } from "../register-event";
import { HydraApi } from "@main/services";
import { gamesStatsCacheSublevel, levelKeys } from "@main/level";
import { createCatalogueRefreshCache } from "@main/services/catalogue-refresh-cache";

const statRequests = createCatalogueRefreshCache<GameStats>();

const LOCAL_CACHE_EXPIRATION = 1000 * 60 * 30; // 30 minutes

const getGameStats = async (
  _event: Electron.IpcMainInvokeEvent,
  objectId: string,
  shop: GameShop
) => {
  if (shop === "custom") {
    return null;
  }

  const cachedStats = await gamesStatsCacheSublevel.get(
    levelKeys.game(shop, objectId)
  );

  if (
    cachedStats &&
    cachedStats.updatedAt + LOCAL_CACHE_EXPIRATION > Date.now()
  ) {
    return cachedStats;
  }

  return statRequests.run(levelKeys.game(shop, objectId), () => HydraApi.get<GameStats>(`/games/${shop}/${objectId}/stats`, null, {
    needsAuth: false,
  }).then(async (data) => {
    await gamesStatsCacheSublevel.put(levelKeys.game(shop, objectId), {
      ...data,
      updatedAt: Date.now(),
    });

    return data;
  })).catch(error => {
    if (cachedStats) return cachedStats;
    throw error;
  });
};

registerEvent("getGameStats", getGameStats);
