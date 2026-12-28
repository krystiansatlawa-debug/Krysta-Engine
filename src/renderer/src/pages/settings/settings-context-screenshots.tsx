import { useCallback, useContext, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { FileDirectoryIcon, HistoryIcon } from "@primer/octicons-react";
import { useLocation, useNavigate } from "react-router-dom";

import {
  Button,
  CheckboxField,
  SelectField,
  TextField,
} from "@renderer/components";
import { settingsContext } from "@renderer/context";
import { useAppSelector } from "@renderer/hooks";
import { useScreenshotInputStatus } from "@renderer/hooks/use-screenshot-input-status";
import { logger } from "@renderer/logger";
import {
  HIDE_COMMUNITY_SCREENSHOTS_SETTING_ID,
  SCREENSHOT_VISIBILITY_OPTIONS,
  resolveScreenshotPreferences,
} from "@shared";
import type {
  ProfileVisibility,
  ScreenshotGamepadButton,
  ScreenshotHotkeyBinding,
  ScreenshotInputStatus,
  UserPreferences,
} from "@types";

import { SettingsScreenshotsHotkey } from "./settings-screenshots-hotkey";
import { SettingsScreenshotsGamepad } from "./settings-screenshots-gamepad";

import "./settings-context-screenshots.scss";
import { SettingsAchievementRecordings } from "./settings-achievement-recordings";

const isScreenshotVisibility = (value: string): value is ProfileVisibility =>
  SCREENSHOT_VISIBILITY_OPTIONS.includes(value as ProfileVisibility);

function ScreenshotInputStatusLine({
  status,
}: Readonly<{ status: ScreenshotInputStatus | null }>) {
  const { t } = useTranslation("settings");
  const { t: tInput } = useTranslation("screenshots_input");

  if (!status) return null;

  const hint = status.hint ? tInput(status.hint) : null;

  if (status.keyboardBackend === "unavailable") {
    return (
      <small className="settings-screenshots__input-status settings-screenshots__input-status--unavailable">
        {t("screenshots_input_unavailable")}
        {hint && (
          <span className="settings-screenshots__input-hint">{hint}</span>
        )}
      </small>
    );
  }

  if (status.active) {
    return (
      <small className="settings-screenshots__input-status settings-screenshots__input-status--active">
        {t("screenshots_input_active")}
        {hint && (
          <span className="settings-screenshots__input-hint">{hint}</span>
        )}
      </small>
    );
  }

  return (
    <small className="settings-screenshots__input-status">
      {t("screenshots_input_idle")}
      {hint && <span className="settings-screenshots__input-hint">{hint}</span>}
    </small>
  );
}

export function SettingsContextScreenshots() {
  const { t, i18n } = useTranslation("settings");
  const pl = i18n.language.startsWith("pl");
  const { t: tCapture } = useTranslation("screenshots_capture");
  const { updateUserPreferences } = useContext(settingsContext);
  const inputStatus = useScreenshotInputStatus();
  const { hash, search } = useLocation();
  const requestedSection = new URLSearchParams(search).get("media");
  const navigate = useNavigate();

  const userPreferences = useAppSelector(
    (state) => state.userPreferences.value
  );

  const [form, setForm] = useState(() =>
    resolveScreenshotPreferences(userPreferences)
  );
  const [screenshotsPath, setScreenshotsPath] = useState("");
  const [souvenirPath,setSouvenirPath]=useState("");
  const [folderError,setFolderError]=useState(false);
  const [folderBusy,setFolderBusy]=useState(false);
  const [captureSection, setCaptureSection] = useState<
    "screenshots" | "recordings" | "library"
  >(() =>
    requestedSection === "recordings" || requestedSection === "library"
      ? requestedSection
      : "screenshots"
  );

  useEffect(() => {
    if (
      requestedSection === "recordings" ||
      requestedSection === "screenshots" ||
      requestedSection === "library"
    ) {
      setCaptureSection(requestedSection);
    }
  }, [requestedSection]);

  useEffect(() => {
    if (!userPreferences) return;

    setForm(resolveScreenshotPreferences(userPreferences));
  }, [userPreferences]);

  useEffect(() => {
    window.electron
      .getScreenshotsFolderPath()
      .then(setScreenshotsPath)
      .catch((error) =>
        logger.error("Failed to read the screenshots folder", error)
      );
  }, []);

  useEffect(() => {
    if (hash !== `#${HIDE_COMMUNITY_SCREENSHOTS_SETTING_ID}`) return;

    const frameId = window.requestAnimationFrame(() => {
      const toggle = document.getElementById(
        HIDE_COMMUNITY_SCREENSHOTS_SETTING_ID
      );
      toggle?.scrollIntoView({ block: "center" });
      toggle?.focus({ focusVisible: true } as FocusOptions);
      navigate({ search }, { replace: true });
    });

    return () => window.cancelAnimationFrame(frameId);
  }, [hash, navigate, search]);

  const savePreferences = useCallback(
    (
      formValues: Partial<typeof form>,
      preferenceValues: Partial<UserPreferences>
    ) => {
      setForm((previous) => ({ ...previous, ...formValues }));
      void updateUserPreferences(preferenceValues);
    },
    [updateUserPreferences]
  );

  const handleHotkeyChange = useCallback(
    (hotkey: ScreenshotHotkeyBinding) =>
      savePreferences({ hotkey }, { screenshotHotkey: hotkey }),
    [savePreferences]
  );

  const handleGamepadComboChange = useCallback(
    (gamepadCombo: ScreenshotGamepadButton[]) =>
      savePreferences(
        { gamepadCombo },
        { screenshotGamepadCombo: gamepadCombo }
      ),
    [savePreferences]
  );

  const handleChooseScreenshotsPath = async () => {
    const { canceled, filePaths } = await window.electron.showOpenDialog({
      defaultPath: screenshotsPath || undefined,
      properties: ["openDirectory"],
    });
    const selectedPath = filePaths[0];

    if (canceled || !selectedPath) return;

    setScreenshotsPath(selectedPath);
    await updateUserPreferences({ screenshotsFolderPath: selectedPath });
  };

  const handleResetScreenshotsPath = async () => {
    await updateUserPreferences({ screenshotsFolderPath: undefined });
    setScreenshotsPath(await window.electron.getScreenshotsFolderPath());
  };

  const handleOpenScreenshotsFolder = async () => {
    try {
      await window.electron.openScreenshotsFolder();
    } catch (error) {
      logger.error("Failed to open the screenshots folder", error);
    }
  };

  useEffect(()=>{
    let active=true;
    void window.electron.getScreenshotsPath().then(value=>{if(active)setSouvenirPath(value);}).catch(error=>logger.error("Failed to read achievement screenshot folder",error));
    return ()=>{active=false;};
  },[userPreferences?.achievementScreenshotsPath]);
  const manageSouvenirFolder=async(action:"choose"|"reset"|"open")=>{
    setFolderBusy(true);
    setFolderError(false);
    try {
      if(action==="choose"){
        const result=await window.electron.showOpenDialog({defaultPath:souvenirPath||undefined,properties:["openDirectory"]});
        if(result.canceled||!result.filePaths[0])return;
        await updateUserPreferences({achievementScreenshotsPath:result.filePaths[0]});
        setSouvenirPath(result.filePaths[0]);
      }else if(action==="reset"){
        await updateUserPreferences({achievementScreenshotsPath:undefined});
        setSouvenirPath(await window.electron.getScreenshotsPath());
      }else{
        await window.electron.openFolder(souvenirPath || await window.electron.getScreenshotsPath());
      }
    }catch(error){setFolderError(true);logger.error("Failed to manage achievement screenshot folder",error);}
    finally{setFolderBusy(false);}
  };
  const hasCustomScreenshotsPath = Boolean(
    userPreferences?.screenshotsFolderPath
  );
  const isCaptureDisabled = !form.enabled;

  const visibilityOptions = SCREENSHOT_VISIBILITY_OPTIONS.map((visibility) => ({
    key: visibility,
    value: visibility,
    label: tCapture(`visibility_${visibility.toLowerCase()}`),
  }));

  return (
    <div className="settings-context-panel settings-screenshots">
      <nav
        className="settings-screenshots__section-tabs"
        aria-label={pl ? "Ustawienia multimediów" : "Media settings"}
      >
        {(["screenshots", "recordings", "library"] as const).map((section) => (
          <button
            key={section}
            type="button"
            aria-pressed={captureSection === section}
            onClick={() => setCaptureSection(section)}
          >
            {section === "screenshots"
              ? pl
                ? "Zrzuty ekranu"
                : "Screenshots"
              : section === "recordings"
                ? pl
                  ? "Nagrania"
                  : "Recordings"
                : pl
                  ? "Galeria i prywatność"
                  : "Gallery and privacy"}
          </button>
        ))}
      </nav>
      {captureSection === "screenshots" && (
        <>
        <div className="settings-context-panel__group">
          <h3>{t("screenshots_capture_group")}</h3>

          <CheckboxField
            label={t("screenshots_enable")}
            checked={form.enabled}
            onChange={() =>
              savePreferences(
                { enabled: !form.enabled },
                { screenshotsEnabled: !form.enabled }
              )
            }
          />

          {Boolean((globalThis as typeof globalThis & { __TAURI__?: unknown }).__TAURI__) && (
            <CheckboxField label={pl ? "Automatyczne zdjęcie przy nowym osiągnięciu" : "Capture an automatic screenshot on a new achievement"} checked={Boolean((userPreferences as (UserPreferences & { achievementScreenshotEnabled?: boolean }) | null)?.achievementScreenshotEnabled)} disabled={isCaptureDisabled}
              onChange={() => void updateUserPreferences({ achievementScreenshotEnabled: !(userPreferences as (UserPreferences & { achievementScreenshotEnabled?: boolean }) | null)?.achievementScreenshotEnabled } as Partial<UserPreferences>)} />
          )}

          <SettingsScreenshotsHotkey
            binding={form.hotkey}
            disabled={isCaptureDisabled}
            onChange={handleHotkeyChange}
          />

          <ScreenshotInputStatusLine status={inputStatus} />

          <details className="settings-screenshots__advanced">
            <summary>
              {pl
                ? "Dodatkowe opcje zdjęć (pad, dźwięk, powiadomienia)"
                : "Extra capture options (gamepad, sound, notifications)"}
            </summary>
            <div className="settings-context-panel__group">
              <CheckboxField
                label={t("screenshots_gamepad_enable")}
                checked={form.gamepadEnabled}
                disabled={isCaptureDisabled}
                onChange={() =>
                  savePreferences(
                    { gamepadEnabled: !form.gamepadEnabled },
                    { screenshotGamepadEnabled: !form.gamepadEnabled }
                  )
                }
              />

              <SettingsScreenshotsGamepad
                combo={form.gamepadCombo}
                disabled={isCaptureDisabled || !form.gamepadEnabled}
                onChange={handleGamepadComboChange}
              />

              <CheckboxField
                label={t("screenshots_capture_sound")}
                checked={form.captureSoundEnabled}
                disabled={isCaptureDisabled}
                onChange={() =>
                  savePreferences(
                    { captureSoundEnabled: !form.captureSoundEnabled },
                    { screenshotCaptureSoundEnabled: !form.captureSoundEnabled }
                  )
                }
              />

              <CheckboxField
                label={t("screenshots_toast")}
                checked={form.toastEnabled}
                disabled={isCaptureDisabled}
                onChange={() =>
                  savePreferences(
                    { toastEnabled: !form.toastEnabled },
                    { screenshotToastEnabled: !form.toastEnabled }
                  )
                }
              />
            </div>
          </details>
        </div>
          <div className="settings-context-panel__group">
            <h3>{pl ? "Folder zwykłych zrzutów ekranu" : "Game screenshot folder"}</h3>

            <div className="settings-screenshots__folder">
              <TextField
                label={t("screenshots_directory")}
                value={screenshotsPath}
                readOnly
                disabled
                rightContent={
                  <>
                    <Button
                      theme="outline"
                      onClick={handleChooseScreenshotsPath}
                    >
                      <FileDirectoryIcon size={14} />
                      {t("change_screenshots_directory")}
                    </Button>
                    {hasCustomScreenshotsPath && (
                      <Button
                        className="settings-screenshots__icon-button"
                        theme="outline"
                        tooltip={t("reset_screenshots_directory")}
                        aria-label={t("reset_screenshots_directory")}
                        onClick={handleResetScreenshotsPath}
                      >
                        <HistoryIcon size={14} />
                      </Button>
                    )}
                  </>
                }
              />

              <Button
                className="settings-screenshots__open-folder"
                theme="outline"
                onClick={handleOpenScreenshotsFolder}
              >
                <FileDirectoryIcon size={14} />
                {t("open_screenshots_directory")}
              </Button>
            </div>
          </div>
          <div className="settings-context-panel__group">
            <h3>{pl?"Folder zdjęć z osiągnięć i pamiątek":"Achievement screenshot and souvenir folder"}</h3>
            <div className="settings-screenshots__folder">
              <TextField label={t("screenshots_directory")} value={souvenirPath} readOnly disabled rightContent={<>
                <Button theme="outline" disabled={folderBusy} onClick={()=>void manageSouvenirFolder("choose")}><FileDirectoryIcon size={14}/>{t("change_screenshots_directory")}</Button>
                {userPreferences?.achievementScreenshotsPath && <Button className="settings-screenshots__icon-button" theme="outline" disabled={folderBusy} tooltip={t("reset_screenshots_directory")} aria-label={t("reset_screenshots_directory")} onClick={()=>void manageSouvenirFolder("reset")}><HistoryIcon size={14}/></Button>}
              </>}/>
              <Button className="settings-screenshots__open-folder" theme="outline" disabled={folderBusy} onClick={()=>void manageSouvenirFolder("open")}><FileDirectoryIcon size={14}/>{t("open_screenshots_directory")}</Button>
              {folderError && <small role="alert">{pl?"Nie udało się wykonać operacji na folderze.":"Could not manage the folder."}</small>}
            </div>
            <small>{pl?"Zmiana folderu dotyczy nowych zdjęć i nie przenosi istniejących plików.":"Changing folders affects new captures and does not move existing files."}</small>
          </div>
        </>
      )}

      {captureSection === "recordings" && (
        <div className="settings-context-panel__group">
          <h3>{pl ? "Nagrywanie osiągnięć" : "Achievement recordings"}</h3>
          <SettingsAchievementRecordings />
        </div>
      )}

      {captureSection === "library" && (
        <>
          <div className="settings-context-panel__group">
            <h3>{t("screenshots_upload_group")}</h3>

            <SelectField
              className="settings-screenshots__select"
              label={t("screenshots_default_visibility")}
              value={form.defaultVisibility}
              options={visibilityOptions}
              onChange={(event) => {
                const { value } = event.target;
                if (!isScreenshotVisibility(value)) return;

                savePreferences(
                  { defaultVisibility: value },
                  { screenshotDefaultVisibility: value }
                );
              }}
            />
          </div>

          <div className="settings-context-panel__group">
            <h3>{t("screenshots_community_group")}</h3>

            <CheckboxField
              id={HIDE_COMMUNITY_SCREENSHOTS_SETTING_ID}
              label={t("screenshots_hide_community")}
              checked={form.hideCommunity}
              onChange={() =>
                savePreferences(
                  { hideCommunity: !form.hideCommunity },
                  { hideCommunityScreenshots: !form.hideCommunity }
                )
              }
            />
          </div>


        </>
      )}
    </div>
  );
}
