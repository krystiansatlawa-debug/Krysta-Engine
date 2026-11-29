import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, CheckboxField, SelectField } from "@renderer/components";
import { SettingsControllerShortcut } from "./settings-screenshots-gamepad";

type State = Awaited<ReturnType<typeof window.electron.krystaRecordingsState>>;
type Settings = State["settings"];

export function SettingsAchievementRecordings() {
  const { t, i18n } = useTranslation("controller_shortcuts");
  const pl = i18n.language.startsWith("pl");
  const [state, setState] = useState<State | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void window.electron
      .krystaRecordingsState()
      .then((value) => {
        if (active) setState(value);
      })
      .catch((e) => {
        if (active) setError(String(e));
      });
    return () => {
      active = false;
    };
  }, []);

  const update = async (patch: Partial<Settings>) => {
    if (!state || busy) return;
    setBusy(true);
    setError("");
    try {
      await window.electron.krystaRecordingsSettings({
        ...state.settings,
        ...patch,
      });
      setState(await window.electron.krystaRecordingsState());
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const chooseFolder = async (reset = false) => {
    setBusy(true);
    setError("");
    try {
      await window.electron.krystaRecordingsChooseFolder(reset);
      setState(await window.electron.krystaRecordingsState());
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  const disabled = !state?.supported || busy;
  return (
    <div className="settings-context-panel__group">
      <h3>{pl ? "Nagrywanie osiągnięć" : "Achievement recording"}</h3>
      <CheckboxField
        label={
          pl
            ? "Włącz nagrywanie gier ręcznie i przy osiągnięciach"
            : "Enable game recording (manual hotkey and achievements)"
        }
        checked={state?.settings.enabled ?? false}
        disabled={disabled}
        onChange={() => void update({ enabled: !state?.settings.enabled })}
      />
      <SelectField
        className="settings-screenshots__select"
        label={pl ? "Długość nagrania" : "Recording duration"}
        value={String(state?.settings.seconds ?? 15)}
        options={[5, 10, 15, 30, 45, 60].map((n) => ({
          key: String(n),
          value: String(n),
          label: n + " s",
        }))}
        disabled={disabled || !state?.settings.enabled}
        onChange={(event) =>
          void update({ seconds: Number(event.target.value) })
        }
      />
      {(
        [
          {
            key: "preSeconds",
            label: pl ? "Bufor powtórki (Alt+F10)" : "Replay buffer (Alt+F10)",
            values: [0, 5, 10, 15, 30, 60, 120, 300],
            suffix: " s",
          },
          {
            key: "quality",
            label: pl ? "Rozdzielczość (maks.)" : "Resolution (max)",
            values: [720, 1080, 1440, 2160],
            suffix: "p",
          },
          {
            key: "fps",
            label: pl ? "Liczba klatek (maks.)" : "Frame rate (max)",
            values: [30, 60, 120],
            suffix: " FPS",
          },
        ] as const
      ).map((field) => (
        <SelectField
          key={field.key}
          className="settings-screenshots__select"
          label={field.label}
          value={String(state?.settings[field.key] ?? field.values[0])}
          options={field.values.map((n) => ({
            key: String(n),
            value: String(n),
            label:
              field.key === "preSeconds" && n === 0
                ? pl
                  ? "0 s (mniejsze obciążenie)"
                  : "0 s (lower overhead)"
                : n + field.suffix,
          }))}
          disabled={disabled || !state?.settings.enabled}
          onChange={(event) =>
            void update({ [field.key]: Number(event.target.value) })
          }
        />
      ))}
      <SelectField className="settings-screenshots__select" label={pl?"Kodek sprzętowy":"Hardware codec"} value={state?.settings.codec??"auto"} options={[{key:"auto",value:"auto",label:"Auto"},{key:"avc",value:"avc",label:"H.264"},{key:"hevc",value:"hevc",label:"HEVC / H.265"},{key:"av1",value:"av1",label:"AV1"}]} disabled={disabled||!state?.settings.enabled} onChange={e=>void update({codec:e.target.value as "auto"|"avc"|"hevc"|"av1"})}/>
      <CheckboxField label={pl?"Tylko enkoder sprzętowy (minimalne obciążenie CPU)":"Hardware encoder only (low CPU overhead)"} checked={state?.settings.hardwareOnly??true} disabled={disabled||!state?.settings.enabled} onChange={()=>void update({hardwareOnly:!(state?.settings.hardwareOnly??true)})}/>
      <small>{pl?"Brak limitu rozmiaru nagrań w Kryście; wymagane wolne miejsce na dysku. Dostępność kodeka i 120 FPS zależy od sprzętu.":"No Krysta recording size limit; free disk space required. Codec and 120 FPS availability depends on hardware."}</small>
      <SelectField
        className="settings-screenshots__select"
        label={
          pl
            ? "Skrót START/STOP ręcznego nagrywania"
            : "Manual recording START/STOP hotkey"
        }
        value={state?.settings.hotkey ?? "F9"}
        options={[
          "",
          "Control+Shift+F9",
          "Control+Shift+F8",
          "Alt+F9",
          "F9",
        ].map((h) => ({
          key: h || "disabled",
          value: h,
          label:
            h.replace("Control", "Ctrl") || (pl ? "Wyłączony" : "Disabled"),
        }))}
        disabled={disabled || !state?.settings.enabled}
        onChange={(e) => void update({ hotkey: e.target.value })}
      />
      {state?.shortcutError && (
        <small role="alert">
          {pl
            ? "Skrót zajęty. Wybierz inny."
            : "Hotkey unavailable. Choose another."}
        </small>
      )}
      <SettingsControllerShortcut
        label={t("recording_label")}
        hint={t("recording_hint")}
        combo={state?.settings.controllerCombo ?? []}
        disabled={disabled || !state?.settings.enabled}
        onChange={(controllerCombo) => update({ controllerCombo })}
        reset={{ label: t("clear"), buttons: [] }}
      />
      <CheckboxField
        label={pl ? "Nagrywaj dźwięk systemowy" : "Record system audio"}
        checked={state?.settings.audio ?? false}
        disabled={disabled || !state?.settings.enabled}
        onChange={() => void update({ audio: !state?.settings.audio })}
      />
      <CheckboxField label={pl?"Nagrywaj mikrofon (opcjonalnie)":"Record microphone (optional)"} checked={state?.settings.microphone??false} disabled={disabled||!state?.settings.enabled} onChange={()=>void update({microphone:!state?.settings.microphone})}/>
      {state?.replayShortcutError && <small role="alert">{pl?"Alt+F10 jest zajęty. Powtórka nie będzie dostępna z klawiatury.":"Alt+F10 is unavailable."}</small>}
      <small>{pl?"F9: start/stop nagrywania. Alt+F10: zapis ostatniej chwili, gdy bufor jest włączony.":"F9: start/stop. Alt+F10: save the recent replay when enabled."}</small>
      <div>
        <small>
          {pl ? "Folder nagrań" : "Recordings folder"}: {state?.folder ?? "—"}
        </small>
        <div
          style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}
        >
          <Button
            theme="outline"
            disabled={disabled}
            onClick={() => void chooseFolder()}
          >
            {pl ? "Zmień folder" : "Change folder"}
          </Button>
          <Button
            theme="outline"
            disabled={disabled}
            onClick={() => void chooseFolder(true)}
          >
            {pl ? "Przywróć domyślny" : "Reset folder"}
          </Button>
        </div>
      </div>
      <small>
        {pl
          ? "Bufor działa wyłącznie podczas gry w rozpoznanym aktywnym oknie. Zapis obejmuje do wybranej liczby sekund przed zdarzeniem (w zależności od gotowości bufora) oraz wybraną długość po nim. Nagrania nie mają limitu rozmiaru narzuconego przez Krystę; wymagane jest wolne miejsce na dysku. Zmiana folderu nie przenosi wcześniejszych plików. Dźwięk systemowy może zawierać inne aplikacje, mikrofon jest nagrywany tylko po jego włączeniu."
          : "The replay buffer is active only in an identified foreground game. Clips contain up to the selected pre-event time depending on buffer readiness, plus the selected post-event duration. Recordings have no Krysta-imposed size cap; free disk space is required. Changing folders does not move existing files. System audio may include other apps; microphone is recorded only if enabled."}
      </small>
      {state && !state.supported && (
        <small>
          {pl
            ? "Funkcja dostępna tylko na Windows."
            : "Available on Windows only."}
        </small>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
