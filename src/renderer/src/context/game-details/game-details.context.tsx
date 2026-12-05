import { createContext, useCallback, useEffect, useRef, useState } from "react";

import { setHeaderTitle } from "@renderer/features";
import { levelDBService } from "@renderer/services/leveldb.service";
import { ensureArray } from "@renderer/helpers";
import { orderBy } from "lodash-es";
import {
  useAppDispatch,
  useAppSelector,
  useDownload,
  useFeature,
  useLibraryGamePresentation,
  useUserDetails,
} from "@renderer/hooks";

import type {
  DownloadSource,
  GameRepack,
  GameShop,
  GameStats,
  LibraryGame,
  ShopDetailsWithAssets,
  UserAchievement,
} from "@types";

import { useTranslation } from "react-i18next";
import { useLocation } from "react-router-dom";
import {
  GameDetailsContext,
  GameOptionsCategoryId,
} from "./game-details.context.types";
import {
  applyHosterAvailability,
  fetchHosterAvailability,
  filterDownloadableRepacks,
  getGameExecutableFilters,
  SteamContentDescriptor,
} from "@shared";

export const gameDetailsContext = createContext<GameDetailsContext>({
  game: null,
  downloadGame: null,
  presentation: null,
  catalogueGame: { shop: "steam", objectId: "" },
  shopDetails: null,
  repacks: [],
  shop: "steam",
  gameTitle: "",
  isGameRunning: false,
  isLoading: false,
  objectId: undefined,
  showRepacksModal: false,
  showGameOptionsModal: false,
  gameOptionsInitialCategory: "general",
  stats: null,
  achievements: null,
  achievementsRefreshing: false,
  achievementsRefreshFailed: false,
  accountAchievements: false,
  refreshAchievements: async () => false,
  hasNSFWContentBlocked: false,
  lastDownloadedOption: null,
  isTransferring: false,
  transferProgress: 0,
  selectGameExecutable: async () => null,
  updateGame: async () => {},
  refreshGameDetails: async () => {},
  setShowGameOptionsModal: () => {},
  setGameOptionsInitialCategory: () => {},
  setShowRepacksModal: () => {},
  setHasNSFWContentBlocked: () => {},
  cancelTransfer: () => {},
});

const { Provider } = gameDetailsContext;
export const { Consumer: GameDetailsContextConsumer } = gameDetailsContext;

export interface GameDetailsContextProps {
  children: React.ReactNode;
  objectId: string;
  gameTitle: string;
  shop: GameShop;
  syncHeaderTitle?: boolean;
  lockAchievementIdentity?: boolean;
}

