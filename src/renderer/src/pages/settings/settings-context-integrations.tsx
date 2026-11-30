import { useTranslation } from "react-i18next";
import { useState } from "react";
import { Button } from "@renderer/components";
import { SettingsDebrid } from "./settings-debrid";
import { SettingsRetroAchievements } from "./settings-retroachievements";
import { SettingsSteam } from "./settings-steam";
import { SettingsUbisoft } from "./settings-ubisoft";
import { SettingsRockstar } from "./settings-rockstar";
import { SettingsEpic } from "./settings-epic";

export function SettingsContextIntegrations() {
  const { t,i18n } = useTranslation("settings");
  const pl=i18n.language.startsWith("pl");
  const [detected,setDetected]=useState<Awaited<ReturnType<typeof window.electron.krystaEfxlveInstalledGames>>|null>(null);
  const [scanning,setScanning]=useState(false);
  const [failed,setFailed]=useState(false);
  const scan=async()=>{
    setScanning(true);setFailed(false);
    try {setDetected(await window.electron.krystaEfxlveInstalledGames());}
    catch {setDetected(null);setFailed(true);}
    finally {setScanning(false);}
  };
  const labels={ea:"EA App",ubisoft:"Ubisoft Connect",battlenet:"Battle.net"};

  return (
    <div className="settings-context-panel">
      <div className="settings-context-panel__group">
        <SettingsSteam />
        <SettingsEpic />
        <SettingsUbisoft />
        <SettingsRockstar />
        <SettingsRetroAchievements />
        <section style={{display:"grid",gap:8}}>
          <h3>{pl?"Wykrywanie gier Efxlve (test)":"Efxlve game detection (test)"}</h3>
          <small>{pl?"Sprawdza zainstalowane gry EA, Ubisoft i Battle.net bez logowania. Nie importuje ich automatycznie.":"Checks installed EA, Ubisoft and Battle.net games without signing in. Does not import them automatically."}</small>
          <Button theme="outline" disabled={scanning} onClick={()=>void scan()}>{scanning?(pl?"Skanowanie…":"Scanning…"):(pl?"Wykryj zainstalowane gry":"Detect installed games")}</Button>
          {failed&&<small role="alert">{pl?"Nie udało się wykonać skanowania. Zamknij grę i spróbuj ponownie.":"Scan failed. Close the game and retry."}</small>}
          {detected&&<div>{detected.length===0?(pl?"Nie znaleziono gier.":"No games found."):detected.map(game=><div key={`${game.store}:${game.id}:${game.installPath}`} style={{padding:"6px 0"}}><strong>{game.name}</strong> · {labels[game.store]}<div style={{fontSize:12,overflowWrap:"anywhere"}}>{game.installPath}</div></div>)}</div>}
        </section>
      </div>

      <hr className="settings-context-panel__divider" />

      <div className="settings-context-panel__group">
        <h3>{t("debrid_services")}</h3>
        <SettingsDebrid />
      </div>
    </div>
  );
}
