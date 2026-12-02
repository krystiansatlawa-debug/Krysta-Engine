import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";

import type { GameRepack, GameShop, LibraryGame, Steam250Game } from "@types";

import { Button, ConfirmationModal } from "@renderer/components";
import { buildGameDetailsPath } from "@renderer/helpers";

import starsIconAnimated from "@renderer/assets/icons/stars-animated.gif";

import { useTranslation } from "react-i18next";
import { SkeletonTheme } from "react-loading-skeleton";
import { GameDetailsSkeleton } from "./game-details-skeleton";

import { GameDetailsContent } from "./game-details-content";
import {
  CloudSyncContextConsumer,
  CloudSyncContextProvider,
  GameDetailsContextConsumer,
  GameDetailsContextProvider,
} from "@renderer/context";
import { useDownload } from "@renderer/hooks";

import { Downloader, getDownloadersForUri, getRepackUriParts } from "@shared";

import { CloudSaveV2Provider } from "./cloud-save-v2";
import "./game-details.scss";
import "./hero.scss";

const GameOptionsModal = lazy(() => import("./modals/game-options-modal").then(m => ({ default: m.GameOptionsModal })));
const RepacksModal = lazy(() => import("./modals/repacks-modal").then(m => ({ default: m.RepacksModal })));
const CloudSyncFilesModal = lazy(() => import("./cloud-sync-files-modal/cloud-sync-files-modal").then(m => ({ default: m.CloudSyncFilesModal })));

