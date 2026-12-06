import { HydraApi } from "@main/services/hydra-api";
import type { AccountObserver } from "@main/services/achievements/account-achievement-baseline";
import {
  achievementSyncCoordinator,
  AchievementSyncCancelledError,
} from "@main/services/achievements/achievement-sync-coordinator";
import type { GameShop, SteamAchievement, UserAchievement, UserPreferences } from "@types";
import { registerEvent } from "../register-event";
import { getGameAchievementData } from "@main/services/achievements/get-game-achievement-data";
import { db, gamesSublevel, levelKeys } from "@main/level";
import { AchievementWatcherManager } from "@main/services/achievements/achievement-watcher-manager";
import { AchievementMemoryStore } from "@main/services/achievements/achievement-memory-store";
import { UnlockedAchievementsCache } from "@main/services/achievements/unlocked-achievements-cache";
import { CombinedAchievementsRequests } from "@main/services/achievements/combined-achievements-requests";
import { AchievementSouvenirStore } from "@main/services/achievements/achievement-souvenir-store";
import { fetchRemoteUserGameAchievements } from "@main/services/achievements/get-achievement-souvenirs";
import { mergeUnlockedAchievementLists } from "@main/services/achievements/merge-unlocked-achievements";
import {
  createCombinedDefinitionLookup,
  presentCombinedAchievements,
  type CombinedAchievements,
} from "@main/services/achievements/combined-achievement-presentation";

const COMBINED_ACHIEVEMENTS_TIMEOUT_MS = 5_000;

const officialPolishSteamCatalogue = async (appId: string, catalogue: SteamAchievement[], locale: string) => {
  if (!/^pl(?:[-_]|$)/i.test(locale) || !catalogue.length) return catalogue;
  const { officialPolishSteamCatalogue: localize } = await import("@main/services/achievements/steam-polish-catalogue");
  return localize(appId, catalogue, locale);
};

const nativeAccountRecord = async (shop: GameShop, objectId: string) => {
  if (shop !== "steam" && shop !== "custom") return undefined;
  const game = await gamesSublevel?.get(levelKeys.game(shop, objectId)).catch(() => undefined);
  if (!game || game.isDeleted || game.hasActiveSteamImport || game.hasActiveEpicImport ||
      game.epicInstallation || game.source === "steam" || game.source === "epic") return undefined;
  if (!game.ubisoftAchievementObjectId && game.ubisoftLauncherId && game.ubisoftInstallPath) {
    // An installed Ubisoft copy can retain a Steam catalogue key for artwork.
    // Resolve only the unique owned Ubisoft record with the same launcher ID.
    const matches = (await gamesSublevel.iterator().all()).filter(([, candidate]) =>
      !candidate.isDeleted && candidate.shop === "custom" &&
      /^ubi-owned-[a-f0-9]{32}$/.test(candidate.objectId) &&
      candidate.ubisoftLauncherId === game.ubisoftLauncherId);
    if (matches.length === 1) return { ...game, ubisoftAchievementObjectId: matches[0][1].objectId };
  }
  return game;
};

const indexByUpperCaseName = <T extends { name: string }>(items: T[]) => {
  const byName = new Map<string, T>();
  for (const item of items) {
    const key = item.name.toUpperCase();
    if (!byName.has(key)) byName.set(key, item);
  }
  return byName;
};

const captureAchievementView = (shop: GameShop, objectId: string) => {
  const context = HydraApi.getAuthContext();
  return achievementSyncCoordinator.captureCurrent(
    levelKeys.game(shop, objectId),
    () =>
      context
        ? HydraApi.isAuthContextCurrent(context)
        : HydraApi.getAuthContext() === null
  );
};

