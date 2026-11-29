import { useContext, useEffect, useState } from "react";
import { gameDetailsContext } from "@renderer/context";
import { useTranslation } from "react-i18next";
import { Button } from "@renderer/components";
import "./krysta-game-cloud.scss";

type Entry = { id: string; createdAt: string; files: number; kind?: string; deviceId?: string; location?: "local" | "cloud" | "both" };
function cloudDiagnostic(error:string):string {
  const rules: [RegExp,string][] = [
    [/KRYSTA_INTEGRITY|incomplete cloud save|backup file missing/i,"Kopia jest niekompletna lub uszkodzona. Wybierz wcześniejszą wersję w historii."],
    [/SAVE_CONFLICT/i,"Wykryto konflikt zapisów. Porównaj wersje i wybierz właściwą kopię."],
    [/KRYSTA_NO_SAVE_FILES|no save files detected/i,"Nie wykryto zapisów gry. Uruchom grę, utwórz zapis i zamknij ją przed ponowną próbą."],
    [/invalid_grant|refresh token|401|cannot decrypt cloud credentials/i,"Nie można potwierdzić autoryzacji. Sprawdź połączenie konta w Ustawienia → Krysta Cloud i zaloguj się ponownie, jeśli potrzeba."],
    [/403|permission|forbidden/i,"Brak dostępu lub ograniczenie usługi. Sprawdź uprawnienia konta i dostępne miejsce."],
    [/429|rate limit/i,"Przekroczono limit zapytań. Odczekaj kilka minut i ponów próbę."],
    [/507|quota|storage full|ENOSPC/i,"Brakuje miejsca na dane. Sprawdź wolne miejsce na dysku i w chmurze."],
    [/cloud account changed|cloud provider changed/i,"Zmieniono konto lub dostawcę. Wybierz właściwe konto i ponów operację."],
    [/close the game|KRYSTA_CLOUD_PAUSED/i,"Zamknij grę przed synchronizacją. Game Boost ogranicza operacje w tle."],
    [/timeout|network|fetch failed|offline|502|503|504/i,"Problem z połączeniem lub usługą chmury. Sprawdź internet i spróbuj ponownie."],
    [/save destination not recognized/i,"Nie rozpoznano lokalizacji zapisów. Uruchom grę na tym komputerze i utwórz zapis przed przywracaniem."],
    [/64 MB|too large|exceeds/i,"Kopia przekracza obsługiwany limit rozmiaru. Sprawdź pliki zapisów."]
  ];
  return rules.find(([pattern])=>pattern.test(error))?.[1] ?? "Nie udało się wykonać operacji. Sprawdź ustawienia chmury i ponów próbę.";
}
export function KrystaGameCloud({
  shop,
  objectId,
}: {
  shop: string;
  objectId: string;
}) {
  const { i18n } = useTranslation();
  const pl = i18n.language.startsWith("pl");
  const {shopDetails}=useContext(gameDetailsContext);
  const steamCloud=shop==="steam" && !!shopDetails?.categories?.some(category=>category.id===23);
  const [cfg, setCfg] = useState<{ provider: string; folder?: string; autoBackup?:boolean; syncBeforeLaunch?:boolean } | null>(
    null
  );
  const [selection,setSelection]=useState<Awaited<ReturnType<typeof window.electron.krystaCloudSelection>> | null>(null);
  const [artworkStatus,setArtworkStatus]=useState<Awaited<ReturnType<typeof window.electron.krystaArtworkStatus>>>("waiting");
  useEffect(()=>{let active=true;const refresh=()=>{void window.electron.krystaArtworkStatus(shop,objectId).then(v=>{if(active)setArtworkStatus(v);}).catch(()=>{if(active)setArtworkStatus("unavailable");});};refresh();const timer=setInterval(refresh,30000);return()=>{active=false;clearInterval(timer);};},[shop,objectId,selection]);
  const [selectionBusy,setSelectionBusy]=useState(false);
  const [selectionError,setSelectionError]=useState(false);
  useEffect(()=>{
    let active=true;
    setSelection(null);
    setSelectionError(false);
    void window.electron.krystaCloudSelection(shop,objectId).then(value=>{if(active)setSelection(value);}).catch(()=>{if(active)setSelectionError(true);});
    return ()=>{active=false;};
  },[shop,objectId]);
  const changeSelection=async(kind:string,value:boolean|null)=>{
    setSelectionBusy(true);setSelectionError(false);
    try {setSelection(await window.electron.krystaCloudGameSelection(shop,objectId,kind,value));}
    catch {setSelectionError(true);}
    finally {setSelectionBusy(false);}
  };
  const [savePaths,setSavePaths]=useState<Awaited<ReturnType<typeof window.electron.krystaSavePaths>>|null>(null);
  const [pathBusy,setPathBusy]=useState(false);
  const [pathError,setPathError]=useState(false);
  const inspectPaths=async(kind?:"file"|"folder",remove?:string)=>{
    setPathBusy(true);setPathError(false);
    try {
      if(kind)await window.electron.krystaSavePathAdd(shop,objectId,kind);
      if(remove)await window.electron.krystaSavePathRemove(shop,objectId,remove);
      setSavePaths(await window.electron.krystaSavePaths(shop,objectId));
    }catch{setPathError(true);}finally{setPathBusy(false);}
  };
  const [entries, setEntries] = useState<Entry[]>([]);
  const [busy, setBusy] = useState(false);
  const [phase,setPhase] = useState<"compare"|"backup"|"restore"|"reload"|null>(null);
  const [operations,setOperations] = useState<{at:string;kind:string;result:string}[]>([]);
  const recordOperation = (kind:string,result:string) => {
    setOperations(previous=>[{at:new Date().toISOString(),kind,result},...previous].slice(0,30));
  };
  useEffect(()=>{setOperations([]);},[shop,objectId]);

  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [comparison, setComparison] = useState<Awaited<
    ReturnType<typeof window.electron.krystaCloudCompare>
  > | null>(null);
  const compare = async () => {
    setPhase("compare");
    setBusy(true);
    setError("");
    try {
      const result = await window.electron.krystaCloudCompare(shop, objectId);
      setComparison(result);
      recordOperation("compare",result.state);
    } catch (e) {
      recordOperation("error","error");
      setError(String(e));
    } finally {
      setBusy(false); setPhase(null);
    }
  };
  const reload = async () => {
    const c = await window.electron.krystaCloudConfig();
    if (c.provider !== "hydra" && (c.provider !== "local" || c.folder))
      setEntries(await window.electron.krystaCloudList(shop, objectId));
    setCfg(c);
  };
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const c = await window.electron.krystaCloudConfig();
        const list =
          c.provider !== "hydra" && (c.provider !== "local" || c.folder)
            ? await window.electron.krystaCloudList(shop, objectId)
            : [];
        if (active) {
          setCfg(c);
          setEntries(list);
        }
      } catch (e) {
        if (active) setError(String(e));
      }
    })();
    return () => {
      active = false;
    };
  }, [shop, objectId]);
  const backup = async () => {
    setPhase("backup");
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (await window.electron.krystaCloudBackup(shop, objectId)) {
        recordOperation("backup","created");
        setPhase("reload");
        await reload();
        setComparison(null);
        setNotice(
          pl
            ? "Kopia utworzona. Sprawdź historię, aby potwierdzić dostępność w chmurze."
            : "Backup created. Check history to confirm cloud availability."
        );
      }
    } catch (e) {
      recordOperation("error","error");
      setError(String(e));
    } finally {
      setBusy(false); setPhase(null);
    }
  };
  const synchronize = async () => {
    if (busy) return;
    setPhase("compare");
    setBusy(true);
    setError("");
    setNotice("");
    setComparison(null);
    try {
      const result = await window.electron.krystaCloudCompare(shop,objectId);
      setComparison(result);
      recordOperation("sync",result.state);
      if (result.state === "same") {
        setNotice(pl ? "Zapisy są już zsynchronizowane." : "Saves are already synchronized.");
        return;
      }
      if (result.state === "different") return;
      if (result.state === "unavailable") {
        setNotice(pl ? "Nie można sprawdzić chmury. Użyj przycisku tworzenia kopii, aby zachować zapisy lokalnie." : "Cloud unavailable. Use Create backup to preserve local saves.");
        return;
      }
      setPhase("backup");
      if (await window.electron.krystaCloudBackup(shop,objectId)) {
        recordOperation("backup","created");
        setPhase("reload");
        await reload();
        setComparison(null);
        setNotice(pl ? "Kopia utworzona. Sprawdź historię, aby potwierdzić dostępność w chmurze." : "Backup created. Check history to confirm cloud availability.");
      }
    } catch(e) { recordOperation("sync","error"); setError(String(e)); }
    finally { setBusy(false); setPhase(null); }
  };
  const restore = async (version: string) => {
    setPhase("restore");
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (await window.electron.krystaCloudRestore(shop, objectId, version)) {
        recordOperation("restore","restored");
        setPhase("reload");
        await reload();
        setNotice(
          pl
            ? "Przywrócono zapisy. Poprzedni stan zachowano w historii kopii."
            : "Saves restored. Previous state preserved in backup history."
        );
      }
    } catch (e) {
      recordOperation("error","error");
      setError(String(e));
    } finally {
      setBusy(false); setPhase(null);
    }
  };
  return (
    <section className="krysta-cloud-panel">
      {!cfg ? (
        <p>{pl ? "Ładowanie..." : "Loading..."}</p>
      ) : cfg.provider === "hydra" ? (
        <p>
          {pl
            ? "Wybrano Hydra Cloud. Skorzystaj z oryginalnego przycisku zapisów gry lub zmień dostawcę w Ustawienia → Krysta Cloud."
            : "Hydra Cloud selected. Use the original cloud save button or change provider in Settings → Krysta Cloud."}
        </p>
      ) : cfg.provider === "local" && !cfg.folder ? (
        <p>
          {pl
            ? "Wybierz folder w Ustawienia → Krysta Cloud."
            : "Select a folder in Settings → Krysta Cloud."}
        </p>
      ) : (
        <>
          <div className="krysta-cloud-panel__provider">
            {cfg.provider === "google"
              ? "Google Drive"
              : cfg.provider === "synology"
                ? "Synology Drive"
                : pl
                  ? "Folder lokalny"
                  : "Local folder"}
            <small style={{display:"block",marginTop:8,fontSize:13}}>{cfg.autoBackup?(pl?"Automatyczna synchronizacja aktywna":"Automatic sync enabled"):(pl?"Automatyczna synchronizacja wyłączona":"Automatic sync disabled")}</small>
          </div>
          {cfg.provider==="google" && (
            <details className="krysta-cloud-panel__settings">
              <summary>{pl?"Ustawienia synchronizacji":"Sync settings"}</summary>
              <div className="krysta-cloud-panel__selection">

              {steamCloud && <p>{pl?"Gra deklaruje Steam Cloud. Możesz wyłączyć automatyczne kopie zapisów Krysty, zachowując pozostałe dane.":"Steam Cloud is listed for this game. You can disable Krysta save backups independently."}</p>}
              {selection && ([
                ["backupSaves","Zapisy gry","Game saves"],["backupAchievements","Osiągnięcia","Achievements"],["backupScreenshots","Zrzuty ekranu","Screenshots"],["backupRecordings","Nagrania","Recordings"],["backupSouvenirs","Pamiątki","Souvenirs"],["backupArtwork","Grafiki i miniatury","Artwork"]
              ] as const).map(([kind,label,en])=><label key={kind} style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:12}}>
                <span>{pl?label:en} · {selection.effective[kind]?(pl?"Włączone":"On"):(pl?"Wyłączone":"Off")}</span>
                <select disabled={selectionBusy} value={selection.overrides[kind]===undefined?"inherit":selection.overrides[kind]?"on":"off"} onChange={e=>void changeSelection(kind,e.target.value==="inherit"?null:e.target.value==="on")}>
                  <option value="inherit">{pl?"Ustawienia globalne":"Global default"}</option>
                  <option value="on">{pl?"Włącz":"Enable"}</option>
                  <option value="off">{pl?"Wyłącz":"Disable"}</option>
                </select>
              </label>)}
              <small>{pl?"Grafiki: ":"Artwork: "}{({synced:pl?"Zsynchronizowano":"Synced",restored:pl?"Przywrócono":"Restored",empty:pl?"Brak własnych grafik":"No custom artwork",conflict:pl?"Różne wersje – zachowano lokalne":"Different versions – local preserved",error:pl?"Błąd":"Error",disabled:pl?"Wyłączono":"Off",waiting:pl?"Oczekuje":"Waiting",unavailable:pl?"Niedostępne":"Unavailable"})[artworkStatus]}</small>
              {selectionError && <p role="alert">{pl?"Nie udało się odczytać lub zapisać ustawień.":"Could not read or save preferences."}</p>}
              <small>{pl?"Zmiana ustawień nie usuwa istniejących kopii. Ręczne kopie i przywracanie nadal są dostępne.":"Changes do not delete existing backups. Manual backup and restore remain available."}</small>
              </div>
            </details>
          )}
          <details className="krysta-cloud-panel__settings">
            <summary>{pl?"Lokalizacja i wykryte zapisy":"Save locations and detected files"}</summary>
            <div className="krysta-cloud-panel__selection">
              <small>{pl?"Wybierz dokładny folder zapisów lub pojedynczy plik. Nie wybieraj całego katalogu instalacji.":"Select the exact save folder or file, not the whole installation."}</small>
              <div className="krysta-cloud-panel__actions">
                <Button theme="outline" disabled={pathBusy} onClick={()=>void inspectPaths()}>{pl?"Wykryj zapisy":"Detect saves"}</Button>
                <Button theme="outline" disabled={pathBusy} onClick={()=>void inspectPaths("folder")}>{pl?"Dodaj folder":"Add folder"}</Button>
                <Button theme="outline" disabled={pathBusy} onClick={()=>void inspectPaths("file")}>{pl?"Dodaj plik":"Add file"}</Button>
              </div>
              {pathError&&<small role="alert">{pl?"Nie udało się sprawdzić lokalizacji. Zamknij grę i wybierz dokładny folder zapisów.":"Unable to inspect locations. Close the game and select the exact save directory."}</small>}
              {savePaths?.manual.map(entry=><div key={entry.path} className="krysta-cloud-panel__actions"><small style={{overflowWrap:"anywhere",flex:1}}>{entry.path}</small><Button theme="outline" disabled={pathBusy} onClick={()=>void inspectPaths(undefined,entry.path)}>{pl?"Usuń":"Remove"}</Button></div>)}
              {savePaths&&<details><summary>{pl?"Wykryte pliki":"Detected files"} ({savePaths.files.length})</summary><div style={{maxHeight:180,overflow:"auto",overflowWrap:"anywhere"}}>{savePaths.files.map(file=><p key={file}><small>{file}</small></p>)}</div></details>}
            </div>
          </details>
          <div className="krysta-cloud-panel__actions">
          <Button theme="primary" disabled={busy} onClick={() => void synchronize()}>
            {pl ? "Synchronizuj teraz" : "Sync now"}
          </Button>
          <Button theme="outline" disabled={busy} onClick={() => void backup()}>
            {pl ? "Utwórz kopię zapisów" : "Create save backup"}
          </Button>
          <Button
            theme="outline"
            disabled={busy}
            onClick={() => void compare()}
          >
            {pl ? "Sprawdź różnice zapisów" : "Compare saves"}
          </Button>
          </div>
          {comparison && (
            <div
              role="status"
              style={{
                padding: 14,
                border: "1px solid #555",
                borderRadius: 5,
                display: "flex",
                flexDirection: "column",
                gap: 10,
              }}
            >
              <strong>
                {comparison.state === "different"
                  ? pl
                    ? "Konflikt zapisów"
                    : "Save conflict"
                  : comparison.state === "same"
                    ? pl
                      ? "Zapisy są identyczne"
                      : "Saves match"
                    : comparison.state === "no-backup"
                      ? pl
                        ? "Brak kopii w chmurze"
                        : "No cloud backup"
                      : pl
                        ? "Nie można zweryfikować zapisów"
                        : "Unable to verify saves"}
              </strong>
              <p>
                {pl ? "Lokalne pliki" : "Local files"}: {comparison.localFiles}{" "}
                · {pl ? "Pliki w chmurze" : "Cloud files"}:{" "}
                {comparison.cloudFiles}
              </p>
              {comparison.createdAt && (
                <p>
                  {pl ? "Data kopii" : "Backup date"}:{" "}
                  {new Date(comparison.createdAt).toLocaleString(i18n.language)}
                </p>
              )}
              {comparison.state === "different" && (
                <>
                  <p>
                    {pl
                      ? "Wybierz wersję. Poprzednie kopie pozostaną w historii."
                      : "Choose a version. Previous backups remain in history."}
                  </p>
                  <Button
                    theme="outline"
                    disabled={busy}
                    onClick={() => void backup()}
                  >
                    {pl
                      ? "Zachowaj lokalne jako nową kopię"
                      : "Keep local as new backup"}
                  </Button>
                  {comparison.version && (
                    <Button
                      theme="outline"
                      disabled={busy}
                      onClick={() => void restore(comparison.version!)}
                    >
                      {pl ? "Przywróć kopię z chmury" : "Restore cloud backup"}
                    </Button>
                  )}
                  <Button theme="outline" onClick={() => setComparison(null)}>
                    {pl ? "Anuluj" : "Cancel"}
                  </Button>
                </>
              )}
            </div>
          )}
          {operations.length>0 && <details className="krysta-cloud-panel__settings"><summary>{pl ? "Ostatnie operacje" : "Recent operations"}</summary>
          {operations.length === 0 ? <p>{pl ? "Brak operacji." : "No operations."}</p> : operations.map((op,index)=>(
            <p key={op.at+index}>{new Date(op.at).toLocaleString(i18n.language)} · {pl ? ({compare:"Porównanie",sync:"Synchronizacja",backup:"Kopia",restore:"Przywracanie",error:"Operacja"} as Record<string,string>)[op.kind] : op.kind} · {pl ? ({same:"Zgodne",different:"Konflikt",unavailable:"Niedostępne","no-backup":"Brak kopii",created:"Utworzona (sprawdź lokalizację w historii)",restored:"Przywrócono",error:"Błąd"} as Record<string,string>)[op.result] : op.result}</p>
          ))}
          </details>}
          <h3>
            {pl
              ? "Historia wersji zapisów"
              : "Save version history"}
          </h3>
          {!entries.length ? (
            <p>{pl ? "Brak kopii." : "No backups."}</p>
          ) : (
            entries.map((e) => (
              <div
                key={e.id}
                className="krysta-cloud-panel__version"
              >
                {new Date(e.createdAt).toLocaleString(i18n.language)} ·{" "}
                {e.files} {pl ? "plików" : "files"}{" "}
                <p>
                  {e.kind === "automatic" ? (pl ? "Automatyczna" : "Automatic") :
                    e.kind === "manual" ? (pl ? "Ręczna" : "Manual") :
                    e.kind === "pre-update" ? (pl ? "Przed aktualizacją" : "Before update") :
                    e.kind === "before-restore" ? (pl ? "Przed przywróceniem" : "Before restore") :
                    (pl ? "Starsza kopia" : "Legacy backup")}
                  {" · "}
                  {e.location === "both" ? (pl ? "Lokalnie i w chmurze" : "Local and cloud") :
                    e.location === "cloud" ? (pl ? "Chmura" : "Cloud") :
                    e.location === "local" ? (pl ? "Lokalnie" : "Local") : (pl ? "Nieznane źródło" : "Unknown source")}
                  {e.deviceId && (" · " + (pl ? "Urządzenie " : "Device ") + e.deviceId.slice(0,8))}
                </p>
                <Button
                  theme="outline"
                  disabled={busy}
                  onClick={() => void restore(e.id)}
                >
                  {pl ? "Przywróć" : "Restore"}
                </Button>
              </div>
            ))
          )}
        </>
      )}
      {busy && phase && (
        <div role="status" aria-live="polite" style={{display:"flex",flexDirection:"column",gap:8}}>
          <span>{pl ? ({compare:"Sprawdzanie zapisów…",backup:"Tworzenie kopii i synchronizacja…",restore:"Przywracanie zapisów…",reload:"Odświeżanie historii…"})[phase] : ({compare:"Checking saves…",backup:"Creating backup and syncing…",restore:"Restoring saves…",reload:"Refreshing history…"})[phase]}</span>
          <progress aria-label={pl ? "Operacja chmury w toku" : "Cloud operation in progress"} style={{width:"100%"}} />
          <small>{pl ? "Poczekaj na zakończenie operacji." : "Wait for the operation to finish."}</small>
        </div>
      )}
      {notice && <p role="status">{notice}</p>}
      {error && (
        <div role="alert" style={{overflowWrap:"anywhere"}}>
          <strong>{pl ? "Diagnostyka chmury" : "Cloud diagnostics"}</strong>
          <p>{pl ? cloudDiagnostic(error) : "Cloud operation failed. Check your cloud settings and retry."}</p>
          <details><summary>{pl ? "Szczegóły techniczne" : "Technical details"}</summary><p>{error.replace(/(Bearer\s+)[^\s]+/gi,"$1[ukryto]").replace(/((?:access_token|refresh_token|client_secret|password)[=:]\s*)[^\s&,]+/gi,"$1[ukryto]")}</p></details>
        </div>
      )}
    </section>
  );
}