/** Also repairs previously imported Krysta library entries when their game page is opened. */
function AutoDetectLaunchExecutable({
  game,
  updateGame,
}: {
  game: LibraryGame;
  updateGame: () => Promise<unknown> | void;
}) {
  const updateRef = useRef(updateGame);
  useEffect(() => {
    updateRef.current = updateGame;
  }, [updateGame]);
  useEffect(() => {
    if (
      window.electron.platform !== "win32" ||
      game.executablePath ||
      game.shop === "launchbox" ||
      game.hasActiveSteamImport ||
      game.hasActiveEpicImport ||
      game.source === "steam" ||
      game.source === "epic"
    )
      return;
    let active = true;
    void window.electron
      .krystaAutoLinkGameExecutable(game.shop, game.objectId)
      .then((file) => {
        if (active && file) void updateRef.current();
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [
    game.shop,
    game.objectId,
    Boolean(game.executablePath),
    game.hasActiveSteamImport,
    game.hasActiveEpicImport,
    game.source,
  ]);
  return null;
}

export default function GameDetails() {
  const [randomGame, setRandomGame] = useState<Steam250Game | null>(null);
  const [randomizerLocked, setRandomizerLocked] = useState(false);

  const { objectId, shop } = useParams();
  const [searchParams] = useSearchParams();

  const fromRandomizer = searchParams.get("fromRandomizer");
  const gameTitle = searchParams.get("title");

  const { startDownload, addGameToQueue } = useDownload();

  const { t } = useTranslation("game_details");

  const navigate = useNavigate();

  useEffect(() => {
    setRandomGame(null);
    if (!fromRandomizer) return;
    let active = true;
    void window.electron.getRandomGame().then((randomGame) => {
      if (active) setRandomGame(randomGame);
    }).catch(() => {});
    return () => { active = false; };
  }, [objectId, fromRandomizer]);

  const handleRandomizerClick = () => {
    if (randomGame) {
      navigate(
        buildGameDetailsPath(
          { ...randomGame, shop: "steam" },
          { fromRandomizer: "1" }
        )
      );

      setRandomizerLocked(true);

      const zero = performance.now();

      requestAnimationFrame(function animateLock(time) {
        if (time - zero <= 1000) {
          requestAnimationFrame(animateLock);
        } else {
          setRandomizerLocked(false);
        }
      });
    }
  };

  const selectRepackUri = (repack: GameRepack, downloader: Downloader) =>
    repack.uris.find((uri) => getDownloadersForUri(uri).includes(downloader))!;

  return (
    <GameDetailsContextProvider
      key={`${shop}:${objectId}`}
      gameTitle={gameTitle!}
      shop={shop! as GameShop}
      objectId={objectId!}
    >
      <GameDetailsContextConsumer>
        {({
          isLoading,
          game,
          downloadGame,
          gameTitle,
          shop,
          showRepacksModal,
          showGameOptionsModal,
          gameOptionsInitialCategory,
          hasNSFWContentBlocked,
          setHasNSFWContentBlocked,
          updateGame,
          setShowRepacksModal,
          setShowGameOptionsModal,
          setGameOptionsInitialCategory, // ADD THIS
        }) => {
          const handleStartDownload = async (
            repack: GameRepack,
            downloader: Downloader,
            downloadPath: string,
            automaticallyExtract: boolean,
            addToQueueOnly = false,
            fileIndices?: number[],
            selectedFilesSize?: number | null,
            automaticallyDeleteArchiveFiles = false,
            signal?: AbortSignal
          ) => {
            const uri = selectRepackUri(repack, downloader);
            const payload = {
              objectId: downloadGame?.objectId ?? game?.objectId ?? objectId!,
              title: gameTitle,
              downloader,
              shop: downloadGame?.shop ?? game?.shop ?? shop,
              downloadPath,
              uri,
              parts: getRepackUriParts(repack, uri),
              automaticallyExtract,
              automaticallyDeleteArchiveFiles,
              fileSize: repack.fileSize,
              optionMetadata: { id: repack.id, title: repack.title, source: repack.downloadSourceName },
              fileIndices,
              selectedFilesSize,
            };

            const response = addToQueueOnly
              ? await addGameToQueue(payload, signal)
              : await startDownload(payload, signal);

            if (response.ok) {
              await updateGame();
              setShowRepacksModal(false);
              setShowGameOptionsModal(false);
              setGameOptionsInitialCategory("general");
            }

            return response;
          };

          const handleNSFWContentRefuse = () => {
            setHasNSFWContentBlocked(false);
            navigate(-1);
          };

          return (
            <CloudSaveV2Provider
              objectId={game?.objectId ?? objectId!}
              shop={game?.shop ?? shop}
            >
              <CloudSyncContextProvider
                objectId={game?.objectId ?? objectId!}
                shop={game?.shop ?? shop}
              >
                <CloudSyncContextConsumer>
                  {({
                    showCloudSyncFilesModal,
                    setShowCloudSyncFilesModal,
                  }) => (
                    showCloudSyncFilesModal ? (
                      <Suspense fallback={null}>
                        <CloudSyncFilesModal
                          onClose={() => setShowCloudSyncFilesModal(false)}
                          visible={showCloudSyncFilesModal}
                        />
                      </Suspense>
                    ) : null
                  )}
                </CloudSyncContextConsumer>

                <SkeletonTheme baseColor="#1c1c1c" highlightColor="#444">
                  {isLoading ? <GameDetailsSkeleton /> : <GameDetailsContent />}

                  {showRepacksModal && (
                    <Suspense fallback={null}>
                      <RepacksModal
                        visible={showRepacksModal}
                        startDownload={handleStartDownload}
                        onClose={() => setShowRepacksModal(false)}
                      />
                    </Suspense>
                  )}

                  <ConfirmationModal
                    visible={hasNSFWContentBlocked}
                    onClose={handleNSFWContentRefuse}
                    title={t("nsfw_content_title")}
                    descriptionText={t("nsfw_content_description", {
                      title: gameTitle,
                    })}
                    confirmButtonLabel={t("allow_nsfw_content")}
                    cancelButtonLabel={t("refuse_nsfw_content")}
                    onConfirm={() => setHasNSFWContentBlocked(false)}
                    clickOutsideToClose={false}
                  />

                  {game && (
                    <AutoDetectLaunchExecutable
                      game={game}
                      updateGame={updateGame}
                    />
                  )}
                  {game && showGameOptionsModal && (
                    <Suspense fallback={null}>
                    <GameOptionsModal
                      visible={showGameOptionsModal}
                      game={game}
                      onClose={() => {
                        setShowGameOptionsModal(false);
                        setGameOptionsInitialCategory("general");
                      }}
                      initialCategory={gameOptionsInitialCategory}
                      onNavigateHome={() => navigate("/")}
                    />
                    </Suspense>
                  )}

                  {fromRandomizer && (
                    <Button
                      className="game-details__randomizer-button"
                      onClick={handleRandomizerClick}
                      theme="outline"
                      disabled={!randomGame || randomizerLocked}
                    >
                      <div className="game-details__stars-icon-container">
                        <img
                          src={starsIconAnimated}
                          alt=""
                          className="game-details__stars-icon"
                        />
                      </div>
                      {t("next_suggestion")}
                    </Button>
                  )}
                </SkeletonTheme>
              </CloudSyncContextProvider>
            </CloudSaveV2Provider>
          );
        }}
      </GameDetailsContextConsumer>
    </GameDetailsContextProvider>
  );
}