export const getUnlockedAchievements = async (
  objectId: string,
  shop: GameShop,
  useCachedData: boolean,
  current?: () => boolean,
  observeAccount?: AccountObserver
): Promise<UserAchievement[]> => {
  const valid = current ?? captureAchievementView(shop, objectId);
  const assertCurrent = () => {
    if (!valid()) throw new AchievementSyncCancelledError();
  };

  // Ubisoft achievements are read from the connected Ubisoft account and
  // projected into Krysta's normal achievements view. This must never write
  // Ubisoft unlocks into Hydra, Steam or Epic achievement state.
  if (
    shop === "custom" &&
    /^(?:ubi-owned-[a-f0-9]{32}|ubisoft-\d+)$/.test(objectId)
  ) {
    const [{ getUbisoftAchievementsForLibrary }, { presentUbisoftAchievements }] =
      await Promise.all([
        import("../krysta-ubisoft-account"),
        import("@main/services/achievements/ubisoft-achievement-presentation"),
      ]);
    const snapshot = await getUbisoftAchievementsForLibrary(
      objectId,
      !useCachedData,
      observeAccount
    );
    assertCurrent();
    return presentUbisoftAchievements(snapshot.items);
  }

  if (shop === "epic") {
    const game = await gamesSublevel?.get(levelKeys.game(shop, objectId)).catch(() => undefined);
    assertCurrent();
    if (game?.hasActiveEpicImport && !game.isDeleted) {
      const [{ readEpicAccountGameAchievements }, { presentEpicAccountAchievements }] = await Promise.all([
        import("@main/services/epic"),
        import("@main/services/epic/account-achievement-presentation"),
      ]);
      const [snapshot, catalogue] = await Promise.all([
        readEpicAccountGameAchievements(objectId),
        getGameAchievementData(objectId, shop, observeAccount ? true : useCachedData, valid, { timeout: 10000 }),
      ]);
      assertCurrent();
      if (!snapshot.current()) throw new AchievementSyncCancelledError();
      observeAccount?.({ scope: snapshot.scope, current: snapshot.current });
      try {
        return presentEpicAccountAchievements(catalogue, snapshot.achievements, objectId);
      } catch {
        // Old cached definitions may lack Epic's set-scoped identifiers.
        // Refresh the catalogue once, without re-reading the account's awards.
        const refreshed = await getGameAchievementData(objectId, shop, false, valid, { timeout: 10000 });
        assertCurrent();
        if (!snapshot.current()) throw new AchievementSyncCancelledError();
        return presentEpicAccountAchievements(refreshed, snapshot.achievements, objectId);
      }
    }
  }

  const nativeGame = await nativeAccountRecord(shop, objectId);
  if (nativeGame?.ubisoftAchievementObjectId) {
    const [{ getUbisoftAchievementsForLibrary }, { presentUbisoftAchievements }] = await Promise.all([
      import("../krysta-ubisoft-account"),
      import("@main/services/achievements/ubisoft-achievement-presentation"),
    ]);
    const snapshot = await getUbisoftAchievementsForLibrary(nativeGame.ubisoftAchievementObjectId, !useCachedData, observeAccount);
    assertCurrent();
    return presentUbisoftAchievements(snapshot.items);
  }
  if (nativeGame?.ubisoftLauncherId && nativeGame.ubisoftInstallPath) {
    throw Error("Synchronize the Ubisoft account library to identify this installation");
  }
  if (nativeGame?.rockstarAchievementTitle && nativeGame.rockstarCatalogueId) {
    const [{ readRockstarAccountAwards }, { rockstarAchievementTitles }, { presentNativeRockstarAchievements }] = await Promise.all([
      import("@main/services/rockstar-account-achievements"),
      import("@main/services/achievements/rockstar-achievement-client"),
      import("@main/services/achievements/rockstar-native-presentation"),
    ]);
    const title = nativeGame.rockstarAchievementTitle;
    if (!Object.hasOwn(rockstarAchievementTitles, title)) throw Error("Unsupported Rockstar achievement title");
    const [snapshot, catalogue] = await Promise.all([
      readRockstarAccountAwards(title as keyof typeof rockstarAchievementTitles, observeAccount),
      getGameAchievementData(nativeGame.rockstarCatalogueId, "steam", true, valid, { timeout: 10000 }),
    ]);
    const locale = await db.get<string, string>(levelKeys.language, { valueEncoding: "utf8" }).catch(() => undefined);
    const displayCatalogue = observeAccount ? catalogue : await officialPolishSteamCatalogue(nativeGame.rockstarCatalogueId, catalogue, locale || "en");
    assertCurrent();
    const rows = await presentNativeRockstarAchievements(displayCatalogue, snapshot.awards, async () => {
      assertCurrent();
      const english = await HydraApi.get<SteamAchievement[]>(
        `/games/steam/${nativeGame.rockstarCatalogueId}/achievements`,
        { language: "en" },
        { timeout: 10000 }
      );
      assertCurrent();
      return Array.isArray(english) ? english : [];
    });
    assertCurrent();
    return rows;
  }

  const userPreferences = await db.get<string, UserPreferences | null>(
    levelKeys.userPreferences,
    {
      valueEncoding: "json",
    }
  );

  const storedLanguage = await db.get<string, string>(levelKeys.language, { valueEncoding: "utf8" }).catch(() => undefined);
  const preferredLanguage = storedLanguage || userPreferences?.language || "en";
  const achievementLanguage = /^pl(?:[-_]|$)/i.test(preferredLanguage) ? "pl" : preferredLanguage;

  assertCurrent();

  const sourceDefinitions = await getGameAchievementData(
    objectId,
    shop,
    useCachedData,
    valid
  );
  assertCurrent();
  // Localized display is independent of the platform's unlock/sync state.
  const achievementsData = shop === "steam" && !observeAccount
    ? await officialPolishSteamCatalogue(objectId, sourceDefinitions, achievementLanguage)
    : sourceDefinitions;

  assertCurrent();

  if (!useCachedData) AchievementSouvenirStore.invalidate(shop, objectId);

  const remote = await fetchRemoteUserGameAchievements(
    objectId,
    shop,
    achievementLanguage
  ).catch(() => ({
    unavailable: true,
    souvenirs: new Map<string, string>(),
    unlocked: [],
    achievements: [],
  }));

  assertCurrent();

  AchievementSouvenirStore.set(shop, objectId, remote.souvenirs);

  const unlockedAchievements =
    shop === "epic" && !("unavailable" in remote)
      ? remote.unlocked
      : mergeUnlockedAchievementLists(
          remote.unlocked,
          AchievementMemoryStore.get(shop, objectId)?.unlockedAchievements ?? []
        );

  const stored = AchievementMemoryStore.get(shop, objectId);
  if (stored) {
    AchievementMemoryStore.set(shop, objectId, {
      ...stored,
      unlockedAchievements,
    });
  }

  // A private Drive backup augments the display, not the live source state.
  const restored = shop === "steam" && !observeAccount
    ? await import("@main/services/achievements/cloud-achievement-restore").then(m=>m.readRestoredAchievements(objectId,valid)).catch(()=>[])
    : [];
  assertCurrent();
  const displayUnlocks = mergeUnlockedAchievementLists(unlockedAchievements, restored);

  let catalogueAchievements =
    achievementsData.length > 0
      ? achievementsData
      : remote.achievements.map((achievement) => ({
          name: achievement.name,
          displayName: achievement.displayName || achievement.name,
          description: achievement.description,
          icon: achievement.icon || "",
          icongray: achievement.icongray || achievement.icon || "",
          hidden: Boolean(achievement.hidden),
        }));

  const souvenirs = remote.souvenirs;

  // Preserve the selected copy's catalogue/cache refresh and sync side effects.
  // The union is a display projection and must never replace that source state.
  if (shop === "steam" || shop === "epic") {
    const language = achievementLanguage;
    const combined = await CombinedAchievementsRequests.fetch(
      HydraApi.getAuthContext(),
      shop,
      objectId,
      language,
      () =>
        HydraApi.get<CombinedAchievements>(
          "/profile/achievements/combined",
          { shop, objectId, language },
          { timeout: COMBINED_ACHIEVEMENTS_TIMEOUT_MS }
        )
    );
    const includesRequestedCopy = combined?.achievements.some((achievement) =>
      achievement.variants.some(
        (variant) => variant.shop === shop && variant.objectId === objectId
      )
    );
    // An empty copy contributes no variants. Confirm its canonical membership
    // separately, without hiding any selected-source catalogue or local unlocks.
    const emptyCopyInGroup =
      !includesRequestedCopy &&
      combined?.canonicalId &&
      catalogueAchievements.length === 0 &&
      unlockedAchievements.length === 0 &&
      (
        await gamesSublevel
          .get(levelKeys.game(shop, objectId))
          .catch(() => undefined)
      )?.canonicalId === combined.canonicalId;
    assertCurrent();
    if (
      combined?.achievements.length &&
      (includesRequestedCopy || emptyCopyInGroup)
    ) {
      UnlockedAchievementsCache.recordCombinedMembers(
        shop,
        objectId,
        combined.achievements.flatMap((achievement) => achievement.variants)
      );
      return presentCombinedAchievements(
        combined,
        (sourceShop, sourceObjectId) =>
          sourceShop === shop && sourceObjectId === objectId
            ? displayUnlocks
            : AchievementMemoryStore.get(sourceShop, sourceObjectId)?.unlockedAchievements ?? [],
        createCombinedDefinitionLookup((sourceShop, sourceObjectId) =>
          sourceShop === shop && sourceObjectId === objectId
            ? achievementsData
            : (AchievementMemoryStore.get(sourceShop, sourceObjectId)?.language === language
                ? AchievementMemoryStore.get(sourceShop, sourceObjectId)?.achievements ?? []
                : [])
        )
      );
    }
  }

  // Catalogue definitions are display-only: never copy their unlocks, souvenirs or cache.
  if (shop === "epic" && achievementsData.length === 0) {
    const game = await gamesSublevel
      .get(levelKeys.game(shop, objectId))
      .catch(() => undefined);
    assertCurrent();
    const catalogue = game?.catalogueGame;
    if (catalogue?.shop === "steam") {
      const steamDefinitions = await getGameAchievementData(
        catalogue.objectId,
        catalogue.shop,
        true
      ).catch(() => []);
      assertCurrent();
      if (steamDefinitions.length > 0) catalogueAchievements = observeAccount ? steamDefinitions : await officialPolishSteamCatalogue(catalogue.objectId, steamDefinitions, achievementLanguage);
      assertCurrent();
    }
  }
  const unlockedByName = indexByUpperCaseName(displayUnlocks);
  const remoteByName = indexByUpperCaseName(remote.achievements);

  return catalogueAchievements
    .map((achievementData) => {
      const upperCaseName = achievementData.name.toUpperCase();
      const unlockedAchievementData = unlockedByName.get(upperCaseName);

      const icongray = achievementData.icongray.endsWith("/")
        ? achievementData.icon
        : achievementData.icongray;

      if (unlockedAchievementData) {
        const remoteAchievement = remoteByName.get(upperCaseName);

        return {
          ...achievementData,
          unlocked: true,
          unlockTime: unlockedAchievementData.unlockTime,
          source: remoteAchievement?.source,
          unlockedOn: remoteAchievement?.unlockedOn,
          imageUrl: souvenirs.get(upperCaseName) ?? null,
        };
      }

      return {
        ...achievementData,
        unlocked: false,
        unlockTime: null,
        icongray: icongray,
      };
    })
    .sort((a, b) => {
      if (a.unlocked && !b.unlocked) return -1;
      if (!a.unlocked && b.unlocked) return 1;
      if (a.unlocked && b.unlocked) {
        return b.unlockTime! - a.unlockTime!;
      }
      return Number(a.hidden) - Number(b.hidden);
    });
};

