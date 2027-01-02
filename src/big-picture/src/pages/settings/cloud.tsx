import { useCallback, useEffect, useState } from "react";

import { Button, Checkbox } from "../../components";
import { SettingsSection } from "./settings-section";

type CloudConfig = {
  provider?: "hydra" | "google";
  autoBackup?: boolean;
  syncBeforeLaunch?: boolean;
  backupScreenshots?: boolean;
  backupRecordings?: boolean;
  backupAchievements?: boolean;
  backupSouvenirs?: boolean;
};

type CloudAccountStatus = {
  google?: boolean;
  googleConfigured?: boolean;
};

interface CloudSettingsSectionProps {
  className?: string;
}

export function CloudSettingsSection({
  className,
}: Readonly<CloudSettingsSectionProps>) {
  const [config, setConfig] = useState<CloudConfig>({ provider: "hydra" });
  const [account, setAccount] = useState<CloudAccountStatus>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    const [nextConfig, nextAccount] = await Promise.all([
      globalThis.window.electron.ipcRenderer.invoke("krysta:cloud-config"),
      globalThis.window.electron.ipcRenderer.invoke("krysta:cloud-account-status"),
    ]);
    setConfig((nextConfig as CloudConfig | null) ?? { provider: "hydra" });
    setAccount((nextAccount as CloudAccountStatus | null) ?? {});
  }, []);

  useEffect(() => {
    void refresh().catch((cause: unknown) => {
      setError(cause instanceof Error ? cause.message : String(cause));
    });
  }, [refresh]);

  const run = async (operation: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await operation();
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const setProvider = (provider: "hydra" | "google") =>
    run(() =>
      globalThis.window.electron.ipcRenderer.invoke(
        "krysta:cloud-provider",
        provider
      )
    );

  const setToggle = (
    channel: string,
    enabled: boolean,
    field?: string
  ) =>
    run(() =>
      field
        ? globalThis.window.electron.ipcRenderer.invoke(
            channel,
            field,
            enabled
          )
        : globalThis.window.electron.ipcRenderer.invoke(channel, enabled)
    );

  return (
    <div className={className ? `cloud-settings-section ${className}` : "cloud-settings-section"}>
      <SettingsSection
        title="Cloud"
        description="Choose where Krysta stores game saves and selected library data."
      >
        <div className="cloud-settings-section__content">
          <div className="cloud-settings-section__providers">
            <Button
              variant={config.provider === "hydra" ? "primary" : "secondary"}
              disabled={busy}
              onClick={() => void setProvider("hydra")}
            >
              Hydra Cloud
            </Button>
            <Button
              variant={config.provider === "google" ? "primary" : "secondary"}
              disabled={busy}
              onClick={() => void setProvider("google")}
            >
              Google Drive
            </Button>
          </div>

          <p>
            Google Drive:{" "}
            {account.google
              ? "connected"
              : account.googleConfigured
                ? "ready to connect"
                : "OAuth Desktop setup required"}
          </p>
          {!account.google ? (
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void run(() =>
                  globalThis.window.electron.ipcRenderer.invoke(
                    "krysta:cloud-google-connect"
                  )
                )
              }
            >
              Connect Google Drive
            </Button>
          ) : (
            <div className="cloud-settings-section__providers">
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() =>
                  void run(() =>
                    globalThis.window.electron.ipcRenderer.invoke(
                      "krysta:cloud-google-test"
                    )
                  )
                }
              >
                Test connection
              </Button>
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() =>
                  void run(() =>
                    globalThis.window.electron.ipcRenderer.invoke(
                      "krysta:cloud-account-disconnect",
                      "google"
                    )
                  )
                }
              >
                Disconnect
              </Button>
            </div>
          )}

          <Checkbox
            id="cloud-auto-backup"
            focusId="cloud-auto-backup"
            label="Automatically back up selected data"
            checked={config.autoBackup === true}
            onChange={(checked) =>
              void setToggle("krysta:cloud-auto", checked)
            }
          />
          <Checkbox
            id="cloud-sync-before-launch"
            focusId="cloud-sync-before-launch"
            label="Sync before launching a game"
            checked={config.syncBeforeLaunch === true}
            onChange={(checked) =>
              void setToggle("krysta:cloud-sync-before-launch", checked)
            }
          />
          {config.provider === "google" ? (
            <>
              <Checkbox
                id="cloud-backup-achievements"
                focusId="cloud-backup-achievements"
                label="Back up achievements"
                checked={config.backupAchievements !== false}
                onChange={(checked) =>
                  void setToggle("krysta:cloud-selection", checked, "backupAchievements")
                }
              />
              <Checkbox
                id="cloud-backup-souvenirs"
                focusId="cloud-backup-souvenirs"
                label="Back up achievement media"
                checked={config.backupSouvenirs !== false}
                onChange={(checked) =>
                  void setToggle("krysta:cloud-selection", checked, "backupSouvenirs")
                }
              />
              <Checkbox
                id="cloud-backup-screenshots"
                focusId="cloud-backup-screenshots"
                label="Back up screenshots"
                checked={config.backupScreenshots === true}
                onChange={(checked) =>
                  void setToggle("krysta:cloud-media", checked, "backupScreenshots")
                }
              />
              <Checkbox
                id="cloud-backup-recordings"
                focusId="cloud-backup-recordings"
                label="Back up recordings"
                checked={config.backupRecordings === true}
                onChange={(checked) =>
                  void setToggle("krysta:cloud-media", checked, "backupRecordings")
                }
              />
            </>
          ) : null}
          {error ? <p role="alert">{error}</p> : null}
        </div>
      </SettingsSection>
    </div>
  );
}
