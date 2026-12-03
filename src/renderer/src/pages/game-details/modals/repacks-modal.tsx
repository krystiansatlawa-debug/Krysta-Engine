import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import {
  PlusCircleIcon,
  ChevronDownIcon,
  ChevronUpIcon,
} from "@primer/octicons-react";
import { Tooltip } from "react-tooltip";

import {
  Badge,
  Button,
  Modal,
  TextField,
  CheckboxField,
  SteamIcon,
} from "@renderer/components";
import type { DownloadSource, Game, GameRepack } from "@types";

import { DownloadSettingsModal } from "./download-settings-modal";
import { gameDetailsContext } from "@renderer/context";
import {
  Downloader,
  getOfficialStoreMembers,
  isEpicMemberInCurrentScope,
} from "@shared";
import { orderBy } from "lodash-es";
import {
  useDate,
  useAppDispatch,
  useAppSelector,
  useIsNonSteamExecutable,
} from "@renderer/hooks";
import { clearNewDownloadOptions } from "@renderer/features";
import { levelDBService } from "@renderer/services/leveldb.service";
import { getRepackAvailabilityStatus } from "./repack-availability";
import { getRepackAchievementHint } from "./repack-achievement-status";
import {
  canDownloadOnSteam,
  getGameKey,
  isSteamImportedGame,
} from "@renderer/helpers";
import "./repacks-modal.scss";
import EpicLogo from "@renderer/assets/epic-integration-logo.svg?react";
import { EpicInstallModal } from "./epic-install-modal";
import { useEpicManagedConnection } from "@renderer/hooks/use-epic-managed";
import { useLibrary } from "@renderer/hooks";
import type { LibraryGame } from "@types";
import { epicInstallTiming } from "@renderer/helpers/epic-install-timing";

export interface RepacksModalProps {
  visible: boolean;
  startDownload: (
    repack: GameRepack,
    downloader: Downloader,
    downloadPath: string,
    automaticallyExtract: boolean,
    addToQueueOnly?: boolean,
    fileIndices?: number[],
    selectedFilesSize?: number | null,
    automaticallyDeleteArchiveFiles?: boolean,
    signal?: AbortSignal
  ) => Promise<{ ok: boolean; error?: string }>;
  onClose: () => void;
}

