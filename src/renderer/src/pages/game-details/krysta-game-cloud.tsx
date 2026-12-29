import { useContext, useEffect, useRef, useState } from "react";
import { gameDetailsContext } from "@renderer/context";
import { useTranslation } from "react-i18next";
import { Button } from "@renderer/components";
import { CloudSaveStatusIcon } from "./cloud-save-v2/cloud-save-status-icon";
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
  const nativeHydraRecovery = "__TAURI_INTERNALS__" in window && (shop === "steam" || shop === "epic");
  const {shopDetails}=useContext(gameDetailsContext);
  const steamCloud=shop==="steam" && !!shopDetails?.categories?.some(category=>category.id===23);
  const [cfg, setCfg] = useState<Awaited<ReturnType<typeof window.electron.krystaCloudConfig>> | null>(
    null
  );
  const [cloudStatus,setCloudStatus]=useState<Awaited<ReturnType<typeof window.electron.krystaCloudIndicator>>|null>(null);
  const [historyExpanded,setHistoryExpanded]=useState(false);
  useEffect(()=>{
    let active=true,running=false;
    setCloudStatus(null);setHistoryExpanded(false);
    const refresh=async()=>{
      if(!active||running||document.hidden)return;
      running=true;
      try{const value=await window.electron.krystaCloudIndicator(shop,objectId);if(active)setCloudStatus(value);}
      catch{if(active)setCloudStatus(null);}
      finally{running=false;}
    };
    void refresh();
    const timer=setInterval(()=>void refresh(),5000);
    document.addEventListener("visibilitychange",refresh);
    return()=>{active=false;clearInterval(timer);document.removeEventListener("visibilitychange",refresh);};
  },[shop,objectId]);
  const [selection,setSelection]=useState<Awaited<ReturnType<typeof window.electron.krystaCloudSelection>> | null>(null);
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
  const [saveFolder,setSaveFolder]=useState<{folder:string|null}|null>(null);
  const [saveFolderBusy,setSaveFolderBusy]=useState(false);
  const [saveFolderError,setSaveFolderError]=useState("");
  const [savePreview,setSavePreview]=useState<{folder:string|null;count:number;files:string[]}|null>(null);
  const manualSaveFolderAction = useRef(false);
  useEffect(()=>{
    let active=true, running=false, nextScan=0;
    setSaveFolder(null);setSavePreview(null);setSaveFolderError("");
    const refresh=async()=>{
      if(!active||running||manualSaveFolderAction.current||document.hidden)return;
      running=true;
      try {
        const value=await window.electron.krystaSaveFolderStatus(shop,objectId) as {folder:string|null;preview?:{count:number;files:string[];at:number}|null};
        if(!active||manualSaveFolderAction.current)return;
        setSaveFolder({folder:value.folder});
        if(value.preview) {
          setSavePreview({folder:value.folder,count:value.preview.count,files:value.preview.files});
          setSaveFolderError("");
        }
        // Background backups populate the same cache. Only perform a local
        // preview if there is no recent result; never scan during gameplay.
        if((!value.preview||Date.now()-value.preview.at>5*60_000)&&Date.now()>=nextScan){
          nextScan=Date.now()+60_000;
          setSaveFolderBusy(true);
          try {
            const result=await window.electron.krystaSaveFolderScan(shop,objectId);
            if(active){setSaveFolder({folder:result.folder});setSavePreview(result);setSaveFolderError("");}
          } catch(error) {
            if(active&&!/KRYSTA_CLOUD_BUSY|close the game|already running/i.test(String(error)))setSaveFolderError(String(error));
          } finally {if(active)setSaveFolderBusy(false);}
        }
      } catch(error){if(active)setSaveFolderError(String(error));}
      finally{running=false;}
    };
    void refresh();
    const timer=setInterval(()=>void refresh(),5000);
    document.addEventListener("visibilitychange",refresh);
    return()=>{active=false;clearInterval(timer);document.removeEventListener("visibilitychange",refresh);};
  },[shop,objectId]);
  const manageSaveFolder=async(action:"choose"|"reset"|"scan")=>{
    manualSaveFolderAction.current=true;
    setSaveFolderBusy(true);setSaveFolderError("");setSavePreview(null);
    try{
      if(action==="scan"){
        const result=await window.electron.krystaSaveFolderScan(shop,objectId);
        setSaveFolder({folder:result.folder});setSavePreview(result);
      }else{
        setSaveFolder(await window.electron.krystaSaveFolderChange(shop,objectId,action));
        setComparison(null);
      }
    }catch(error){setSaveFolderError(String(error));}
    finally{manualSaveFolderAction.current=false;setSaveFolderBusy(false);}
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
    setError("");setComparison(null);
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
    if ((c.provider !== "hydra" || nativeHydraRecovery) && (c.provider !== "local" || c.folder))
      setEntries(await window.electron.krystaCloudList(shop, objectId));
    setCfg(c);
  };
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const c = await window.electron.krystaCloudConfig();
        if (active) { setCfg(c); setEntries([]); }
        const list =
          (c.provider !== "hydra" || nativeHydraRecovery) && (c.provider !== "local" || c.folder)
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
  }, [shop, objectId, cloudStatus?.at]);
  const replaceHydra=async()=>{
    if(busy||!saveFolder?.folder||comparison?.state!=="different"||!comparison.replacementAllowed||!comparison.hydraHead)return;
    const head=comparison.hydraHead;
    setBusy(true);setPhase("backup");setError("");setNotice("");setComparison(null);
    try{
      const result=await window.electron.krystaCloudReplace(shop,objectId,head);
      if(result.updated){
        recordOperation("backup","updated");
        setNotice((pl?"Kopia Hydra zaktualizowana i zweryfikowana. Poprzednia kopia: ":"Hydra backup updated and verified. Previous backup: ")+(result.backupFolder??""));
      }
      await reload();
    }catch(e){setError(String(e));}
    finally{setBusy(false);setPhase(null);}
  };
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
            ? "Przywrócono zapisy. Poprzedni stan zachowano w lokalnej kopii bezpieczeństwa."
            : "Saves restored. Previous state preserved in a local safety backup."
        );
      }
    } catch (e) {
      recordOperation("error","error");
      setError(String(e));
    } finally {
      setBusy(false); setPhase(null);
    }
  };
  const exportHydra = async (version: string) => {
    if (busy) return;
    setBusy(true); setPhase("reload"); setError(""); setNotice("");
    try {
      if (await window.electron.krystaCloudRecoveryExport(shop, objectId, version)) {
        setNotice(pl ? "Zweryfikowana kopia została wyeksportowana do nowego folderu. Nie zmieniono zapisów gry." : "Verified recovery copy exported to a new folder. Game saves were not modified.");
      }
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); setPhase(null); }
  };
  const providerName=cfg?.provider==="google"?"Google Drive":cfg?.provider==="synology"?"Synology Drive":cfg?.provider==="local"?(pl?"Folder lokalny":"Local folder"):"Hydra Cloud";
  const statusText=cloudStatus?.state==="synced"?(pl?"Zsynchronizowano":"Synced"):cloudStatus?.state==="error"?(pl?"Błąd synchronizacji":"Sync error"):cloudStatus?.state==="syncing"?(pl?"Synchronizowanie…":"Syncing…"):cloudStatus?.state==="waiting"?(pl?"Oczekuje na synchronizację":"Waiting for sync"):cloudStatus?.state==="disabled"?(pl?"Synchronizacja wyłączona":"Sync disabled"):cloudStatus?.state==="unavailable"?(pl?"Chmura niedostępna":"Cloud unavailable"):cloudStatus?.state==="native"?(pl?"Kopie lokalne":"Local backups"):(pl?"Sprawdzanie stanu…":"Checking status…");
  const orderedEntries=[...entries].sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt));
  const controlsDisabled=busy||saveFolderBusy||cloudStatus?.state==="syncing";
  return (
    <section className="krysta-game-extra krysta-cloud-panel">
      <h2>Krysta Cloud</h2>
      {busy && phase && (
        <div role="status" aria-live="polite" className="krysta-cloud-panel__message">
          <span>{pl ? ({compare:"Sprawdzanie zapisów…",backup:"Tworzenie kopii i synchronizacja…",restore:"Przywracanie zapisów…",reload:"Odświeżanie historii…"})[phase] : ({compare:"Checking saves…",backup:"Creating backup and syncing…",restore:"Restoring saves…",reload:"Refreshing history…"})[phase]}</span>
          <progress aria-label={pl ? "Operacja chmury w toku" : "Cloud operation in progress"} style={{width:"100%"}} />
          <small>{pl ? "Poczekaj na zakończenie operacji." : "Wait for the operation to finish."}</small>
        </div>
      )}
      {notice && <p role="status" className="krysta-cloud-panel__message">{notice}</p>}
      {error && (
        <div role="alert" className="krysta-cloud-panel__message krysta-cloud-panel__message--error">
          <strong>{pl ? "Diagnostyka chmury" : "Cloud diagnostics"}</strong>
          <p>{pl ? cloudDiagnostic(error) : "Cloud operation failed. Check your cloud settings and retry."}</p>
          <details><summary>{pl ? "Szczegóły techniczne" : "Technical details"}</summary><p>{error.replace(/(Bearer\s+)[^\s]+/gi,"$1[ukryto]").replace(/((?:access_token|refresh_token|client_secret|password)[=:]\s*)[^\s&,]+/gi,"$1[ukryto]")}</p></details>
        </div>
      )}

      {!cfg ? (
        <p>{pl ? "Ładowanie..." : "Loading..."}</p>
      ) : cfg.provider === "hydra" && nativeHydraRecovery ? (
        <div className="krysta-cloud-panel__section-content">
          <p>{pl ? "Hydra Cloud — kopie, odzyskiwanie i synchronizacja jednego folderu. Aktualizacje zachowują poprzednią kopię lokalnie." : "Hydra Cloud — single-folder backup, recovery and sync. Updates retain a local safety backup."}</p>
          <Button theme="outline" disabled={busy} onClick={() => {setBusy(true);setError("");void reload().catch(e=>setError(String(e))).finally(()=>setBusy(false));}}>{pl?"Odśwież kopię":"Refresh backup"}</Button>
          {!entries.length && !error && <p>{pl?"Brak aktywnej kopii.":"No active backup."}</p>}
          <Button theme="outline" disabled={busy||saveFolderBusy} onClick={()=>void manageSaveFolder("choose")}>{pl?"Wybierz folder zapisów":"Choose save folder"}</Button>
          {saveFolder?.folder&&<p style={{overflowWrap:"anywhere",userSelect:"text"}}>{saveFolder.folder}</p>}
          {saveFolderError&&<p role="alert">{saveFolderError}</p>}
          <Button theme="outline" disabled={busy||saveFolderBusy||!saveFolder?.folder} onClick={()=>void compare()}>{pl?"Porównaj zapisy":"Compare saves"}</Button>
          {!entries.length&&!error&&<Button theme="primary" disabled={busy||saveFolderBusy||!saveFolder?.folder} onClick={()=>void backup()}>{pl?"Utwórz pierwszą kopię":"Create first backup"}</Button>}
          {comparison&&<p role="status">{comparison.state==="same"?(pl?"Wybrany folder jest zgodny z kopią.":"Selected folder matches backup."):comparison.state==="different"?(pl?"Zapisy różnią się.":"Saves differ."):comparison.state==="no-backup"?(pl?"Brak aktywnej kopii.":"No active backup."):(pl?"Nie można dopasować folderu — użyj eksportu.":"Unable to map folder — use export.")}</p>}
          {comparison?.state==="different"&&comparison.replacementAllowed&&comparison.hydraHead&&<Button theme="primary" disabled={busy||saveFolderBusy||!saveFolder?.folder} onClick={()=>void replaceHydra()}>{pl?"Użyj lokalnych zapisów (z kopią bezpieczeństwa)":"Use local saves (with safety backup)"}</Button>}
          {selection&&<label><input type="checkbox" checked={selection.effective.backupSaves!==false} disabled={busy||selectionBusy} onChange={e=>void changeSelection("backupSaves",e.target.checked)}/>{pl?"Automatyczna synchronizacja tej gry (gdy włączona globalnie)":"Automatic sync for this game (when enabled globally)"}</label>}
          {selectionError&&<p role="alert">{pl?"Nie udało się zmienić zakresu synchronizacji.":"Could not change sync selection."}</p>}
          {entries.map(entry=><div key={entry.id} className="krysta-cloud-panel__message"><p>{new Date(entry.createdAt).toLocaleString(i18n.language)} · {entry.files} {pl?"plików":"files"}</p><Button theme="primary" disabled={busy||saveFolderBusy||!saveFolder?.folder} onClick={()=>void restore(entry.id)}>{pl?"Przywróć istniejące zapisy":"Restore existing saves"}</Button><Button theme="outline" disabled={busy} onClick={()=>void exportHydra(entry.id)}>{pl?"Eksportuj kopię odzyskiwania":"Export recovery copy"}</Button></div>)}
        </div>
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
          <div className="krysta-cloud-panel__overview">
            <div className="krysta-cloud-panel__status" data-state={cloudStatus?.state??"loading"}>
              <CloudSaveStatusIcon icon={busy||cloudStatus?.state==="syncing"?"spinner":cloudStatus?.state==="synced"?"synced":cloudStatus?.state==="error"?"warning":cloudStatus?.state==="unavailable"||cloudStatus?.state==="disabled"?"cloud-slash":"cloud"} size={30}/>
              <div><small>{providerName}</small><strong>{statusText}</strong>{cloudStatus?.at&&<small>{pl?"Potwierdzono: ":"Verified: "}{new Date(cloudStatus.at).toLocaleString(i18n.language)}</small>}</div>
            </div>
            <div className="krysta-cloud-panel__metrics">
              <div><small>{pl?"Automatyczna synchronizacja":"Automatic sync"}</small><strong>{cfg.autoBackup&&(selection?.effective.backupSaves!==false)?(pl?"Włączona":"On"):(pl?"Wyłączona":"Off")}</strong></div>
              <div><small>{pl?"Wykrywanie zapisów":"Save detection"}</small><strong>{saveFolder?(saveFolder.folder?(pl?"Ręczne":"Custom"):(pl?"Automatyczne":"Automatic")):"—"}</strong></div>
              <div><small>{pl?"Kopie zapisów":"Save backups"}</small><strong>{entries.length}</strong></div>
            </div>
            <div className="krysta-cloud-panel__actions">
              <Button theme="primary" disabled={controlsDisabled} onClick={()=>void synchronize()}>{pl?"Synchronizuj teraz":"Sync now"}</Button>
              <Button theme="outline" disabled={controlsDisabled} onClick={()=>void compare()}>{pl?"Porównaj zapisy":"Compare saves"}</Button>
              <Button theme="outline" disabled={controlsDisabled} onClick={()=>void backup()}>{pl?"Utwórz kopię":"Create backup"}</Button>
            </div>
          </div>
          {comparison && (
            <div
              role="status"
              className="krysta-cloud-panel__section-content krysta-cloud-panel__comparison"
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
                    disabled={controlsDisabled}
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
          <details className="krysta-cloud-panel__section">
            <summary>{pl?"Lokalizacja zapisów gry":"Game save location"}</summary>
            <div className="krysta-cloud-panel__section-content">
            {saveFolder?<strong>{saveFolder.folder?(pl?"Folder ręczny":"Custom folder"):(pl?"Wykrywanie automatyczne":"Automatic detection")}</strong>:<small>{pl?"Sprawdzanie ustawień…":"Checking preferences…"}</small>}
            {saveFolder?.folder?<small style={{overflowWrap:"anywhere",userSelect:"text"}}>{saveFolder.folder}</small>:<small>{pl?"Krysta wyszukuje zapisy według reguł konkretnej gry. Wskaż folder tylko wtedy, gdy automatyczne wykrywanie nie działa.":"Krysta uses game-specific save rules. Choose a folder only if automatic detection fails."}</small>}
            <div className="krysta-cloud-panel__actions">
              <Button theme="outline" disabled={busy||saveFolderBusy||!saveFolder} onClick={()=>void manageSaveFolder("scan")}>{pl?"Sprawdź wykryte pliki":"Check detected files"}</Button>
              <Button theme="outline" disabled={busy||saveFolderBusy||!saveFolder} onClick={()=>void manageSaveFolder("choose")}>{pl?"Wybierz folder":"Choose folder"}</Button>
              {saveFolder?.folder&&<Button theme="outline" disabled={busy||saveFolderBusy} onClick={()=>void manageSaveFolder("reset")}>{pl?"Przywróć automatyczne wykrywanie":"Restore automatic detection"}</Button>}
            </div>
            {saveFolderBusy&&<small role="status">{pl?"Sprawdzanie…":"Checking…"}</small>}
            {saveFolderError&&<small role="alert">{/KRYSTA_UNSAFE_SAVE_FOLDER|KRYSTA_SAVE_FOLDER_TOO_BROAD/.test(saveFolderError)?(pl?"Wybierz mniejszy, dedykowany folder zapisów, a nie cały dysk lub profil użytkownika.":"Choose a dedicated save folder, not an entire drive or user profile."):/close the game/i.test(saveFolderError)?(pl?"Zamknij grę przed sprawdzeniem zapisów.":"Close the game before scanning saves."):(pl?"Nie udało się sprawdzić lokalizacji zapisów.":"Unable to check the save location.")}</small>}
            {savePreview&&<div style={{display:"flex",flexDirection:"column",gap:6}}>
              <strong>{pl?"Wykryte pliki":"Detected files"}: {savePreview.count}</strong>
              {!savePreview.count&&<small>{pl?"Nie wykryto plików. Utwórz zapis w grze lub wskaż właściwy folder.":"No files found. Create a save in-game or choose the correct folder."}</small>}
              {savePreview.files.length>0&&<div style={{maxHeight:160,overflow:"auto",fontSize:11,overflowWrap:"anywhere",userSelect:"text"}}>{savePreview.files.map(file=><div key={file}>{file}</div>)}</div>}
              {savePreview.count>savePreview.files.length&&<small>{pl?"Wyświetlono pierwsze 100 plików.":"Showing the first 100 files."}</small>}
              <small>{pl?"To jest podgląd lokalny – nie przesyła plików do chmury.":"Local preview only – no files are uploaded."}</small>
            </div>}
          </div>
          </details>
          {cfg.provider==="google" && (
            <details className="krysta-cloud-panel__section">
              <summary>{pl?"Zakres synchronizacji":"Sync selection"}</summary>
              <div className="krysta-cloud-panel__section-content">
              
              {steamCloud && <p>{pl?"Gra deklaruje Steam Cloud. Możesz wyłączyć automatyczne kopie zapisów Krysty, zachowując pozostałe dane.":"Steam Cloud is listed for this game. You can disable Krysta save backups independently."}</p>}
              {selection && ([
                ["backupSaves","Zapisy gry","Game saves"],["backupAchievements","Osiągnięcia","Achievements"],["backupScreenshots","Zrzuty ekranu","Screenshots"],["backupRecordings","Nagrania","Recordings"],["backupSouvenirs","Pamiątki","Souvenirs"]
              ] as const).map(([kind,label,en])=><label key={kind} className="krysta-cloud-panel__setting">
                <span>{pl?label:en}<small data-enabled={selection.effective[kind]}>{selection.effective[kind]?(pl?"Włączone":"On"):(pl?"Wyłączone":"Off")}</small></span>
                <select disabled={selectionBusy||controlsDisabled} value={selection.overrides[kind]===undefined?"inherit":selection.overrides[kind]?"on":"off"} onChange={e=>void changeSelection(kind,e.target.value==="inherit"?null:e.target.value==="on")}>
                  <option value="inherit">{pl?"Ustawienia globalne":"Global default"}</option>
                  <option value="on">{pl?"Włącz":"Enable"}</option>
                  <option value="off">{pl?"Wyłącz":"Disable"}</option>
                </select>
              </label>)}
              {selectionError && <p role="alert">{pl?"Nie udało się odczytać lub zapisać ustawień.":"Could not read or save preferences."}</p>}
              <small>{pl?"Zmiana ustawień nie usuwa istniejących kopii. Ręczne kopie i przywracanie nadal są dostępne.":"Changes do not delete existing backups. Manual backup and restore remain available."}</small>
              </div>
            </details>
          )}
          <div className="krysta-cloud-panel__history"><h3>{pl?"Historia kopii":"Backup history"} <small>({entries.length})</small></h3>
          {!entries.length ? (
            <p>{pl ? "Brak kopii." : "No backups."}</p>
          ) : (
            (historyExpanded?orderedEntries:orderedEntries.slice(0,3)).map((e) => (
              <div
                key={e.id}
                className="krysta-cloud-panel__history-row"
              >
                <div><strong>{new Date(e.createdAt).toLocaleString(i18n.language)}</strong> ·{" "}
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
                </p></div>
                <Button
                  theme="outline"
                  disabled={controlsDisabled} size="small"
                  onClick={() => void restore(e.id)}
                >
                  {pl ? "Przywróć" : "Restore"}
                </Button>
              </div>
            ))
          )}
<div className="krysta-cloud-panel__actions">{entries.length>3&&<Button theme="outline" size="small" onClick={()=>setHistoryExpanded(v=>!v)}>{historyExpanded?(pl?"Pokaż mniej":"Show less"):(pl?"Pokaż wszystkie kopie":"Show all backups")}</Button>}</div></div>
          <details className="krysta-cloud-panel__section"><summary>{pl?"Operacje w tej sesji":"Session activity"} · {operations.length}</summary><div className="krysta-cloud-panel__section-content">
          {operations.length === 0 ? <p>{pl ? "Brak operacji." : "No operations."}</p> : operations.map((op,index)=>(
            <p key={op.at+index}>{new Date(op.at).toLocaleString(i18n.language)} · {pl ? ({compare:"Porównanie",sync:"Synchronizacja",backup:"Kopia",restore:"Przywracanie",error:"Operacja"} as Record<string,string>)[op.kind] : op.kind} · {pl ? ({same:"Zgodne",different:"Konflikt",unavailable:"Niedostępne","no-backup":"Brak kopii",created:"Utworzona (sprawdź lokalizację w historii)",restored:"Przywrócono",error:"Błąd"} as Record<string,string>)[op.result] : op.result}</p>
          ))}
</div></details>
        </>
      )}
    </section>
  );
}