export const syncAndGetUnlockedAchievements = async (
  objectId: string,
  shop: GameShop
): Promise<UserAchievement[]> => {
  if (shop === "custom" && /^(?:ubi-owned-[a-f0-9]{32}|ubisoft-\d+)$/.test(objectId))
    return getUnlockedAchievements(objectId, shop, true);
  const native = await nativeAccountRecord(shop, objectId);
  if (native?.ubisoftAchievementObjectId || (native?.ubisoftLauncherId && native.ubisoftInstallPath))
    return getUnlockedAchievements(objectId, shop, true);
  if (native?.rockstarAchievementTitle)
    return getUnlockedAchievements(objectId, shop, false);
  return UnlockedAchievementsCache.load(
    shop,
    objectId,
    captureAchievementView(shop, objectId),
    () => AchievementWatcherManager.firstSyncWithRemoteIfNeeded(shop, objectId),
    () => getUnlockedAchievements(objectId, shop, false)
  );
};

const getUnlockedAchievementsEvent = async (
  _event: Electron.IpcMainInvokeEvent,
  objectId: string,
  shop: GameShop,
  force = false
): Promise<UserAchievement[]> => {
  if (force === true && shop === "custom" && /^(?:ubi-owned-[a-f0-9]{32}|ubisoft-\d+)$/.test(objectId))
    return getUnlockedAchievements(objectId, shop, false);
  if (force === true && shop === "epic") {
    UnlockedAchievementsCache.invalidate(shop, objectId);
    return getUnlockedAchievements(objectId, shop, false);
  }
  if (force === true && shop === "steam") {
    const native = await nativeAccountRecord(shop, objectId);
    if (native?.ubisoftAchievementObjectId || (native?.ubisoftLauncherId && native.ubisoftInstallPath) || native?.rockstarAchievementTitle)
      return getUnlockedAchievements(objectId, shop, false);
    UnlockedAchievementsCache.invalidate(shop, objectId);
    await AchievementWatcherManager.syncGameAchievementFiles(shop, objectId);
    UnlockedAchievementsCache.invalidate(shop, objectId);
    return getUnlockedAchievements(objectId, shop, false);
  }
  return syncAndGetUnlockedAchievements(objectId, shop);
};

registerEvent("getUnlockedAchievements", getUnlockedAchievementsEvent);
