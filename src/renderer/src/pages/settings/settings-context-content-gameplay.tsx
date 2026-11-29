import { useContext, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  CheckboxField,
  ConfirmationModal,
  GuideLink,
  HydraCloudBadge,
} from "@renderer/components";
import { settingsContext } from "@renderer/context";
import { useAppSelector, useFeature, useUserDetails } from "@renderer/hooks";
import { useSubscription } from "@renderer/hooks/use-subscription";
import { useLocation } from "react-router-dom";
import { isAchievementSouvenirsEnabled } from "@shared";
import type { UserPreferences } from "@types";

import "./settings-context-content-gameplay.scss";

const buildForm = (preferences: UserPreferences | null) => ({
  autoplayGameTrailers: preferences?.autoplayGameTrailers ?? true,
  disableNsfwAlert: preferences?.disableNsfwAlert ?? false,
  showSensitiveScreenshots: preferences?.showSensitiveScreenshots ?? false,
  showHiddenAchievementsDescription:
    preferences?.showHiddenAchievementsDescription ?? false,
  enableSteamAchievements: preferences?.enableSteamAchievements ?? false,
  enableAchievementSouvenirs: isAchievementSouvenirsEnabled(
    preferences?.enableAchievementSouvenirs,
    window.electron.platform
  ),
  enableNewDownloadOptionsBadges:
    preferences?.enableNewDownloadOptionsBadges ?? true,
  hideClassicsBookmark: preferences?.hideClassicsBookmark ?? false,
  classicsUseHeroLayout: preferences?.classicsUseHeroLayout ?? false,
  hideLibraryGameBadges: preferences?.hideLibraryGameBadges ?? false,
  hideLibraryReadySizeBadges: preferences?.hideLibraryReadySizeBadges ?? false,
  hideLibraryClassicsBadges: preferences?.hideLibraryClassicsBadges ?? false,
  hideSteamLibraryBadges: preferences?.hideSteamLibraryBadges ?? false,
  hideEpicLibraryBadges: preferences?.hideEpicLibraryBadges ?? false,
  hideLibraryAchievementProgress:
    preferences?.hideLibraryAchievementProgress ?? false,
  autoplayAnimatedArtwork: preferences?.autoplayAnimatedArtwork ?? false,
  persistFiltersAndSorting: preferences?.persistFiltersAndSorting ?? false,
});