export function GameDetailsContextProvider({
  children,
  objectId,
  gameTitle,
  shop,
  syncHeaderTitle = true,
  lockAchievementIdentity = false,
}: Readonly<GameDetailsContextProps>) {
  const [shopDetails, setShopDetails] = useState<ShopDetailsWithAssets | null>(
    null
  );
  const [achievementSnapshot, setAchievementSnapshot] = useState<{
    key: string;
    entries: UserAchievement[];
  } | null>(null);
  const [game, setGame] = useState<LibraryGame | null>(null);
  const [hasNSFWContentBlocked, setHasNSFWContentBlocked] = useState(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  const achievementUpdateCountRef = useRef(0);
  const [isTransferring, setIsTransferring] = useState(false);
  const [transferProgress, setTransferProgress] = useState(0);

  const [stats, setStats] = useState<GameStats | null>(null);

  const [isLoading, setIsLoading] = useState(true);
  const [isGameRunning, setIsGameRunning] = useState(false);
  const [showRepacksModal, setShowRepacksModal] = useState(false);
  const [showGameOptionsModal, setShowGameOptionsModal] = useState(false);
  const [gameOptionsInitialCategory, setGameOptionsInitialCategory] =
    useState<GameOptionsCategoryId>("general");
  const [repacks, setRepacks] = useState<GameRepack[]>([]);

  const { t, i18n } = useTranslation("game_details");
  const location = useLocation();

  const dispatch = useAppDispatch();

  const { lastPacket } = useDownload();
  const { userDetails } = useUserDetails();
  const userDetailsId = userDetails?.id;
  const { isFeatureEnabled, Feature } = useFeature();
  const multipartHosterDownloads = isFeatureEnabled(
    Feature.MultipartHosterDownloads
  );

  const userPreferences = useAppSelector(
    (state) => state.userPreferences.value
  );
  const presentation = useLibraryGamePresentation({ shop, objectId }, game);
  const downloadGame = presentation?.downloadGame ?? game;
  const operationalShop = presentation?.operationalGame.shop ?? shop;
  const operationalObjectId =
    presentation?.operationalGame.objectId ?? objectId;
  const catalogueShop =
    presentation?.catalogueGame.shop ?? game?.catalogueGame?.shop ?? shop;
  const catalogueObjectId =
    presentation?.catalogueGame.objectId ??
    game?.catalogueGame?.objectId ??
    objectId;
  const gameRequestId = useRef(0);
  const isNativeAccountGame = (record: LibraryGame | null | undefined) =>
    Boolean(record && ((record.shop === "custom" &&
      /^(?:ubi-owned-[a-f0-9]{32}|ubisoft-\d+)$/.test(record.objectId)) ||
      (!record.hasActiveSteamImport && !record.hasActiveEpicImport &&
      !record.epicInstallation && record.source !== "steam" && record.source !== "epic" &&
      (record.ubisoftAchievementObjectId || (record.ubisoftLauncherId && record.ubisoftInstallPath) || record.rockstarAchievementTitle))));
  const isUbisoftRoute = shop === "custom" &&
    /^(?:ubi-owned-[a-f0-9]{32}|ubisoft-\d+)$/.test(objectId);
  // A grouped catalogue entry may use Steam artwork while Play launches
  // a different, native installation. Follow the actual selected copy.
  const operationalRecord = presentation?.operationalGame;
  const routedRecord = presentation?.members.find(member => member.shop === shop && member.objectId === objectId);
  const nativeRecord = isNativeAccountGame(routedRecord) ? routedRecord :
    !lockAchievementIdentity && isNativeAccountGame(operationalRecord) ? operationalRecord :
    isNativeAccountGame(game) ? game : null;
  const isNativeAccountRoute = isUbisoftRoute || Boolean(nativeRecord);
  const achievementShop = lockAchievementIdentity || isUbisoftRoute ? shop :
    nativeRecord?.shop ?? presentation?.achievementGame?.shop ?? operationalShop;
  const achievementObjectId = lockAchievementIdentity || isUbisoftRoute ? objectId :
    nativeRecord?.objectId ?? presentation?.achievementGame?.objectId ?? operationalObjectId;
  const accountAchievements = isNativeAccountRoute || (achievementShop === "epic" && Boolean(userDetailsId));
  const achievementKey = JSON.stringify([
    shop,
    objectId,
    achievementShop,
    achievementObjectId,
    userDetails?.id,
    isNativeAccountRoute,
    game?.ubisoftAchievementObjectId,
    game?.rockstarAchievementTitle,
    i18n.language,
  ]);
  const achievements =
    achievementSnapshot?.key === achievementKey
      ? achievementSnapshot.entries
      : null;
  const setAchievements = useCallback(
    (entries: UserAchievement[]) =>
      setAchievementSnapshot({ key: achievementKey, entries }),
    [achievementKey]
  );
  const refreshIdentity = useRef(achievementKey);
  refreshIdentity.current = achievementKey;
  const pendingAchievementRefresh = useRef<{ key: string; promise: Promise<boolean> } | null>(null);
  const [refreshStatus, setRefreshStatus] = useState<{ key: string; pending: boolean; failed: boolean } | null>(null);
  const achievementsRefreshing = refreshStatus?.key === achievementKey && refreshStatus.pending;
  const achievementsRefreshFailed = refreshStatus?.key === achievementKey && refreshStatus.failed;

  const refreshAchievements = useCallback((force = true): Promise<boolean> => {
    const existing = pendingAchievementRefresh.current;
    if (existing?.key === achievementKey) return existing.promise;
    setRefreshStatus({ key: achievementKey, pending: true, failed: false });
    // Invalidate older catalogue responses. Only the current game/account may update the view.
    achievementUpdateCountRef.current += 1;
    const task = { key: achievementKey, promise: Promise.resolve(false) };
    pendingAchievementRefresh.current = task;
    const current = () => refreshIdentity.current === achievementKey && pendingAchievementRefresh.current === task;
    task.promise = Promise.resolve().then(async () => {
      try {
        const rows = await window.electron.getUnlockedAchievements(achievementObjectId, achievementShop, force !== false);
        if (!current()) return false;
        if (!Array.isArray(rows)) throw Error("Achievement data unavailable");
        achievementUpdateCountRef.current += 1;
        setAchievements(rows);
        setRefreshStatus({ key: achievementKey, pending: false, failed: false });
        return true;
      } catch {
        if (current()) {
          // A failed account request is not a confirmed zero, and may refer to a signed-out account.
          if (accountAchievements) setAchievementSnapshot(null);
          setRefreshStatus({ key: achievementKey, pending: false, failed: true });
        }
        return false;
      } finally {
        if (pendingAchievementRefresh.current === task) pendingAchievementRefresh.current = null;
      }
    });
    return task.promise;
  }, [achievementKey, achievementObjectId, achievementShop, accountAchievements, setAchievements]);

  useEffect(() => () => { pendingAchievementRefresh.current = null; }, []);

  useEffect(() => {
    if (accountAchievements) void refreshAchievements(!(isUbisoftRoute || game?.ubisoftAchievementObjectId));
  }, [accountAchievements, refreshAchievements, isUbisoftRoute, game?.ubisoftAchievementObjectId]);

  // Read only the active game page, with a second bounded retry after exit
  // to allow the store to upload the final progress. No polling during gameplay.
  const previousAchievementRun = useRef<{ key: string; running: boolean } | null>(null);
  useEffect(() => {
    const previous = previousAchievementRun.current;
    previousAchievementRun.current = { key: achievementKey, running: isGameRunning };
    if (!accountAchievements || previous?.key !== achievementKey || !previous.running || isGameRunning) return;
    const timers = [3000, 18000].map(delay => window.setTimeout(() => {
      if (refreshIdentity.current === achievementKey) void refreshAchievements();
    }, delay));
    return () => timers.forEach(timer => window.clearTimeout(timer));
  }, [achievementKey, accountAchievements, isGameRunning, refreshAchievements]);

  const pageSyncKey = useRef("");

  useEffect(() => {
    const members = presentation?.members ?? (game ? [game] : []);
    const eligible = isNativeAccountRoute ? [] : members.filter(
      (member) =>
        member.shop === "steam" ||
        (member.shop === "epic" && member.hasActiveEpicImport)
    );
    const key = JSON.stringify([
      userDetails?.id,
      shop,
      objectId,
      eligible.map((member) => `${member.shop}:${member.objectId}`).sort(),
    ]);
    if (pageSyncKey.current === key) return;
    pageSyncKey.current = key;
    for (const member of eligible) {
      if (member.shop === "epic")
        void window.electron
          .syncEpicGameOnGamePage?.(member.objectId)
          .catch(() => {});
      else
        void window.electron
          .syncSteamGameOnGamePage?.(member.objectId)
          .catch(() => {});
    }
  }, [presentation, game, shop, objectId, userDetails?.id, isNativeAccountRoute, achievementShop, achievementObjectId, setAchievements]);

  const updateGame = useCallback(async () => {
    const requestId = ++gameRequestId.current;
    return window.electron
      .getGameByObjectId(operationalShop, operationalObjectId)
      .then((result) => {
        if (requestId === gameRequestId.current) setGame(result);
      });
  }, [operationalShop, operationalObjectId]);

  const fetchGameDetails = useCallback(async () => {
    if (abortControllerRef.current) abortControllerRef.current.abort();
    const abortController = new AbortController();
    abortControllerRef.current = abortController;

    const shopDetailsPromise = window.electron
      .getGameShopDetails(catalogueObjectId, catalogueShop, i18n.language, {
        artworkIdentity: {
          shop: operationalShop,
          objectId: operationalObjectId,
        },
      })
      .then((result) => {
        if (abortController.signal.aborted) return;

        setShopDetails(result);

        if (
          result?.content_descriptors.ids.includes(
            SteamContentDescriptor.AdultOnlySexualContent
          ) &&
          !userPreferences?.disableNsfwAlert
        ) {
          setHasNSFWContentBlocked(true);
        }

        // The game page is usable once details arrive; optional artwork,
        // statistics and achievement requests do not gate the initial render.
        setIsLoading(false);

        if (!accountAchievements && userDetailsId && shop !== "custom") {
          const achievementUpdateCount = achievementUpdateCountRef.current;
          const isStaleAchievementResult = () =>
            abortController.signal.aborted ||
            achievementUpdateCount !== achievementUpdateCountRef.current;
          const useRetroAchievements =
            shop === "launchbox" &&
            Boolean(userPreferences?.retroAchievementsWebApiKey);

          if (useRetroAchievements) {
            globalThis.window.electron
              .getRetroAchievementsAchievements(
                objectId,
                shop,
                result?.retroAchievementsGameId ?? undefined
              )
              .then((achievements) => {
                if (isStaleAchievementResult()) return;
                setAchievements(achievements ?? []);
              })
              .catch(() => {
                if (!isStaleAchievementResult()) setAchievements([]);
              });
          } else {
            globalThis.window.electron
              .getUnlockedAchievements(achievementObjectId, achievementShop)
              .then((achievements) => {
                if (isStaleAchievementResult()) return;
                if (achievements) setAchievements(achievements);
              })
              .catch(() => {
                if (isUbisoftRoute && !isStaleAchievementResult())
                  setAchievements([]);
              });
          }
        }
      })
      .catch(() => {
        if (!abortController.signal.aborted) setIsLoading(false);
      });

    if (shop !== "custom") {
      void window.electron
        .getGameStats(catalogueObjectId, catalogueShop)
        .then((result) => {
          if (abortController.signal.aborted) return;
          setStats(result);
        })
        .catch(() => {
          if (abortController.signal.aborted) return;
          setStats(null);
        });
    }

    const assetsPromise = window.electron.getGameAssets(
      catalogueObjectId,
      catalogueShop,
      {
        artworkIdentity: {
          shop: operationalShop,
          objectId: operationalObjectId,
        },
      }
    );

    return Promise.all([shopDetailsPromise, assetsPromise])
      .then(([_, assets]) => {
        if (assets) {
          if (abortController.signal.aborted) return;
          setShopDetails((prev) => {
            if (!prev) return null;
            return {
              ...prev,
              assets,
            };
          });
        }
      })
      .catch(() => {
        // Keep already loaded local/remote data when an optional request fails.
      })
      .finally(() => {
        if (abortController.signal.aborted) return;
        setIsLoading(false);
      });
  }, [
    i18n.language,
    objectId,
    shop,
    catalogueShop,
    catalogueObjectId,
    operationalShop,
    operationalObjectId,
    achievementShop,
    achievementObjectId,
    setAchievements,
    userDetailsId,
    accountAchievements,
    isNativeAccountRoute,
    isUbisoftRoute,
    userPreferences?.disableNsfwAlert,
    userPreferences?.retroAchievementsWebApiKey,
  ]);

  useEffect(() => () => {
    abortControllerRef.current?.abort();
    gameRequestId.current += 1;
  }, []);

  const refreshGameDetails = useCallback(async () => {
    await Promise.all([updateGame(), fetchGameDetails()]);
  }, [fetchGameDetails, updateGame]);

  const isGameDownloading =
    lastPacket?.gameId === downloadGame?.id &&
    downloadGame?.download?.status === "active";

  useEffect(() => {
    if (isGameDownloading || (game?.id && lastPacket?.gameId === game.id)) {
      updateGame();
    }
  }, [updateGame, isGameDownloading, game?.id, lastPacket?.gameId]);

  // Listen for transfer events
  useEffect(() => {
    const onTransferProgress = (
      _: unknown,
      shop: string,
      objectId: string,
      progress: number
    ) => {
      if (shop === game?.shop && objectId === game?.objectId) {
        setIsTransferring(progress >= 0 && progress < 1);
        setTransferProgress(progress);
      }
    };

    const onTransferComplete = (_: unknown, shop: string, objectId: string) => {
      if (shop === game?.shop && objectId === game?.objectId) {
        setIsTransferring(false);
        setTransferProgress(0);
        updateGame();
      }
    };

    const onTransferCancelled = (
      _: unknown,
      shop: string,
      objectId: string
    ) => {
      if (shop === game?.shop && objectId === game?.objectId) {
        setIsTransferring(false);
        setTransferProgress(0);
      }
    };

    const onTransferError = (_: unknown, shop: string, objectId: string) => {
      if (shop === game?.shop && objectId === game?.objectId) {
        setIsTransferring(false);
        setTransferProgress(0);
      }
    };

    window.electron.on("on-game-transfer-progress", onTransferProgress);
    window.electron.on("on-game-transfer-complete", onTransferComplete);
    window.electron.on("on-game-transfer-cancelled", onTransferCancelled);
    window.electron.on("on-game-transfer-error", onTransferError);

    return () => {
      window.electron.off("on-game-transfer-progress", onTransferProgress);
      window.electron.off("on-game-transfer-complete", onTransferComplete);
      window.electron.off("on-game-transfer-cancelled", onTransferCancelled);
      window.electron.off("on-game-transfer-error", onTransferError);
    };
  }, [game]);

  // Reset only on actual navigation. A library sync or metadata identity update
  // must not replace the visible page with its full loading skeleton.
  useEffect(() => {
    abortControllerRef.current?.abort();
    gameRequestId.current += 1;
    setShopDetails(null);
    setGame(null);
    setIsLoading(true);
    setIsGameRunning(false);
    setAchievementSnapshot(null);
    setGameOptionsInitialCategory("general");
  }, [objectId, shop]);

  useEffect(() => {
    if (syncHeaderTitle) dispatch(setHeaderTitle(gameTitle));
  }, [gameTitle, syncHeaderTitle, dispatch]);

  useEffect(() => {
    refreshGameDetails().catch(() => {});
  }, [objectId, shop, refreshGameDetails]);

  useEffect(() => {
    const state =
      (location && (location.state as Record<string, unknown>)) || {};
    if (state.openRepacks) {
      setShowRepacksModal(true);
      try {
        window.history.replaceState({}, document.title, location.pathname);
      } catch (e) {
        console.error(e);
      }
    }
  }, [location]);

  useEffect(() => {
    const title = presentation?.title ?? game?.title;
    if (syncHeaderTitle && title) {
      dispatch(setHeaderTitle(title));
    }
  }, [presentation?.title, game?.title, syncHeaderTitle, dispatch]);

  useEffect(() => {
    const unsubscribe = window.electron.onGamesRunning((gamesIds) => {
      const updatedIsGameRunning =
        !!game?.id && gamesIds.some((gameRunning) => gameRunning.id == game.id);

      if (isGameRunning != updatedIsGameRunning) {
        updateGame();
      }

      setIsGameRunning(updatedIsGameRunning);
    });

    return () => {
      unsubscribe();
    };
  }, [game?.id, isGameRunning, updateGame]);

  useEffect(() => {
    const unsubscribe = window.electron.onLibraryBatchComplete(() => {
      refreshGameDetails().catch(() => {});
      if (accountAchievements && !isGameRunning) void refreshAchievements(!(isUbisoftRoute || game?.ubisoftAchievementObjectId));
    });

    return () => {
      unsubscribe();
    };
  }, [refreshGameDetails, accountAchievements, isGameRunning, refreshAchievements, isUbisoftRoute, game?.ubisoftAchievementObjectId]);

  useEffect(() => {
    const handler = (ev: Event) => {
      try {
        const detail = (ev as CustomEvent).detail || {};
        if (
          detail.objectId &&
          (detail.objectId === objectId ||
            (detail.objectId === operationalObjectId &&
              (!detail.shop || detail.shop === operationalShop)))
        ) {
          setShowRepacksModal(true);
        }
      } catch (e) {
        void e;
      }
    };

    window.addEventListener("hydra:openRepacks", handler as EventListener);

    return () => {
      window.removeEventListener("hydra:openRepacks", handler as EventListener);
    };
  }, [objectId, operationalObjectId, operationalShop]);

  useEffect(() => {
    const handler = (ev: Event) => {
      try {
        const detail = (ev as CustomEvent).detail || {};
        if (
          detail.objectId &&
          (detail.objectId === objectId ||
            (detail.objectId === operationalObjectId &&
              (!detail.shop || detail.shop === operationalShop)))
        ) {
          setGameOptionsInitialCategory("general");
          setShowGameOptionsModal(true);
        }
      } catch (e) {
        void e;
      }
    };

    window.addEventListener("hydra:openGameOptions", handler as EventListener);

    return () => {
      window.removeEventListener(
        "hydra:openGameOptions",
        handler as EventListener
      );
    };
  }, [objectId, operationalObjectId, operationalShop]);

  useEffect(() => {
    const state =
      (location && (location.state as Record<string, unknown>)) || {};
    if (state.openGameOptions) {
      setGameOptionsInitialCategory("general");
      setShowGameOptionsModal(true);

      try {
        window.history.replaceState({}, document.title, location.pathname);
      } catch (_e) {
        void _e;
      }
    }
  }, [location]);

  useEffect(() => {
    if (!accountAchievements || typeof window.electron.onAccountAchievements !== "function") return;
    return window.electron.onAccountAchievements(achievementObjectId, achievementShop, rows => {
      achievementUpdateCountRef.current += 1;
      setAchievements(rows);
      setRefreshStatus({ key: achievementKey, pending: false, failed: false });
    });
  }, [accountAchievements, achievementObjectId, achievementShop, achievementKey, setAchievements]);

  useEffect(() => {
    if (isNativeAccountRoute) return;
    const members =
      presentation?.availableShops.includes("steam") &&
      presentation.availableShops.includes("epic")
        ? presentation.members.filter(
            (member) => member.shop === "steam" || member.shop === "epic"
          )
        : [{ objectId: achievementObjectId, shop: achievementShop }];
    const unsubscribe = members.map((member) =>
      window.electron.onUpdateAchievements(
        member.objectId,
        member.shop,
        (achievements) => {
          if (!userDetails) return;
          if (
            (member.objectId !== achievementObjectId ||
              member.shop !== achievementShop) &&
            !achievements.some(
              (achievement) => achievement.canonicalAchievementId
            )
          )
            return;
          achievementUpdateCountRef.current += 1;
          setAchievements(achievements);
        }
      )
    );

    return () => {
      unsubscribe.forEach((stop) => stop());
    };
  }, [
    achievementObjectId,
    achievementShop,
    userDetails,
    presentation,
    setAchievements,
    isNativeAccountRoute,
  ]);

  useEffect(() => {
    if (shop === "custom") return;

    let cancelled = false;

    const fetchDownloadSources = async () => {
      try {
        const sourcesRaw = (await levelDBService.values(
          "downloadSources"
        )) as DownloadSource[];
        const sources = orderBy(sourcesRaw, "createdAt", "desc");

        const params = {
          take: 100,
          skip: 0,
          downloadSourceIds: sources.map((source) => source.id),
        };

        const downloads = await window.electron.hydraApi.get<GameRepack[]>(
          `/games/${catalogueShop}/${catalogueObjectId}/download-sources`,
          {
            params,
            needsAuth: false,
          }
        );

        if (cancelled) return;

        const downloadOptions = filterDownloadableRepacks(
          ensureArray<GameRepack>(
            downloads,
            `/games/${catalogueShop}/${catalogueObjectId}/download-sources`
          ),
          multipartHosterDownloads
        );

        setRepacks(downloadOptions);

        const results = await fetchHosterAvailability(
          downloadOptions,
          (url, data) =>
            window.electron.hydraApi.post(url, { data, needsAuth: false })
        );

        if (cancelled || results.length === 0) return;

        setRepacks(applyHosterAvailability(downloadOptions, results));
      } catch (error) {
        console.error("Failed to fetch download sources:", error);
      }
    };

    fetchDownloadSources();

    return () => {
      cancelled = true;
    };
  }, [shop, catalogueShop, catalogueObjectId, multipartHosterDownloads]);

  const getDownloadsPath = async () => {
    if (userPreferences?.downloadsPath) return userPreferences.downloadsPath;
    return window.electron.getDefaultDownloadsPath();
  };

  const selectGameExecutable = async () => {
    const downloadsPath = await getDownloadsPath();

    const filters = getGameExecutableFilters(
      globalThis.window.electron.platform,
      {
        executable: t("game_executable"),
        allFiles: t("all_files"),
      }
    );

    const { filePaths } = await window.electron.showOpenDialog({
      properties: ["openFile"],
      defaultPath: downloadsPath,
      filters,
    });

    return filePaths?.[0] ?? null;
  };

  // Handlers for cancel
  const cancelTransfer = () => {
    void window.electron
      .cancelGameTransfer?.(operationalShop, operationalObjectId)
      .catch((error) => {
        console.error("Failed to cancel game transfer:", error);
      });
    setIsTransferring(false);
    setTransferProgress(0);
  };

  return (
    <Provider
      value={{
        game,
        downloadGame,
        presentation: presentation ?? null,
        catalogueGame: { shop: catalogueShop, objectId: catalogueObjectId },
        shopDetails,
        shop: lockAchievementIdentity ? achievementShop : operationalShop,
        repacks,
        gameTitle: presentation?.title ?? shopDetails?.name ?? gameTitle,
        isGameRunning,
        isLoading,
        objectId: lockAchievementIdentity
          ? achievementObjectId
          : operationalObjectId,
        showGameOptionsModal,
        gameOptionsInitialCategory,
        showRepacksModal,
        stats,
        achievements,
        achievementsRefreshing,
        achievementsRefreshFailed,
        accountAchievements,
        achievementIdentity: { shop: achievementShop, objectId: achievementObjectId },
        refreshAchievements,
        hasNSFWContentBlocked,
        lastDownloadedOption: null,
        isTransferring,
        transferProgress,
        setHasNSFWContentBlocked,
        selectGameExecutable,
        updateGame,
        refreshGameDetails,
        setShowRepacksModal,
        setShowGameOptionsModal,
        setGameOptionsInitialCategory,
        cancelTransfer,
      }}
    >
      {children}
    </Provider>
  );
}