export function RepacksModal({
  visible,
  startDownload,
  onClose,
}: Readonly<RepacksModalProps>) {
  const [filteredRepacks, setFilteredRepacks] = useState<GameRepack[]>([]);
  const [repack, setRepack] = useState<GameRepack | null>(null);
  const [filePreviews, setFilePreviews] = useState<Record<string, { fileCount: number; archiveCount: number; candidateCount: number }>>({});
  const previewKey = (option: GameRepack) => JSON.stringify([option.id, option.title, option.downloadSourceName]);
  const rememberFilePreview = useCallback((option: GameRepack, summary: { fileCount: number; archiveCount: number; candidateCount: number }) => {
    setFilePreviews(previous => ({ ...previous, [JSON.stringify([option.id, option.title, option.downloadSourceName])]: summary }));
  }, []);
  const [showSelectFolderModal, setShowSelectFolderModal] = useState(false);
  const [downloadSources, setDownloadSources] = useState<DownloadSource[]>([]);
  const [selectedFingerprints, setSelectedFingerprints] = useState<string[]>(
    []
  );
  const [filterTerm, setFilterTerm] = useState("");

  const [lastCheckTimestamp, setLastCheckTimestamp] = useState<string | null>(
    null
  );
  const [isLoadingTimestamp, setIsLoadingTimestamp] = useState(true);
  const [viewedRepackIds, setViewedRepackIds] = useState<Set<string>>(
    new Set()
  );

  const { game, downloadGame, presentation, repacks, updateGame, achievements, shopDetails } =
    useContext(gameDetailsContext);
  const { steam: steamGame, epic: epicGame } = getOfficialStoreMembers(
    presentation?.members ?? (game ? [game] : [])
  );
  const { installationAvailable: epicAvailable, connection } =
    useEpicManagedConnection();
  const { updateLibrary } = useLibrary();
  const [epicInstallGame, setEpicInstallGame] = useState<LibraryGame | null>(
    null
  );
  const activeEpicInstallGame =
    epicInstallGame?.epicImportScope &&
    epicGame &&
    epicInstallGame.objectId === epicGame.objectId &&
    epicInstallGame.epicImportScope.environment ===
      epicGame.epicImportScope?.environment &&
    epicInstallGame.epicImportScope.userId ===
      epicGame.epicImportScope?.userId &&
    epicInstallGame.epicImportScope.connectionId ===
      epicGame.epicImportScope?.connectionId
      ? epicInstallGame
      : null;
  useEffect(() => {
    if (epicInstallGame && !activeEpicInstallGame) setEpicInstallGame(null);
  }, [epicInstallGame, activeEpicInstallGame]);

  const { t, i18n } = useTranslation("game_details");
  const pl = i18n.language.startsWith("pl");

  const { formatDate } = useDate();
  const navigate = useNavigate();
  const dispatch = useAppDispatch();
  const userPreferences = useAppSelector(
    (state) => state.userPreferences.value
  );

  useEffect(() => {
    const fetchDownloadSources = async () => {
      const sources = (await levelDBService.values(
        "downloadSources"
      )) as DownloadSource[];
      const sorted = orderBy(sources, "createdAt", "desc");
      setDownloadSources(sorted);
    };

    fetchDownloadSources();
  }, []);

  useEffect(() => {
    const fetchLastCheckTimestamp = async () => {
      setIsLoadingTimestamp(true);

      try {
        const timestamp = (await levelDBService.get(
          "downloadSourcesSinceValue",
          null,
          "utf8"
        )) as string | null;

        setLastCheckTimestamp(timestamp);
      } catch {
        setLastCheckTimestamp(null);
      } finally {
        setIsLoadingTimestamp(false);
      }
    };

    if (visible && userPreferences?.enableNewDownloadOptionsBadges !== false) {
      fetchLastCheckTimestamp();
    } else {
      setIsLoadingTimestamp(false);
    }
  }, [visible, repacks, userPreferences?.enableNewDownloadOptionsBadges]);

  useEffect(() => {
    if (
      visible &&
      game?.newDownloadOptionsCount &&
      game.newDownloadOptionsCount > 0
    ) {
      const gameKey = getGameKey(game.shop, game.objectId);
      levelDBService
        .get(gameKey, "games")
        .then((gameData) => {
          if (gameData) {
            const updated = {
              ...(gameData as Game),
              newDownloadOptionsCount: undefined,
            };
            return levelDBService.put(gameKey, updated, "games");
          }
          return Promise.resolve();
        })
        .catch(() => {});

      const gameId = `${game.shop}:${game.objectId}`;
      dispatch(clearNewDownloadOptions({ gameId }));
    }
  }, [visible, game, dispatch]);

  const sortedRepacks = useMemo(() => {
    return orderBy(repacks, [(repack) => repack.uploadDate], ["desc"]);
  }, [repacks]);

  useEffect(() => {
    const term = filterTerm.trim().toLowerCase();

    const byTerm = sortedRepacks.filter((repack) => {
      if (!term) return true;
      const lowerTitle = repack.title.toLowerCase();
      const lowerRepacker = repack.downloadSourceName.toLowerCase();
      return lowerTitle.includes(term) || lowerRepacker.includes(term);
    });

    const bySource = byTerm.filter((repack) => {
      if (selectedFingerprints.length === 0) return true;

      return downloadSources.some(
        (src) =>
          src.fingerprint &&
          selectedFingerprints.includes(src.fingerprint) &&
          src.name === repack.downloadSourceName
      );
    });

    setFilteredRepacks(bySource);
  }, [sortedRepacks, filterTerm, selectedFingerprints, downloadSources]);

  const handleRepackClick = (repack: GameRepack) => {
    setRepack(repack);
    setShowSelectFolderModal(true);
    setViewedRepackIds((prev) => new Set(prev).add(repack.id));
  };

  const handleFilter: React.ChangeEventHandler<HTMLInputElement> = (event) => {
    setFilterTerm(event.target.value);
  };

  const toggleFingerprint = (fingerprint: string) => {
    setSelectedFingerprints((prev) =>
      prev.includes(fingerprint)
        ? prev.filter((f) => f !== fingerprint)
        : [...prev, fingerprint]
    );
  };

  type DownloadReceipt = { id: string; title: string; source: string; at: number };
  const downloadRecord = downloadGame ?? game;
  const historyKey = downloadRecord ? "krysta:last-completed-download:" + downloadRecord.shop + ":" + downloadRecord.objectId : null;
  const [history, setHistory] = useState<{ key: string; receipt: DownloadReceipt } | null>(null);
  useEffect(() => {
    if (!visible || !historyKey) return;
    let active = true;
    void levelDBService.get(historyKey, null).then(value => {
      if (!active) return;
      const row = value as Partial<DownloadReceipt> | null;
      if (row && typeof row.id === "string" && typeof row.title === "string" &&
          typeof row.source === "string" && typeof row.at === "number" && Number.isFinite(row.at)) {
        setHistory({ key: historyKey, receipt: row as DownloadReceipt });
      } else setHistory(null);
    }).catch(() => { if (active) setHistory(null); });
    return () => { active = false; };
  }, [visible, historyKey, downloadRecord?.download?.status]);
  const download = downloadRecord?.download;
  const completed = !!download && !download.epic &&
    (download.status === "complete" || download.status === "seeding");
  // Legacy downloads have no option metadata. Match only a unique exact URI,
  // never a substring or a guessed publisher/version.
  const legacyMatches = completed && download && !download.optionMetadata
    ? repacks.filter(row => Array.isArray(row.uris) && row.uris.includes(download.uri))
    : [];
  const legacy = legacyMatches.length === 1 ? legacyMatches[0] : null;
  const persisted = history?.key === historyKey ? history?.receipt : undefined;
  const lastCompleted = completed && download?.optionMetadata &&
    (!persisted || download.timestamp > persisted.at)
    ? { ...download.optionMetadata, at: download.timestamp }
    : persisted ?? (legacy && download ? { id: legacy.id, title: legacy.title,
      source: legacy.downloadSourceName, at: download.timestamp } : null);
  const checkIfLastDownloadedOption = (row: GameRepack) =>
    !!lastCompleted && row.id === lastCompleted.id &&
    row.title === lastCompleted.title && row.downloadSourceName === lastCompleted.source;
  const gameHasAchievements = (achievements?.length ?? 0) > 0 ||
    !!shopDetails?.categories?.some(category => category.id === 22);
  const unknownAchievementLabel = gameHasAchievements
    ? (pl ? "Gra ma osiągnięcia · wersja niezweryfikowana" : "Game has achievements · package unverified")
    : (pl ? "Osiągnięcia: niezweryfikowane" : "Achievements: unverified");

  const isNewRepack = (repack: GameRepack): boolean => {
    if (isLoadingTimestamp) return false;

    if (viewedRepackIds.has(repack.id)) return false;

    if (!lastCheckTimestamp || !repack.createdAt) {
      return false;
    }

    try {
      const lastCheckDate = new Date(lastCheckTimestamp);

      if (isNaN(lastCheckDate.getTime())) {
        return false;
      }

      const lastCheckUtc = lastCheckDate.toISOString();

      return repack.createdAt > lastCheckUtc;
    } catch {
      return false;
    }
  };

  const [isFilterDrawerOpen, setIsFilterDrawerOpen] = useState(false);
  const steamOptionTerm = filterTerm.trim().toLowerCase();
  const isNonSteamExecutable = useIsNonSteamExecutable(steamGame);
  const ubisoftGame = (presentation?.members ?? (game ? [game] : [])).find(
    (g) => g.shop === "custom" && /^(ubi-owned-|ubisoft-)/.test(g.objectId)
  );
  const showUbisoftOption =
    !!ubisoftGame &&
    selectedFingerprints.length === 0 &&
    (!steamOptionTerm ||
      "ubisoft connect".includes(steamOptionTerm) ||
      ubisoftGame.title.toLowerCase().includes(steamOptionTerm));
  const [ubisoftError, setUbisoftError] = useState("");
  const showSteamOption =
    (canDownloadOnSteam(steamGame) ||
      (isSteamImportedGame(steamGame) && isNonSteamExecutable)) &&
    selectedFingerprints.length === 0 &&
    (!steamOptionTerm ||
      "steam".includes(steamOptionTerm) ||
      (game?.title ?? "").toLowerCase().includes(steamOptionTerm));
  const showEpicOption =
    epicAvailable &&
    isEpicMemberInCurrentScope(epicGame, connection) &&
    selectedFingerprints.length === 0 &&
    (!steamOptionTerm ||
      "epic games".includes(steamOptionTerm) ||
      (game?.title ?? "").toLowerCase().includes(steamOptionTerm));

  const handleSteamOptionClick = () => {
    if (!steamGame) return;

    void window.electron.installGameOnSteam(steamGame.objectId);
    onClose();
  };

  useEffect(() => {
    if (!visible) {
      setFilterTerm("");
      setSelectedFingerprints([]);
      setIsFilterDrawerOpen(false);
    }
  }, [visible]);

  return (
    <>
      <DownloadSettingsModal
        visible={showSelectFolderModal}
        onClose={() => setShowSelectFolderModal(false)}
        startDownload={startDownload}
        repack={repack}
        onFilePreview={rememberFilePreview}
      />
      <EpicInstallModal
        game={activeEpicInstallGame}
        presentationGame={activeEpicInstallGame ? (presentation ?? game) : null}
        onClose={() => setEpicInstallGame(null)}
        onStarted={() => {
          setEpicInstallGame(null);
          void Promise.all([updateLibrary(), updateGame()]);
          onClose();
        }}
      />

      <Modal
        visible={visible}
        title={t("download_options_title")}
        description={t("repacks_modal_description")}
        onClose={onClose}
      >
        <div
          className={`repacks-modal__filter-container ${isFilterDrawerOpen ? "repacks-modal__filter-container--drawer-open" : ""}`}
        >
          <div className="repacks-modal__filter-top">
            <TextField
              placeholder={t("filter")}
              value={filterTerm}
              onChange={handleFilter}
            />
            {downloadSources.length > 0 && (
              <Button
                type="button"
                theme="outline"
                onClick={() => setIsFilterDrawerOpen(!isFilterDrawerOpen)}
                className="repacks-modal__filter-toggle"
              >
                {t("filter_by_source")}
                {isFilterDrawerOpen ? <ChevronUpIcon /> : <ChevronDownIcon />}
              </Button>
            )}
          </div>

          <div
            className={`repacks-modal__download-sources ${isFilterDrawerOpen ? "repacks-modal__download-sources--open" : ""}`}
          >
            <div className="repacks-modal__source-grid">
              {downloadSources
                .filter(
                  (
                    source
                  ): source is DownloadSource & { fingerprint: string } =>
                    source.fingerprint !== undefined
                )
                .map((source) => {
                  const label = source.name || source.url;
                  const truncatedLabel =
                    label.length > 16 ? label.substring(0, 16) + "..." : label;
                  return (
                    <div
                      key={source.fingerprint}
                      className="repacks-modal__source-item"
                    >
                      <CheckboxField
                        label={truncatedLabel}
                        checked={selectedFingerprints.includes(
                          source.fingerprint
                        )}
                        onChange={() => toggleFingerprint(source.fingerprint)}
                      />
                    </div>
                  );
                })}
            </div>
          </div>
        </div>

        <div className="repacks-modal__repacks">
          {lastCompleted && <div className="repacks-modal__last-download">
            <strong>{pl ? "Ostatnio pobrana wersja" : "Last completed download"}</strong>
            <span>{lastCompleted.title}</span>
            <small>{lastCompleted.source}</small>
          </div>}
          {showUbisoftOption && ubisoftGame && (
            <Button
              theme="dark"
              className="repacks-modal__repack-button"
              onClick={() => {
                setUbisoftError("");
                void window.electron
                  .installUbisoftGame(ubisoftGame.objectId)
                  .then(() => onClose())
                  .catch((e) => setUbisoftError(String(e)));
              }}
            >
              <p className="repacks-modal__repack-title repacks-modal__steam-title">
                Ubisoft Connect · {ubisoftGame.title}
              </p>
              <p className="repacks-modal__repack-info">
                Otwórz w Ubisoft Connect / Open in Ubisoft Connect
              </p>
            </Button>
          )}
          {ubisoftError && <p role="alert">{ubisoftError}</p>}
          {showSteamOption && game && (
            <Button
              theme="dark"
              onClick={handleSteamOptionClick}
              className="repacks-modal__repack-button"
            >
              <span
                className="repacks-modal__availability-orb repacks-modal__availability-orb--online"
                data-tooltip-id="availability-orb-steam"
                data-tooltip-content={t("source_online")}
              />
              <Tooltip id="availability-orb-steam" />

              <p className="repacks-modal__repack-title repacks-modal__steam-title">
                <SteamIcon size={16} />
                {game.title}
              </p>

              <p className="repacks-modal__repack-info">
                {t("download_on_steam")}
              </p>
            </Button>
          )}

          {showEpicOption && epicGame && (
            <Button
              theme="dark"
              onClick={() => {
                if (epicGame) epicInstallTiming.beginOptions(epicGame.objectId);
                setEpicInstallGame(epicGame);
              }}
              className="repacks-modal__repack-button"
            >
              <p className="repacks-modal__repack-title repacks-modal__steam-title">
                <EpicLogo width={16} height={16} aria-hidden="true" />
                {game?.title ?? epicGame.title}
              </p>
              <p className="repacks-modal__repack-info">
                {t("download_on_epic")}
              </p>
            </Button>
          )}

          {(showUbisoftOption || showSteamOption || showEpicOption) &&
            filteredRepacks.length > 0 && (
              <div className="repacks-modal__separator" />
            )}

          {filteredRepacks.length === 0
            ? !showSteamOption &&
              !showEpicOption &&
              !showUbisoftOption && (
                <div className="repacks-modal__no-results">
                  <div className="repacks-modal__no-results-content">
                    <div className="repacks-modal__no-results-text">
                      {t("no_repacks_found")}
                    </div>
                    <div className="repacks-modal__no-results-button">
                      <Button
                        type="button"
                        theme="primary"
                        onClick={() => {
                          onClose();
                          navigate("/settings?tab=download_sources");
                        }}
                      >
                        <PlusCircleIcon />
                        {t("add_download_source", { ns: "settings" })}
                      </Button>
                    </div>
                  </div>
                </div>
              )
            : filteredRepacks.map((repack) => {
                const isLastDownloadedOption =
                  checkIfLastDownloadedOption(repack);
                const preview = filePreviews[previewKey(repack)];
                const hint = getRepackAchievementHint(repack);
                const achievementLabel = hint === "likely"
                  ? (pl ? "Osiągnięcia: prawdopodobne (deklaracja źródła)" : "Achievements: likely (source declaration)")
                  : hint === "reported-unavailable"
                    ? (pl ? "Osiągnięcia: brak według źródła" : "Achievements: unavailable according to source")
                    : unknownAchievementLabel;
                const availabilityStatus = getRepackAvailabilityStatus(repack);
                const tooltipId = `availability-orb-${repack.id}`;

                return (
                  <Button
                    key={repack.id}
                    theme="dark"
                    onClick={() => handleRepackClick(repack)}
                    className="repacks-modal__repack-button"
                  >
                    <span
                      className={`repacks-modal__availability-orb repacks-modal__availability-orb--${availabilityStatus}`}
                      data-tooltip-id={tooltipId}
                      data-tooltip-content={t(`source_${availabilityStatus}`)}
                    />
                    <Tooltip id={tooltipId} />

                    <p className="repacks-modal__repack-title">
                      {repack.title}
                      {userPreferences?.enableNewDownloadOptionsBadges !==
                        false &&
                        isNewRepack(repack) && (
                          <span className="repacks-modal__new-badge">
                            {t("new_download_option")}
                          </span>
                        )}
                    </p>

                    {isLastDownloadedOption && (
                      <Badge>{t("last_downloaded_option")}</Badge>
                    )}

                    <p className="repacks-modal__repack-info">
                      {repack.fileSize} - {repack.downloadSourceName} -{" "}
                      {repack.uploadDate ? formatDate(repack.uploadDate) : ""}
                    </p>
                    <span className={`repacks-modal__achievement-status repacks-modal__achievement-status--${hint}`} title={pl ? "Ocena z dostępnych metadanych. Nie jest testem działania osiągnięć." : "Assessment from available metadata. Not a functional achievement test."}>
                      {achievementLabel}
                    </span>
                    {preview && <span className="repacks-modal__achievement-status">
                      {pl ? `Podgląd: ${preview.fileCount} plików. ${preview.candidateCount ? `Nazwy związane z osiągnięciami: ${preview.candidateCount}. ` : "Brak widocznych nazw związanych z osiągnięciami. "}${preview.archiveCount ? "Zawartość archiwów niezweryfikowana." : "Zawartość plików niezweryfikowana."}` : `Preview: ${preview.fileCount} files, ${preview.candidateCount} achievement-related filename candidates. Contents unverified.`}
                    </span>}
                  </Button>
                );
              })}
        </div>
      </Modal>
    </>
  );
}
