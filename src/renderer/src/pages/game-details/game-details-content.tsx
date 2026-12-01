import {
  lazy,
  Suspense,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { PencilIcon, DownloadIcon } from "@primer/octicons-react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";

import { HeroPanel } from "./hero";




import { DescriptionHeader } from "./description-header/description-header";

import { Sidebar } from "./sidebar/sidebar";

import { ReviewPromptBanner } from "./review-prompt-banner";
import { useReviewPrompt } from "./use-review-prompt";
import { useUserReviewStatus } from "./use-user-review-status";
import { GameLogo } from "./game-logo";
import { CloudSaveWidget } from "./cloud-save-v2";
import { KrystaCloudIndicator } from "./krysta-cloud-indicator";
import { getCloudSaveVisibility } from "./cloud-save-visibility";


import { AuthPage, getDisplayedPlayTimeInMilliseconds } from "@shared";
import { cloudSyncContext, gameDetailsContext } from "@renderer/context";

import cloudIconAnimated from "@renderer/assets/icons/cloud-animated.gif";
import tvEffectVideo from "@renderer/assets/emulation/tv-effect.mp4";
import { useUserDetails, useLibrary, useAppSelector } from "@renderer/hooks";
import {
  CLASSICS_PS_PLATFORM_LABELS,
  resolveClassicsBadge,
} from "@renderer/helpers";
import {
  EMULATOR_ICONS,
  RETROARCH_EMULATOR_ICON,
} from "@renderer/pages/settings/emulation/emulator-icons";
import "./game-details.scss";
import "./hero.scss";

// Keep the hero and launch controls on the critical path. Optional sections
// load their code only once the relevant tab is opened.
const loadUpdates = () => import("./krysta-game-updates").then(m => ({ default: m.KrystaGameUpdates }));
const loadMedia = () => import("./krysta-game-media").then(m => ({ default: m.KrystaGameMedia }));
const loadUbisoftAchievements = () => import("./krysta-ubisoft-achievements").then(m => ({ default: m.KrystaUbisoftAchievements }));
const loadRockstarAchievements = () => import("./krysta-rockstar-achievements").then(m => ({ default: m.KrystaRockstarAchievements }));
const KrystaGameUpdates = lazy(loadUpdates);
const KrystaGameMedia = lazy(loadMedia);
const KrystaUbisoftAchievements = lazy(loadUbisoftAchievements);
const KrystaRockstarAchievements = lazy(loadRockstarAchievements);

// Warm code only when the user shows intent to open a tab. No data fetching,
// timers, or hidden media playback is started by this operation.
function preloadDetailsTab(tab: string) {
  switch (tab) {
    case "updates": void loadUpdates().catch(() => {}); break;
    case "ubisoft-achievements": void loadUbisoftAchievements().catch(() => {}); break;
    case "rockstar-achievements": void loadRockstarAchievements().catch(() => {}); break;
    case "description": void loadMedia().catch(() => {}); break;
  }
}
const GallerySlider = lazy(() => import("./gallery-slider/gallery-slider").then(m => ({ default: m.GallerySlider })));
const GameReviews = lazy(() => import("./game-reviews").then(m => ({ default: m.GameReviews })));
const SimilarGames = lazy(() => import("./similar-games/similar-games").then(m => ({ default: m.SimilarGames })));
const sectionLoading = <div role="status" aria-busy="true" style={{ minHeight: 48 }} />;

const processMediaElements = (document: Document) => {
  const $images = Array.from(document.querySelectorAll("img"));
  $images.forEach(($image) => {
    $image.loading = "lazy";
    $image.removeAttribute("width");
    $image.removeAttribute("height");
    $image.removeAttribute("style");
    $image.style.maxWidth = "100%";
    $image.style.width = "auto";
    $image.style.height = "auto";
    $image.style.boxSizing = "border-box";
  });

  // Handle videos the same way
  const $videos = Array.from(document.querySelectorAll("video"));
  $videos.forEach(($video) => {
    // Embedded store descriptions must not start decoding trailers by themselves.
    $video.removeAttribute("autoplay");
    $video.preload = "none";
    $video.controls = true;
    $video.removeAttribute("width");
    $video.removeAttribute("height");
    $video.removeAttribute("style");
    $video.style.maxWidth = "100%";
    $video.style.width = "auto";
    $video.style.height = "auto";
    $video.style.boxSizing = "border-box";
  });
};

const getImageWithCustomPriority = (
  customUrl: string | null | undefined,
  originalUrl: string | null | undefined,
  fallbackUrl?: string | null | undefined
) => {
  return customUrl || originalUrl || fallbackUrl || "";
};

export function GameDetailsContent() {
  const { t } = useTranslation("game_details");
  const [searchParams] = useSearchParams();
  const reviewsRef = useRef<HTMLDivElement>(null);

  const {
    objectId,
    shopDetails,
    game,
    presentation,
    catalogueGame,
    hasNSFWContentBlocked,
    shop,
    setShowGameOptionsModal,
    setGameOptionsInitialCategory,
  } = useContext(gameDetailsContext);

  const { userDetails } = useUserDetails();
  const { library } = useLibrary();

  const { getGameArtifacts } = useContext(cloudSyncContext);
  const cloudSaveVisibility = game
    ? getCloudSaveVisibility(game.shop, game.platform)
    : null;

  const initialTab =
    searchParams.get("tab") === "updates" ? "updates" : "description";
  const [detailTab, setDetailTab] = useState(initialTab);
  useEffect(() => {
    setDetailTab(initialTab);
  }, [initialTab, shop, objectId]);

  const aboutTheGame = useMemo(() => {
    const aboutTheGame = shopDetails?.about_the_game;
    if (aboutTheGame) {
      const document = new DOMParser().parseFromString(
        aboutTheGame,
        "text/html"
      );

      processMediaElements(document);

      return document.body.outerHTML;
    }

    if (game?.shop === "custom") {
      return "";
    }

    return t("no_shop_details");
  }, [shopDetails?.about_the_game, t, game?.shop]);

  const ubisoftGame =
    presentation?.members.find(
      (member) =>
        member.shop === "custom" &&
        /^(?:ubi-owned-[a-f0-9]{32}|ubisoft-\d+)$/.test(member.objectId)
    ) ??
    (game?.shop === "custom" &&
    /^(?:ubi-owned-[a-f0-9]{32}|ubisoft-\d+)$/.test(game.objectId)
      ? game
      : null);
  const rockstarGame = (presentation?.members ?? (game ? [game] : []))
    .map((member) => {
      if (member.shop === "custom" && member.objectId.startsWith("rockstar-"))
        return member.objectId.slice("rockstar-".length);
      const title = member.title.toLowerCase();
      if (title.includes("grand theft auto v enhanced")) return "gtav-enhanced";
      if (title === "grand theft auto v" || title === "grand theft auto v legacy") return "gtav-legacy";
      if (title === "red dead redemption 2") return "rdr2";
      if (title.startsWith("grand theft auto iv")) return "gtaiv";
      if (title === "max payne 3") return "maxpayne3";
      if (title.startsWith("l.a. noire")) return "lanoire";
      return null;
    })
    .find((id) => ["gtav-legacy", "gtav-enhanced", "rdr2", "gtaiv", "maxpayne3", "lanoire"].includes(id ?? "")) ?? null;
  useEffect(() => {
    const openUpdates = () => setDetailTab("updates");
    window.addEventListener("krysta:open-game-updates", openUpdates);
    return () =>
      window.removeEventListener("krysta:open-game-updates", openUpdates);
  }, []);
  const [backdropOpacity, setBackdropOpacity] = useState(1);
  const [isDescriptionExpanded, setIsDescriptionExpanded] = useState(false);
  const [isDescriptionOverflowing, setIsDescriptionOverflowing] =
    useState(false);
  const descriptionRef = useRef<HTMLDivElement>(null);

  // Check if the current game is in the user's library
  const isGameInLibrary = useMemo(() => {
    if (!library || !shop || !objectId) return false;
    return library.some(
      (libItem) => libItem.shop === shop && libItem.objectId === objectId
    );
  }, [library, shop, objectId]);

  const { hasUserReviewed, isCheckingUserReview, updateHasUserReviewed } =
    useUserReviewStatus({
      shop,
      objectId,
      userDetailsId: userDetails?.id,
    });

  const { showPrompt, isPromptPending, dismissPrompt } = useReviewPrompt({
    shop,
    objectId,
    playTimeInMilliseconds: getDisplayedPlayTimeInMilliseconds({
      playTimeInMilliseconds: game?.playTimeInMilliseconds ?? 0,
      steamPlayTimeInMilliseconds: game?.steamPlayTimeInMilliseconds,
      epicPlayTimeInMilliseconds: game?.epicPlayTimeInMilliseconds,
    }),
    userDetailsId: userDetails?.id,
    isGameInLibrary,
    hasUserReviewed,
    isCheckingUserReview,
  });

  const handleReviewPromptYes = () => {
    dismissPrompt({ persist: false });
    reviewsRef.current?.scrollIntoView({ behavior: "smooth" });
  };

  const handleReviewPromptLater = () => {
    dismissPrompt({ persist: true });
  };

  useEffect(() => {
    setBackdropOpacity(1);
  }, [objectId]);

  useLayoutEffect(() => {
    const el = descriptionRef.current;
    if (!el) {
      setIsDescriptionOverflowing(false);
      return;
    }

    const images = Array.from(el.querySelectorAll("img"));
    const videos = Array.from(el.querySelectorAll("video"));
    const isMediaPending = () =>
      images.some((img) => !img.complete) ||
      videos.some((video) => video.readyState === 0);

    const measure = () => {
      const collapsedMaxHeight = 300;
      // While media is still loading the text alone may fit, but the
      // finished description almost never does. Assume it overflows until
      // the media has loaded, so "Show more" doesn't pop in and push the
      // page down later.
      setIsDescriptionOverflowing(
        el.scrollHeight > collapsedMaxHeight || isMediaPending()
      );
    };

    measure();

    const observer = new ResizeObserver(measure);
    observer.observe(el);

    const onMediaLoad = () => measure();
    images.forEach((img) => {
      if (!img.complete) {
        img.addEventListener("load", onMediaLoad);
        img.addEventListener("error", onMediaLoad);
      }
    });
    videos.forEach((video) => {
      if (video.readyState === 0) {
        video.addEventListener("loadedmetadata", onMediaLoad);
        video.addEventListener("error", onMediaLoad);
      }
    });

    return () => {
      observer.disconnect();
      images.forEach((img) => {
        img.removeEventListener("load", onMediaLoad);
        img.removeEventListener("error", onMediaLoad);
      });
      videos.forEach((video) => {
        video.removeEventListener("loadedmetadata", onMediaLoad);
        video.removeEventListener("error", onMediaLoad);
      });
    };
  }, [aboutTheGame, detailTab]);

  const handleLegacyCloudSaveButtonClick = () => {
    if (!userDetails) {
      globalThis.window.electron.openAuthWindow(AuthPage.SignIn);
      return;
    }

    setGameOptionsInitialCategory("hydra_cloud_legacy");
    setShowGameOptionsModal(true);
  };

  const handleEditGameClick = () => {
    setGameOptionsInitialCategory("assets");
    setShowGameOptionsModal(true);
  };

  useEffect(() => {
    getGameArtifacts();
  }, [getGameArtifacts]);

  // Scroll to reviews section if reviews=true in URL
  useEffect(() => {
    const shouldScrollToReviews = searchParams.get("reviews") === "true";
    if (shouldScrollToReviews && reviewsRef.current) {
      const timer = setTimeout(() => {
        reviewsRef.current?.scrollIntoView({ behavior: "smooth" });
      }, 500);
      return () => clearTimeout(timer);
    }

    return undefined;
  }, [searchParams, objectId]);

  const userPreferences = useAppSelector(
    (state) => state.userPreferences.value
  );
  const hideClassicsBookmark = userPreferences?.hideClassicsBookmark ?? false;
  const classicsUseHeroLayout = userPreferences?.classicsUseHeroLayout ?? false;

  const isCustomGame = game?.shop === "custom";
  const isLaunchboxGame = shop === "launchbox";
  const renderClassicsHero = isLaunchboxGame && !classicsUseHeroLayout;

  const heroImage = isCustomGame
    ? game?.libraryHeroImageUrl || game?.iconUrl || ""
    : getImageWithCustomPriority(
        (presentation ?? game)?.customHeroImageUrl,
        shopDetails?.assets?.libraryHeroImageUrl
      );

  const launchboxCover = isLaunchboxGame
    ? game?.customCoverImageUrl ||
      shopDetails?.assets?.coverImageUrl ||
      shopDetails?.assets?.libraryImageUrl ||
      game?.libraryImageUrl ||
      shopDetails?.assets?.iconUrl ||
      game?.iconUrl ||
      ""
    : "";

  const resolvedHeroImage = isLaunchboxGame
    ? heroImage || launchboxCover
    : heroImage;

  const launchboxPlatform = isLaunchboxGame
    ? (game?.platform ?? shopDetails?.platform ?? null)
    : null;

  const launchboxTitle = isLaunchboxGame
    ? (game?.title ?? shopDetails?.name ?? "")
    : "";

  const classicsBadge = resolveClassicsBadge(
    "launchbox",
    isLaunchboxGame ? launchboxPlatform : null,
    CLASSICS_PS_PLATFORM_LABELS,
    {
      emulatorIcons: EMULATOR_ICONS,
      retroarchIcon: RETROARCH_EMULATOR_ICON,
    }
  );

  const classicsChipLabel = classicsBadge.label ?? launchboxPlatform;

  const classicsChips =
    isLaunchboxGame && classicsChipLabel ? (
      <div className="game-details__hero-classics-chips">
        <span className="game-details__hero-classics-chip">
          {classicsChipLabel}
        </span>
        {classicsBadge.icon && (
          <span className="game-details__hero-classics-chip game-details__hero-classics-chip--icon">
            <img src={classicsBadge.icon} alt="" />
          </span>
        )}
      </div>
    ) : null;

  const heroImageContent = resolvedHeroImage ? (
    <img
      src={resolvedHeroImage}
      className="game-details__hero-image"
      alt={game?.title}
    />
  ) : (
    <div className="game-details__hero-image game-details__hero-image--placeholder" />
  );

  return (
    <div
      className={`game-details__wrapper ${hasNSFWContentBlocked ? "game-details__wrapper--blurred" : ""}`}
    >
      <section className="game-details__container">
        <div
          className={`game-details__hero${renderClassicsHero ? " game-details__hero--classics-wrapper" : ""}`}
        >
          {renderClassicsHero ? (
            <>
              <div className="game-details__hero--classics">
                <div className="game-details__hero-classics-backdrop">
                  {launchboxCover && (
                    <img src={launchboxCover} alt="" aria-hidden="true" />
                  )}
                  <div className="game-details__hero-classics-backdrop-overlay" />
                </div>
              </div>
              <div className="game-details__hero-classics-content">
                <div className="game-details__hero-classics-cover">
                  {launchboxCover && (
                    <img src={launchboxCover} alt={game?.title} />
                  )}
                </div>
                <div className="game-details__hero-classics-meta">
                  <h1 className="game-details__hero-classics-title">
                    {launchboxTitle}
                  </h1>
                  {classicsChips}
                </div>
              </div>
            </>
          ) : (
            heroImageContent
          )}

          {isLaunchboxGame && !hideClassicsBookmark && (
            <div className="game-details__hero-bookmark" aria-hidden="true">
              <div className="game-details__hero-classics-rainbow">
                <span className="game-details__hero-classics-stripe game-details__hero-classics-stripe--shadow game-details__hero-classics-stripe--orange">
                  <span className="game-details__hero-classics-stripe-band game-details__hero-classics-stripe-band--shadow" />
                </span>
                <span className="game-details__hero-classics-stripe game-details__hero-classics-stripe--shadow game-details__hero-classics-stripe--red">
                  <span className="game-details__hero-classics-stripe-band game-details__hero-classics-stripe-band--shadow" />
                </span>
                <span className="game-details__hero-classics-stripe game-details__hero-classics-stripe--shadow game-details__hero-classics-stripe--yellow">
                  <span className="game-details__hero-classics-stripe-band game-details__hero-classics-stripe-band--shadow" />
                </span>
                <span className="game-details__hero-classics-stripe game-details__hero-classics-stripe--shadow game-details__hero-classics-stripe--green">
                  <span className="game-details__hero-classics-stripe-band game-details__hero-classics-stripe-band--shadow" />
                </span>
                <span className="game-details__hero-classics-stripe game-details__hero-classics-stripe--shadow game-details__hero-classics-stripe--blue">
                  <span className="game-details__hero-classics-stripe-band game-details__hero-classics-stripe-band--shadow" />
                </span>

                <span className="game-details__hero-classics-stripe game-details__hero-classics-stripe--red">
                  <span className="game-details__hero-classics-stripe-band game-details__hero-classics-stripe-band--rtl game-details__hero-classics-stripe-band--delay-1">
                    <video
                      src={tvEffectVideo}
                      autoPlay
                      muted
                      loop
                      playsInline
                    />
                  </span>
                </span>
                <span className="game-details__hero-classics-stripe game-details__hero-classics-stripe--orange">
                  <span className="game-details__hero-classics-stripe-band game-details__hero-classics-stripe-band--ltr game-details__hero-classics-stripe-band--delay-2">
                    <video
                      src={tvEffectVideo}
                      autoPlay
                      muted
                      loop
                      playsInline
                    />
                  </span>
                </span>
                <span className="game-details__hero-classics-stripe game-details__hero-classics-stripe--yellow">
                  <span className="game-details__hero-classics-stripe-band game-details__hero-classics-stripe-band--rtl game-details__hero-classics-stripe-band--delay-3">
                    <video
                      src={tvEffectVideo}
                      autoPlay
                      muted
                      loop
                      playsInline
                    />
                  </span>
                </span>
                <span className="game-details__hero-classics-stripe game-details__hero-classics-stripe--green">
                  <span className="game-details__hero-classics-stripe-band game-details__hero-classics-stripe-band--ltr game-details__hero-classics-stripe-band--delay-4">
                    <video
                      src={tvEffectVideo}
                      autoPlay
                      muted
                      loop
                      playsInline
                    />
                  </span>
                </span>
                <span className="game-details__hero-classics-stripe game-details__hero-classics-stripe--blue">
                  <span className="game-details__hero-classics-stripe-band game-details__hero-classics-stripe-band--rtl game-details__hero-classics-stripe-band--delay-5">
                    <video
                      src={tvEffectVideo}
                      autoPlay
                      muted
                      loop
                      playsInline
                    />
                  </span>
                </span>
              </div>
            </div>
          )}

          <div
            className="game-details__hero-logo-backdrop"
            style={{ opacity: backdropOpacity }}
          >
            <div className="game-details__hero-content">
              {!renderClassicsHero && (
                <div className="game-details__hero-standard-meta">
                  <GameLogo
                    game={presentation ?? game}
                    shopDetails={shopDetails}
                  />
                  {classicsChips}
                </div>
              )}

              <div className="game-details__hero-buttons game-details__hero-buttons--right">
                {game && (
                  <button
                    type="button"
                    className="game-details__edit-custom-game-button"
                    onClick={handleEditGameClick}
                    title={t("edit_game_modal_button")}
                  >
                    <PencilIcon size={16} />
                  </button>
                )}

                {game && game.shop !== "custom" && (
                  <button
                    type="button"
                    className="game-details__cloud-sync-button game-details__download-folder-button"
                    title={t("settings_category_downloads")}
                    aria-label={t("settings_category_downloads")}
                    onClick={() => {
                      setGameOptionsInitialCategory("downloads");
                      setShowGameOptionsModal(true);
                    }}
                  >
                    <DownloadIcon size={18} />
                    <span>{t("settings_category_downloads")}</span>
                  </button>
                )}
                {game && <KrystaCloudIndicator shop={game.shop} objectId={game.objectId} native={<> 
                {cloudSaveVisibility?.hero === "legacy" && (
                  <button
                    type="button"
                    className="game-details__cloud-sync-button"
                    onClick={handleLegacyCloudSaveButtonClick}
                  >
                    <div className="game-details__cloud-icon-container">
                      <img
                        src={cloudIconAnimated}
                        alt=""
                        className="game-details__cloud-icon"
                      />
                    </div>
                    {t("cloud_save")}
                  </button>
                )}

                {objectId && cloudSaveVisibility?.hero === "v2" && (
                  <CloudSaveWidget />
                )}
                </>} /> }
              </div>
            </div>

            <div className="game-details__hero-panel">
              <HeroPanel />
            </div>
          </div>
        </div>

        <nav className="krysta-game-tabs" aria-label="Game details">
          {[
            ["description", "Opis", "Description"],
            ["updates", "Aktualizacje", "Updates"],
            ...(ubisoftGame
              ? [["ubisoft-achievements", "Osiągnięcia Ubisoft", "Ubisoft achievements"]]
              : []),
            ...(rockstarGame
              ? [["rockstar-achievements", "Osiągnięcia Rockstar", "Rockstar achievements"]]
              : []),
          ].map(([id, pl, en]) => (
            <button
              type="button"
              key={id}
              aria-pressed={detailTab === id}
              onPointerEnter={() => preloadDetailsTab(id)}
              onFocus={() => preloadDetailsTab(id)}
              onClick={() => setDetailTab(id)}
            >
              {document.documentElement.lang.startsWith("pl") ? pl : en}
            </button>
          ))}
        </nav>
        {detailTab === "ubisoft-achievements" && ubisoftGame && (
          <Suspense fallback={sectionLoading}>
            <KrystaUbisoftAchievements key={ubisoftGame.objectId} objectId={ubisoftGame.objectId} />
          </Suspense>
        )}
        {detailTab === "rockstar-achievements" && rockstarGame && (
          <Suspense fallback={sectionLoading}>
            <KrystaRockstarAchievements key={rockstarGame} gameId={rockstarGame} />
          </Suspense>
        )}
        {detailTab === "updates" && (
          <Suspense fallback={sectionLoading}>
          <KrystaGameUpdates
            shop={game?.shop}
            objectId={game?.objectId}
            executablePath={game?.executablePath}
            appId={
              catalogueGame?.shop === "steam"
                ? String(catalogueGame.objectId)
                : shop === "steam"
                  ? String(objectId ?? "")
                  : ""
            }
            title={game?.title ?? shopDetails?.name ?? ""}
          />
          </Suspense>
        )}
        {detailTab === "description" && (
        <div className="game-details__description-container">
          <div className="game-details__description-content">
            <DescriptionHeader />
            {game && !hasNSFWContentBlocked && (
              <Suspense fallback={null}>
                <KrystaGameMedia key={`${game.shop}:${game.objectId}`} game={game} catalogueGame={catalogueGame} />
              </Suspense>
            )}
            {!hasNSFWContentBlocked && (
              <Suspense fallback={sectionLoading}>
                <GallerySlider key={`${shop}:${objectId}`} />
              </Suspense>
            )}

            {(showPrompt || isPromptPending) && (
              <ReviewPromptBanner
                pending={!showPrompt}
                onYesClick={handleReviewPromptYes}
                onLaterClick={handleReviewPromptLater}
              />
            )}

            {shopDetails?.about_the_game && (
              <h2 className="game-details__description-title">
                {t("about_this_game")}
              </h2>
            )}

            <div
              ref={descriptionRef}
              dangerouslySetInnerHTML={{
                __html: aboutTheGame,
              }}
              // Clamped from the first paint: images inside the description
              // load late, and measuring first let it render at full height
              // before collapsing.
              className={`game-details__description ${
                isDescriptionExpanded
                  ? "game-details__description--expanded"
                  : isDescriptionOverflowing
                    ? "game-details__description--clamped game-details__description--collapsed"
                    : "game-details__description--clamped"
              }`}
            />

            {aboutTheGame && isDescriptionOverflowing && (
              <button
                type="button"
                className="game-details__description-toggle"
                onClick={() => setIsDescriptionExpanded(!isDescriptionExpanded)}
              >
                {isDescriptionExpanded ? t("show_less") : t("show_more")}
              </button>
            )}

            {shop && objectId && (
              <Suspense fallback={sectionLoading}>
                <SimilarGames objectId={catalogueGame.objectId} shop={catalogueGame.shop} />
              </Suspense>
            )}

            {shop !== "custom" && shop && objectId && (
              <div ref={reviewsRef}>
                <Suspense fallback={sectionLoading}>
                <GameReviews
                  shop={shop}
                  objectId={objectId}
                  game={game}
                  userDetailsId={userDetails?.id}
                  hasUserReviewed={hasUserReviewed}
                  isCheckingUserReview={isCheckingUserReview}
                  onUserReviewedChange={updateHasUserReviewed}
                />
                </Suspense>
              </div>
            )}
          </div>

          {shop !== "custom" && <Sidebar />}
        </div>
        )}
      </section>
    </div>
  );
}
