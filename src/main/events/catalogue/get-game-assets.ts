import type { GameAssetsOptions, GameShop, ShopAssets } from "@types";
import { registerEvent } from "../register-event";
import { HydraApi } from "@main/services";
import {
  gamesArtworkSelectionSublevel,
  gamesShopAssetsSublevel,
  levelKeys,
} from "@main/level";
import { composeAssetsWithArtwork } from "@shared";
import { resolveEpicDefaultArtwork } from "@main/services/game-artwork";
import { createCatalogueRefreshCache } from "@main/services/catalogue-refresh-cache";

const assetRequests = createCatalogueRefreshCache<ShopAssets | null>();

const LOCAL_CACHE_EXPIRATION = 1000 * 60 * 60 * 8; // 8 hours

const applyArtworkSelection = async <T extends ShopAssets | null>(
  gameKey: string,
  assets: T
): Promise<T> => {
  if (!assets) return assets;

  const selection = await gamesArtworkSelectionSublevel.get(gameKey);

  return composeAssetsWithArtwork(assets, selection);
};

const readGameAssets = async (
  objectId: string,
  shop: GameShop,
  options?: GameAssetsOptions
) => {
  if (shop === "custom") {
    return null;
  }

  const gameKey = levelKeys.game(shop, objectId);
  const artworkIdentity = options?.artworkIdentity ?? { shop, objectId };
  const artworkKey = levelKeys.game(
    artworkIdentity.shop,
    artworkIdentity.objectId
  );
  const cachedAssets = await gamesShopAssetsSublevel.get(gameKey);

  if (options?.cacheOnly) {
    return cachedAssets
      ? applyArtworkSelection(artworkKey, cachedAssets)
      : null;
  }

  if (
    !options?.forceFresh &&
    cachedAssets &&
    cachedAssets.updatedAt + LOCAL_CACHE_EXPIRATION > Date.now()
  ) {
    if (shop !== "epic") return applyArtworkSelection(artworkKey, cachedAssets);
    const resolved = await resolveEpicDefaultArtwork(
      cachedAssets,
      cachedAssets
    );
    await gamesShopAssetsSublevel.put(gameKey, {
      ...resolved,
      updatedAt: cachedAssets.updatedAt,
    });
    return applyArtworkSelection(artworkKey, resolved);
  }

  return HydraApi.get<ShopAssets | null>(
    `/games/${shop}/${objectId}/assets`,
    null,
    {
      needsAuth: false,
    }
  ).then(async (assets) => {
    if (!assets) return null;
    if (shop === "epic")
      assets = await resolveEpicDefaultArtwork(
        assets,
        options?.forceFresh ? null : cachedAssets
      );

    const shouldPreserveTitle =
      !options?.forceFresh &&
      cachedAssets?.title &&
      cachedAssets.title !== assets.title;

    await gamesShopAssetsSublevel.put(gameKey, {
      ...assets,
      title: shouldPreserveTitle ? cachedAssets.title : assets.title,
      updatedAt: Date.now(),
    });

    return applyArtworkSelection(artworkKey, assets);
  }).catch(error => {
    if (!options?.forceFresh && cachedAssets) return applyArtworkSelection(artworkKey, cachedAssets);
    throw error;
  });
};

export const getGameAssets = async (
  objectId: string,
  shop: GameShop,
  options?: GameAssetsOptions
): Promise<ShopAssets | null> => {
  // Cache-only reads and explicit refreshes must not join ordinary requests.
  // Artwork overrides are specific to the operational library entry.
  const key = JSON.stringify([shop, objectId, options?.artworkIdentity?.shop ?? shop,
    options?.artworkIdentity?.objectId ?? objectId, !!options?.cacheOnly, !!options?.forceFresh]);
  return assetRequests.run(key, () => readGameAssets(objectId, shop, options));
};

const getGameAssetsEvent = async (
  _event: Electron.IpcMainInvokeEvent,
  objectId: string,
  shop: GameShop,
  options?: GameAssetsOptions
) => getGameAssets(objectId, shop, options);

registerEvent("getGameAssets", getGameAssetsEvent);
