import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

type Props = {
  shop: string;
  objectId: string;
  executablePath?: string | null;
};

export function KrystaInstalledVersion({ shop, objectId, executablePath }: Props) {
  const { i18n } = useTranslation();
  const pl = i18n.language.startsWith("pl");
  const [version, setVersion] = useState<{value: string; build: boolean} | null>(null);
  useEffect(() => {
    let active = true;
    setVersion(null);
    // One local read when opening a game. No interval or network update check.
    void window.electron.krystaGameWatchGet(shop, objectId).then(watch => {
      if (!active || !watch) return;
      const local = watch.installedVersion?.trim();
      const build = shop === "steam" ? watch.steamBuildId?.trim() : undefined;
      if (local) setVersion({value:local,build:false});
      else if (build && /^\d+$/.test(build)) setVersion({value:build,build:true});
    }).catch(() => {});
    return () => {active = false;};
  }, [shop, objectId, executablePath]);

  if (!version && !executablePath) return null;
  const label = version?.build ? "Steam Build ID" : pl ? "Wersja" : "Version";
  const detail = version
    ? (version.build ? "Steam Build ID: " : pl ? "Wykryta wersja lokalna: " : "Detected local version: ") + version.value
    : pl ? "Nie wykryto numeru wersji lokalnej" : "Local version not detected";
  return (
    <span className="game-details__cloud-sync-button game-details__installed-version" title={detail}>
      <span>{label}: {version?.value ?? "—"}</span>
    </span>
  );
}