export function SettingsContextContentGameplay() {
  const { t } = useTranslation("settings");
  const { updateUserPreferences } = useContext(settingsContext);
  const { hasActiveSubscription } = useUserDetails();
  const { showHydraCloudModal } = useSubscription();
  const { hash } = useLocation();
  const { isFeatureEnabled, Feature } = useFeature();
  const isScreenshotsEnabled = isFeatureEnabled(Feature.Screenshots);

  const userPreferences = useAppSelector(
    (state) => state.userPreferences.value
  );

  const [form, setForm] = useState(() => buildForm(userPreferences));
  const [showWaylandSouvenirsWarning, setShowWaylandSouvenirsWarning] =
    useState(false);
  useEffect(() => {
    if (!userPreferences) return;

    setForm(buildForm(userPreferences));
  }, [userPreferences]);

  useEffect(() => {
    if (hash !== "#achievement-souvenirs") return;

    const frameId = window.requestAnimationFrame(() => {
      const souvenirToggle = document.getElementById("achievement-souvenirs");
      souvenirToggle?.scrollIntoView({ block: "center" });
      souvenirToggle?.focus();
    });

    return () => window.cancelAnimationFrame(frameId);
  }, [hash, hasActiveSubscription]);

  const handleChange = (values: Partial<typeof form>) => {
    setForm((prev) => ({ ...prev, ...values }));
    updateUserPreferences(values);
  };

  const handleAchievementSouvenirsChange = () => {
    if (form.enableAchievementSouvenirs) {
      handleChange({ enableAchievementSouvenirs: false });
      return;
    }

    if (window.electron.isWayland) {
      setShowWaylandSouvenirsWarning(true);
      return;
    }

    handleChange({ enableAchievementSouvenirs: true });
  };

  const handleWaylandSouvenirsConfirm = () => {
    setShowWaylandSouvenirsWarning(false);
    handleChange({ enableAchievementSouvenirs: true });
  };

  return (
    <div className="settings-context-panel">
      <div className="settings-context-panel__group">
        <h3>{t("content_preferences")}</h3>

        <CheckboxField
          label={t("autoplay_trailers_on_game_page")}
          checked={form.autoplayGameTrailers}
          onChange={() =>
            handleChange({
              autoplayGameTrailers: !form.autoplayGameTrailers,
            })
          }
        />

        <CheckboxField
          label={t("disable_nsfw_alert")}
          checked={form.disableNsfwAlert}
          onChange={() =>
            handleChange({ disableNsfwAlert: !form.disableNsfwAlert })
          }
        />

        {isScreenshotsEnabled && (
          <CheckboxField
            label={t("screenshots_show_sensitive")}
            checked={form.showSensitiveScreenshots}
            onChange={() =>
              handleChange({
                showSensitiveScreenshots: !form.showSensitiveScreenshots,
              })
            }
          />
        )}

        <CheckboxField
          label={t("show_hidden_achievement_description")}
          checked={form.showHiddenAchievementsDescription}
          onChange={() =>
            handleChange({
              showHiddenAchievementsDescription:
                !form.showHiddenAchievementsDescription,
            })
          }
        />

        <CheckboxField
          label={t("enable_new_download_options_badges")}
          checked={form.enableNewDownloadOptionsBadges}
          onChange={() =>
            handleChange({
              enableNewDownloadOptionsBadges:
                !form.enableNewDownloadOptionsBadges,
            })
          }
        />

        <CheckboxField
          label={t("persist_filters_and_sorting")}
          checked={form.persistFiltersAndSorting}
          onChange={() =>
            handleChange({
              persistFiltersAndSorting: !form.persistFiltersAndSorting,
            })
          }
        />
      </div>

      <div className="settings-context-panel__group">
        <h3>{t("gameplay_metadata")}</h3>

        <CheckboxField
          label={
            <GuideLink article="steam-achievements">
              {t("enable_steam_achievements")}
            </GuideLink>
          }
          checked={form.enableSteamAchievements}
          onChange={() =>
            handleChange({
              enableSteamAchievements: !form.enableSteamAchievements,
            })
          }
        />

        {hasActiveSubscription ? (
          <CheckboxField
            id="achievement-souvenirs"
            label={t("enable_achievement_souvenirs")}
            checked={form.enableAchievementSouvenirs}
            onChange={handleAchievementSouvenirsChange}
          />
        ) : (
          <button
            type="button"
            className="settings-context-content-gameplay__hydra-cloud-row"
            onClick={() => showHydraCloudModal("achievements")}
          >
            <CheckboxField
              id="achievement-souvenirs"
              label={t("enable_achievement_souvenirs")}
              checked={false}
              disabled
              readOnly
            />

            <HydraCloudBadge />
          </button>
        )}

      </div>

      <div className="settings-context-panel__group">
        <h3>{t("library_appearance")}</h3>

        <CheckboxField
          label={t("hide_library_game_badges")}
          checked={form.hideLibraryGameBadges}
          onChange={() =>
            handleChange({
              hideLibraryGameBadges: !form.hideLibraryGameBadges,
            })
          }
        />

        <CheckboxField
          label={t("hide_library_ready_size_badges")}
          checked={form.hideLibraryReadySizeBadges}
          onChange={() =>
            handleChange({
              hideLibraryReadySizeBadges: !form.hideLibraryReadySizeBadges,
            })
          }
        />

        <CheckboxField
          label={t("hide_library_classics_badges")}
          checked={form.hideLibraryClassicsBadges}
          onChange={() =>
            handleChange({
              hideLibraryClassicsBadges: !form.hideLibraryClassicsBadges,
            })
          }
        />

        <CheckboxField
          label={t("hide_library_steam_badges")}
          checked={form.hideSteamLibraryBadges}
          onChange={() =>
            handleChange({
              hideSteamLibraryBadges: !form.hideSteamLibraryBadges,
            })
          }
        />

        <CheckboxField
          label={t("hide_library_epic_badges")}
          checked={form.hideEpicLibraryBadges}
          onChange={() =>
            handleChange({ hideEpicLibraryBadges: !form.hideEpicLibraryBadges })
          }
        />

        <CheckboxField
          label={t("hide_library_achievement_progress")}
          checked={form.hideLibraryAchievementProgress}
          onChange={() =>
            handleChange({
              hideLibraryAchievementProgress:
                !form.hideLibraryAchievementProgress,
            })
          }
        />

        <CheckboxField
          label={t("autoplay_animated_artwork")}
          checked={form.autoplayAnimatedArtwork}
          onChange={() =>
            handleChange({
              autoplayAnimatedArtwork: !form.autoplayAnimatedArtwork,
            })
          }
        />
      </div>

      <div className="settings-context-panel__group">
        <h3>{t("classics_appearance")}</h3>

        <CheckboxField
          label={t("hide_classics_bookmark")}
          checked={form.hideClassicsBookmark}
          onChange={() =>
            handleChange({
              hideClassicsBookmark: !form.hideClassicsBookmark,
            })
          }
        />

        <CheckboxField
          label={t("classics_use_hero_layout")}
          checked={form.classicsUseHeroLayout}
          onChange={() =>
            handleChange({
              classicsUseHeroLayout: !form.classicsUseHeroLayout,
            })
          }
        />
      </div>
      <ConfirmationModal
        visible={showWaylandSouvenirsWarning}
        title={t("wayland_souvenirs_warning_title")}
        descriptionText={t("wayland_souvenirs_warning_description")}
        cancelButtonLabel={t("wayland_souvenirs_warning_cancel")}
        confirmButtonLabel={t("wayland_souvenirs_warning_confirm")}
        clickOutsideToClose={false}
        onConfirm={handleWaylandSouvenirsConfirm}
        onClose={() => setShowWaylandSouvenirsWarning(false)}
      />
    </div>
  );
}
