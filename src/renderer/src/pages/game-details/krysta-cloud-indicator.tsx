import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ClockIcon } from "@primer/octicons-react";
import { Button } from "@renderer/components";
import type { CloudSaveV2LocalFile } from "@types";
import { formatBytes } from "@shared";
import { ArrowClockwiseIcon, CircleNotchIcon, PlusIcon, FileIcon, MonitorIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { CloudSaveDialog, CloudSaveAutomaticToggle, CloudSaveSnapshotCard, CloudSaveSnapshotHeader, CloudSaveSnapshotStats, CloudSaveSyncAction } from "./cloud-save-v2/cloud-save-modal";
import { CloudSaveFileBrowserFrame } from "./cloud-save-v2/cloud-save-v2-file-browser-modal";
import { buildCloudSaveV2LocalFileTree } from "./cloud-save-v2/cloud-save-v2-file-tree";
import { CloudSaveV2FileTreeView } from "./cloud-save-v2/cloud-save-v2-file-tree-view";
import { CloudSaveStatusIcon } from "./cloud-save-v2/cloud-save-status-icon";
import type { CloudSavePresentationIcon, CloudSavePresentationTone } from "./cloud-save-v2/cloud-save-presentation";
import "./cloud-save-v2/cloud-save-v2.scss";

type Status = Awaited<ReturnType<typeof window.electron.krystaCloudIndicator>>;
const appearances: Record<Exclude<Status["state"],"native">,{pl:string;en:string;icon:CloudSavePresentationIcon;tone:CloudSavePresentationTone}> = {
  synced:{pl:"Zsynchronizowano",en:"Synced",icon:"synced",tone:"synced"},
  syncing:{pl:"Synchronizowanie…",en:"Synchronizing…",icon:"spinner",tone:"neutral"},
  error:{pl:"Błąd synchronizacji",en:"Sync error",icon:"warning",tone:"conflict"},
  waiting:{pl:"Oczekiwanie na synchronizację",en:"Waiting for sync",icon:"cloud",tone:"neutral"},
  disabled:{pl:"Chmura wyłączona",en:"Cloud disabled",icon:"cloud-slash",tone:"neutral"},
  unavailable:{pl:"Chmura niedostępna",en:"Cloud unavailable",icon:"cloud-slash",tone:"neutral"}
};
function KrystaCloudPopup({shop,objectId,status,onClose}:{shop:string;objectId:string;status:Status|null;onClose:()=>void}) {
  const {i18n,t}=useTranslation("game_details");
  const pl=i18n.language.startsWith("pl");
  const [cfg,setCfg]=useState<Awaited<ReturnType<typeof window.electron.krystaCloudConfig>>|null>(null);
  type SavePreview = {count:number;files:string[];at?:number;details?:{absolutePath:string;sizeBytes:number;lastModifiedAt:string}[]};
  const [folder,setFolder]=useState<{folder:string|null;preview?:SavePreview|null}|null>(null);
  const [scanning,setScanning]=useState(false);
  const [scanError,setScanError]=useState("");
  const [scanWaiting,setScanWaiting]=useState(false);
  const [scanRevision,setScanRevision]=useState(0);
  const [selection,setSelection]=useState<Awaited<ReturnType<typeof window.electron.krystaCloudSelection>>|null>(null);
  const [busy,setBusy]=useState(false);
  const [toggleBusy,setToggleBusy]=useState(false);
  const [showFiles,setShowFiles]=useState(false);
  const [showScope,setShowScope]=useState(false);
  const [folderBusy,setFolderBusy]=useState(false);
  const [history,setHistory]=useState<Awaited<ReturnType<typeof window.electron.krystaCloudList>>|null>(null);
  const [historyError,setHistoryError]=useState(false);
  const [historyRevision,setHistoryRevision]=useState(0);
  const [notice,setNotice]=useState("");
  const [error,setError]=useState(false);
  const [comparison,setComparison]=useState<Awaited<ReturnType<typeof window.electron.krystaCloudCompare>>|null>(null);
  const nativeHydra = "__TAURI_INTERNALS__" in window && (status?.provider ?? cfg?.provider) === "hydra" && (shop==="steam"||shop==="epic");
  useEffect(()=>{
    let active=true;
    let running=false, nextScan=0, forceScan=scanRevision>0;
    void Promise.allSettled([window.electron.krystaCloudConfig(),window.electron.krystaCloudSelection(shop,objectId)]).then(([c,sel])=>{
      if(!active)return;
      if(c.status==="fulfilled")setCfg(c.value);
      if(sel.status==="fulfilled")setSelection(sel.value);
    });
    const refresh=async()=>{
      if(!active||running||document.hidden)return;
      running=true;
      try{
        const value=await window.electron.krystaSaveFolderStatus(shop,objectId) as {folder:string|null;preview?:SavePreview|null};
        if(!active)return;
        setFolder(previous=>value.preview||previous?.folder!==value.folder?value:previous);
        if(value.preview?.details && !forceScan && Date.now()-(value.preview.at??0)<60_000){setScanError("");setScanWaiting(false);return;}
        if(Date.now()<nextScan)return;
        nextScan=Date.now()+60_000;
        setScanning(true);setScanWaiting(false);
        const result=await window.electron.krystaSaveFolderScan(shop,objectId);
        if(active){forceScan=false;setFolder({folder:result.folder,preview:{...result,at:Date.now()}});setScanError("");setScanWaiting(false);}
      }catch(e){
        if(/KRYSTA_CLOUD_BUSY|already running|close the game|AbortError/i.test(String(e))){nextScan=Date.now()+1500;if(active)setScanWaiting(true);}
        else if(active)setScanError(String(e).replace(/^Error: Error invoking remote method '[^']+': Error: /,""));
      }finally{running=false;if(active)setScanning(false);}
    };
    if(nativeHydra){
      void window.electron.krystaSaveFolderStatus(shop,objectId).then(value=>{if(active)setFolder(value as {folder:string|null;preview?:SavePreview|null});}).catch(()=>{});
      return()=>{active=false;};
    }
    void refresh();
    const timer=setInterval(()=>void refresh(),1500);
    return()=>{active=false;clearInterval(timer);};
  },[shop,objectId,scanRevision,nativeHydra]);
  useEffect(()=>{
    let active=true;
    void window.electron.krystaCloudList(shop,objectId).then(value=>{
      if(active){setHistory(value);setHistoryError(false);}
    }).catch(()=>{if(active)setHistoryError(true);});
    return()=>{active=false;};
  },[shop,objectId,status?.at,historyRevision]);
  const provider=status?.provider??cfg?.provider;
  const providerName=provider==="google"?"Google Drive":provider==="synology"?"Synology Drive":provider==="local"?(pl?"Folder lokalny":"Local folder"):"Krysta Cloud";
  const view=status&&status.state!=="native"?appearances[status.state]:null;
  const automaticEnabled=!!cfg?.autoBackup && selection?.effective.backupSaves!==false;
  const toggleAutomatic=async()=>{
    if(!cfg?.autoBackup||(provider!=="google"&&!nativeHydra)||!selection||toggleBusy)return;
    setToggleBusy(true);setError(false);
    try{setSelection(await window.electron.krystaCloudGameSelection(shop,objectId,"backupSaves",!automaticEnabled));}
    catch{setError(true);}
    finally{setToggleBusy(false);}
  };
  const latestCloud=history?.filter(entry=>"location" in entry && (entry.location==="cloud"||entry.location==="both"))
    .sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt))[0];
  const exportRecovery=async()=>{
    if(!latestCloud||busy)return;
    setBusy(true);setError(false);setNotice("");
    try{
      if(await window.electron.krystaCloudRecoveryExport(shop,objectId,latestCloud.id))
        setNotice(pl?"Zweryfikowana kopia została wyeksportowana do nowego folderu. Zapisy gry nie zostały zmienione.":"Verified backup exported to a new folder. Game saves were not modified.");
    }catch{setError(true);}
    finally{setBusy(false);}
  };
  const compareHydra=async()=>{
    if(!folder?.folder||busy)return;
    setBusy(true);setError(false);setNotice("");setComparison(null);
    try{
      const result=await window.electron.krystaCloudCompare(shop,objectId);
      setComparison(result);
      setNotice(result.state==="same"?(pl?"Wybrany folder jest zgodny z aktywną kopią.":"Selected folder matches the active backup."):result.state==="different"?(pl?"Wykryto różnice w zapisach. Nie nadpisano żadnych plików.":"Save differences detected. No files overwritten."):result.state==="no-backup"?(pl?"Brak aktywnej kopii Hydra.":"No active Hydra backup."):(pl?"Nie można bezpiecznie dopasować folderu do tej kopii. Użyj eksportu odzyskiwania.":"Unable to safely map this backup to the folder. Use recovery export."));
    }catch{setError(true);}
    finally{setBusy(false);}
  };
  const replaceHydra=async()=>{
    if(busy||!folder?.folder||comparison?.state!=="different"||!comparison.replacementAllowed||!comparison.hydraHead)return;
    const head=comparison.hydraHead;
    setBusy(true);setError(false);setNotice("");setComparison(null);
    try{
      const result=await window.electron.krystaCloudReplace(shop,objectId,head);
      if(result.updated)setNotice((pl?"Kopia Hydra zaktualizowana i zweryfikowana. Poprzednia kopia: ":"Hydra backup updated and verified. Previous backup: ")+(result.backupFolder??""));
    }catch(e){setError(true);setNotice(String(e));}
    finally{setBusy(false);setHistoryRevision(v=>v+1);}
  };
  const firstHydraBackup=async()=>{
    if(!folder?.folder||busy||history===null||historyError||latestCloud)return;
    setBusy(true);setError(false);setNotice("");
    try{
      if(await window.electron.krystaCloudBackup(shop,objectId)){
        setHistoryRevision(v=>v+1);
        setNotice(pl?"Pierwsza kopia Hydra została przesłana i zweryfikowana.":"First Hydra backup uploaded and verified.");
      }
    }catch{setError(true);setHistoryRevision(v=>v+1);}
    finally{setBusy(false);}
  };
  const restoreHydra=async()=>{
    if(!latestCloud||!folder?.folder||busy)return;
    setBusy(true);setError(false);setNotice("");setComparison(null);
    try{
      if(await window.electron.krystaCloudRestore(shop,objectId,latestCloud.id))
        setNotice(pl?"Przywrócono istniejące zapisy. Poprzednie pliki zachowano w lokalnej kopii bezpieczeństwa.":"Existing saves restored. Previous files preserved in a local safety backup.");
    }catch{setError(true);setNotice(pl?"Przywracanie wymaga zgodnych istniejących plików w jednym folderze. W razie niezgodności użyj eksportu odzyskiwania.":"Restore requires matching existing files in a single folder. Use recovery export if they do not match.");}
    finally{setBusy(false);}
  };
  const synchronize=async()=>{
    if(busy)return;
    setBusy(true);setError(false);setNotice("");setComparison(null);
    try{
      // Drive backup already compares the verified remote head before writing.
      // Avoid running the save discovery and comparison twice in one action.
      if(provider==="google"){
        const created=await window.electron.krystaCloudBackup(shop,objectId);
        setHistoryRevision(v=>v+1);
        setNotice(created
          ? (pl?"Kopia przygotowana. Status chmury potwierdzi przesłanie.":"Backup prepared. Cloud status confirms upload.")
          : (pl?"Sprawdzono zapisy — bez nowej kopii.":"Saves checked — no new backup."));
        return;
      }
      const result=await window.electron.krystaCloudCompare(shop,objectId);
      setComparison(result);
      if(result.state==="same")setNotice(pl?"Zapisy są zgodne z kopią w chmurze.":"Saves match the cloud backup.");
      else if(result.state==="different"&&provider!=="google")return;
      else if(result.state==="unavailable")setNotice(pl?"Nie udało się zweryfikować kopii. Spróbuj ponownie.":"Could not verify the backup. Retry.");
      else if(!result.localFiles)setNotice(pl?"Nie wykryto lokalnych zapisów. Sprawdź lokalizacje zapisów.":"No local saves found. Check save locations.");
      else if(await window.electron.krystaCloudBackup(shop,objectId)){
        setComparison(null);
        setHistoryRevision(v=>v+1);
        setNotice(pl?"Utworzono kopię. Ikona chmury potwierdzi przesłanie po weryfikacji.":"Backup created. The cloud icon confirms upload after verification.");
      }
    }catch{setError(true);}
    finally{setBusy(false);window.dispatchEvent(new Event("krysta:cloud-status-refresh"));}
  };
  const resolveConflict=async(useLocal:boolean)=>{
    if(busy||comparison?.state!=="different")return;
    if(!useLocal&&!comparison.version)return;
    setBusy(true);setError(false);setNotice("");
    try{
      const ok=useLocal
        ? await window.electron.krystaCloudBackup(shop,objectId)
        : await window.electron.krystaCloudRestore(shop,objectId,comparison.version!);
      if(ok){
        setComparison(null);setHistoryRevision(v=>v+1);setScanRevision(v=>v+1);
        setNotice(pl?(useLocal?"Lokalne zapisy zabezpieczono.":"Przywrócono kopię z chmury."):(useLocal?"Local saves secured.":"Cloud backup restored."));
      }
    }catch{setError(true);}
    finally{setBusy(false);}
  };
  const changeFolder=async(action:"choose"|"reset")=>{
    if(folderBusy)return;
    setFolderBusy(true);setScanError("");
    try{
      const value=await window.electron.krystaSaveFolderChange(shop,objectId,action);
      setFolder(value);setComparison(null);setScanRevision(v=>v+1);
    }catch(e){setScanError(String(e));}
    finally{setFolderBusy(false);}
  };
  const changeScope=async(kind:string,value:boolean|null)=>{
    setToggleBusy(true);setError(false);
    try{setSelection(await window.electron.krystaCloudGameSelection(shop,objectId,kind,value));}
    catch{setError(true);}
    finally{setToggleBusy(false);}
  };
  const syncing=busy||status?.state==="syncing";
  const label=status?.previous?(pl?"Ostatnio zsynchronizowano":"Last synchronized"):view?(pl?view.pl:view.en):(pl?"Sprawdzanie…":"Checking…");
  const files=folder?.preview?.files??[];
  const saveCount=folder?.preview?.count;
  const details=folder?.preview?.details??[];
  const localRoots=buildCloudSaveV2LocalFileTree(details.map((file):CloudSaveV2LocalFile=>({
    source:"local",variantId:"private",rawPath:file.absolutePath.replace(/[\\\\/][^\\\\/]+$/,""),relativePath:file.absolutePath.split(/[\\\\/]/).pop()??file.absolutePath,
    ...file,userLabel:providerName,
  })));
  const totalLocalBytes=saveCount===details.length?details.reduce((sum,file)=>sum+file.sizeBytes,0):undefined;
  const openFolder=async(folderPath:string)=>{try{if(!await window.electron.krystaSaveFolderOpen(shop,objectId,folderPath))setScanError(pl?"Nie można otworzyć folderu.":"Unable to open folder.");}catch{setScanError(pl?"Nie można otworzyć folderu.":"Unable to open folder.");}};
  const toggleTitle=pl?(automaticEnabled?"Automatyczna synchronizacja włączona":"Automatyczna synchronizacja wyłączona"):(automaticEnabled?"Automatic synchronization enabled":"Automatic synchronization disabled");
  return <>
    <CloudSaveDialog visible={!showFiles&&!showScope} title={t("cloud_save_v2_modal_title")} description={providerName} onClose={onClose}>
        <div className="cloud-save-v2__modal">
          {<CloudSaveAutomaticToggle
            title={toggleTitle}
            description={pl?"Synchronizuj zapisy gry automatycznie.":"Automatically synchronize game saves."}
            enabled={automaticEnabled}
            disabled={!cfg?.autoBackup||(provider!=="google"&&!nativeHydra)||!selection||toggleBusy||syncing}
            hint={!cfg?.autoBackup?(pl?"Włącz automatyczną synchronizację w ustawieniach globalnych.":"Enable automatic synchronization in global settings."):undefined}
            onChange={()=>void toggleAutomatic()}
          />}
          {error&&<p className="cloud-save-v2__error" role="alert">{pl?"Nie udało się wykonać operacji.":"Operation failed."}</p>}
          <CloudSaveSnapshotCard summary={<>
            <CloudSaveSnapshotHeader title={latestCloud?t("cloud_save_v2_active_snapshot"):t("cloud_save_v2_cloud_saves")}
              label={nativeHydra&&latestCloud?(pl?"Kopia dostępna":"Backup available"):latestCloud||history===null||historyError?label:t("cloud_save_v2_not_created")} tone={latestCloud&&!status?.previous?view?.tone:undefined}/>
            <div className="cloud-save-v2__snapshot-metadata">
              <span>{latestCloud?new Date(latestCloud.createdAt).toLocaleString(i18n.language):historyError?(pl?"Nie można odczytać kopii":"Unable to load backups"):history===null?t("cloud_save_v2_checking"):t("cloud_save_v2_no_cloud_saves_description")}</span>
              {nativeHydra?(latestCloud?<span>{latestCloud.files} {pl?"plików":"files"}{latestCloud.sizeBytes!==undefined?" · "+formatBytes(latestCloud.sizeBytes):""}</span>:null):latestCloud?<CloudSaveSnapshotStats count={latestCloud.files} sizeBytes={latestCloud.sizeBytes} onOpen={()=>setShowFiles(true)}/>:<button type="button" className="cloud-save-v2__snapshot-stats cloud-save-v2__snapshot-stats--interactive" onClick={()=>setShowFiles(true)}>{t("cloud_save_v2_manage_save_locations")}</button>}
            </div>
          </>}>
            {nativeHydra?<><p className="cloud-save-v2__partial-warning">{pl?"Hydra Cloud: kopie i synchronizacja jednego folderu. Aktualizacja wymaga zgodnego zestawu zapisów; poprzednia kopia zostaje zachowana lokalnie.":"Hydra Cloud: single-folder backup and sync. Updates require compatible saves; the previous backup is retained locally."}</p>
              <Button theme="outline" disabled={busy} onClick={()=>setHistoryRevision(v=>v+1)}>{pl?"Odśwież kopię":"Refresh backup"}</Button>
              <Button theme="outline" disabled={busy||folderBusy} onClick={()=>void changeFolder("choose")}>{pl?"Wybierz folder zapisów":"Choose save folder"}</Button>
              {folder?.folder&&<p style={{overflowWrap:"anywhere",userSelect:"text"}}>{folder.folder}</p>}
              {scanError&&<p role="alert">{scanError}</p>}
              <Button theme="outline" disabled={busy||folderBusy||!folder?.folder} onClick={()=>void compareHydra()}>{pl?"Porównaj zapisy":"Compare saves"}</Button>
              {comparison?.state==="different"&&comparison.replacementAllowed&&comparison.hydraHead&&<Button theme="primary" disabled={busy||folderBusy||!folder?.folder} onClick={()=>void replaceHydra()}>{pl?"Użyj lokalnych zapisów (z kopią bezpieczeństwa)":"Use local saves (with safety backup)"}</Button>}
              {!latestCloud&&history!==null&&!historyError&&<Button theme="primary" disabled={busy||folderBusy||!folder?.folder} onClick={()=>void firstHydraBackup()}>{pl?"Utwórz pierwszą kopię":"Create first backup"}</Button>}
              {latestCloud&&<><Button theme="primary" disabled={busy||folderBusy||!folder?.folder} onClick={()=>void restoreHydra()}>{pl?"Przywróć istniejące zapisy":"Restore existing saves"}</Button>
              <Button theme="outline" disabled={busy} onClick={()=>void exportRecovery()}>{pl?"Eksportuj kopię odzyskiwania":"Export recovery copy"}</Button></>}
            </>:<CloudSaveSyncAction action={status?.state==="synced"?{kind:"verify",labelKey:"cloud_save_v2_check_again",icon:"refresh"}:{kind:"sync",labelKey:"cloud_save_v2_sync_now",icon:"cloud"}}
              isLoading={!cfg} isSyncing={syncing} isGameRunning={false} progress={null}
              onSync={()=>void synchronize()} onOpenFileBrowser={()=>setShowFiles(true)} onResolveConflict={resolution=>void resolveConflict(resolution==="keep-local")}/>}
            {notice&&status?.state!=="synced"&&<p className="cloud-save-v2__partial-warning" role="status">{notice}</p>}
            {!nativeHydra&&provider!=="google"&&comparison?.state==="different"&&<>
              <p className="cloud-save-v2__partial-warning">{pl?"Wykryto konflikt zapisów. Wybierz właściwą wersję.":"Save conflict. Choose the correct version."}</p>
              <Button theme="outline" disabled={syncing||!comparison.localFiles} onClick={()=>void resolveConflict(true)}>{pl?"Użyj lokalnych zapisów":"Use local saves"}</Button>
              {comparison.version&&<Button theme="outline" disabled={syncing} onClick={()=>void resolveConflict(false)}>{pl?"Użyj zapisów z chmury":"Use cloud saves"}</Button>}
            </>}
            {provider==="google"&&<button type="button" className="cloud-save-v2__required-setup-link" disabled={syncing} onClick={()=>setShowScope(true)}>{pl?"Zakres synchronizacji":"Sync selection"}</button>}
          </CloudSaveSnapshotCard>
        </div>
    </CloudSaveDialog>
    {showFiles&&<CloudSaveFileBrowserFrame visible title={t("cloud_save_v2_files_modal_title")} description={t("cloud_save_v2_files_modal_description")} onClose={()=>setShowFiles(false)}>
        <div className="cloud-save-v2__browser-toolbar">
          <div className="cloud-save-v2__browser-source-summary">
            <span><MonitorIcon size={20} className="cloud-save-v2__browser-monitor-icon"/><strong>{t("cloud_save_v2_local_files")}</strong>{saveCount===undefined?"—":totalLocalBytes===undefined?t("cloud_save_v2_file_count",{count:saveCount}):t("cloud_save_v2_source_summary",{count:saveCount,size:formatBytes(totalLocalBytes)})}</span>
          </div>
          <div className="cloud-save-v2__browser-toolbar-actions">
            <Button theme="outline" className="cloud-save-v2__add-custom-path-button" disabled={syncing||scanning||folderBusy} onClick={()=>void changeFolder("choose")}><PlusIcon size={16}/>{t("cloud_save_v2_add_custom_path")}</Button>
            {folder?.folder&&<Button theme="outline" disabled={syncing||scanning||folderBusy} onClick={()=>void changeFolder("reset")}>{pl?"Wykrywaj automatycznie":"Use automatic detection"}</Button>}
            <Button theme="outline" disabled={syncing||scanning||folderBusy} onClick={()=>setScanRevision(v=>v+1)}><ArrowClockwiseIcon size={16}/>{t("cloud_save_v2_check_again")}</Button>
          </div>
        </div>
        {folder?.folder&&<p style={{overflowWrap:"anywhere",userSelect:"text"}}>{folder.folder}</p>}
        {!!files.length&&(scanning||scanWaiting)&&<small>{pl?"Ostatnio wykryte pliki – odświeżanie w tle.":"Last detected files – refreshing in background."}</small>}
        {scanError&&files.length>0&&<div className="cloud-save-v2__browser-inline-error"><WarningCircleIcon size={16}/><span>{scanError}</span></div>}
        {localRoots.length>0?<div className="cloud-save-v2__browser-local-tree"><CloudSaveV2FileTreeView roots={localRoots} mode="local" onOpenFolder={folderPath=>void openFolder(folderPath)} onRebindCustomPath={()=>void changeFolder("choose")} onRemoveCustomPath={()=>void changeFolder("reset")} customPathActionsDisabled={syncing||scanning||folderBusy}/></div>:files.length>0?<div className="cloud-save-v2__browser-local-tree">
          {files.map(file=><div key={file} className="cloud-save-v2__browser-local-row">
            <FileIcon size={18} className="cloud-save-v2__browser-tree-icon"/>
            <div className="cloud-save-v2__browser-file-copy">
              <strong title={file}>{file.split(/[\\\\/]/).pop()}</strong>
              <span style={{overflowWrap:"anywhere",userSelect:"text"}}>{file}</span>
            </div>
          </div>)}
        </div>:<div className={`cloud-save-v2__browser-state ${scanError?"cloud-save-v2__browser-state--error":""}`}>
          {scanError?<div style={{display:"grid",gap:12,maxWidth:"100%",overflowWrap:"anywhere"}}><span>{pl?"Nie udało się sprawdzić zapisów.":"Unable to scan saves."}</span><small style={{userSelect:"text"}}>{scanError}</small><Button theme="outline" disabled={scanning} onClick={()=>{setScanError("");setScanRevision(v=>v+1);}}>{pl?"Ponów wykrywanie":"Retry scan"}</Button></div>:saveCount===0?(pl?"Nie znaleziono zapisów.":"No saves found."):scanWaiting?(pl?"Oczekiwanie na zakończenie innej operacji chmury lub gry…":"Waiting for another cloud operation or game to finish…"):<><CircleNotchIcon className="cloud-save-v2__spinner" size={20}/><span>{t("cloud_save_v2_files_loading")}</span></>}
        </div>}
        {saveCount!==undefined&&saveCount>files.length&&<small>{pl?"Wyświetlono pierwsze 100 plików.":"Showing the first 100 files."}</small>}
    </CloudSaveFileBrowserFrame>}
    {showScope&&<CloudSaveDialog visible title={pl?"Zakres synchronizacji":"Sync selection"} description={providerName} onClose={()=>setShowScope(false)}>
      <div className="cloud-save-v2__modal">
        {selection&&([
          ["backupSaves","Zapisy gry","Game saves"],["backupAchievements","Osiągnięcia","Achievements"],["backupScreenshots","Zrzuty ekranu","Screenshots"],["backupRecordings","Nagrania","Recordings"],["backupSouvenirs","Pamiątki","Souvenirs"],["backupArtwork","Grafiki i miniatury","Artwork"]
        ] as const).map(([kind,label,en])=><div key={kind} className="cloud-save-v2__toggle-row">
          <div className="cloud-save-v2__toggle-copy"><strong>{pl?label:en}</strong></div>
          <select aria-label={pl?label:en} disabled={toggleBusy||syncing} value={selection.overrides[kind]===undefined?"inherit":selection.overrides[kind]?"on":"off"} onChange={e=>void changeScope(kind,e.target.value==="inherit"?null:e.target.value==="on")}>
            <option value="inherit">{pl?"Ustawienia globalne":"Global default"}</option><option value="on">{pl?"Włącz":"Enable"}</option><option value="off">{pl?"Wyłącz":"Disable"}</option>
          </select>
        </div>)}
        {error&&<p className="cloud-save-v2__error" role="alert">{pl?"Nie udało się zapisać ustawień.":"Could not save preferences."}</p>}
      </div>
    </CloudSaveDialog>}
  </>;
}

export function KrystaCloudIndicator({shop,objectId,native}:{shop:string;objectId:string;native:ReactNode}) {
  const {i18n}=useTranslation();
  const pl=i18n.language.startsWith("pl");
  const [result,setResult]=useState<{key:string;status:Status}|null>(null);
  const [popupKey,setPopupKey]=useState<string|null>(null);
  const key=shop+":"+objectId;
  useEffect(()=>{
    let active=true,busy=false,prioritize=true;
    const refresh=async()=>{
      if (!active || busy || document.hidden) return;
      busy=true;
      try {
        const status=await window.electron.krystaCloudIndicator(shop,objectId,prioritize);
        // A request made while a game is running or a cloud job owns the
        // lock cannot enqueue verification. Retry until a verified result.
        prioritize=status.state==="waiting" || status.state==="syncing" ||
          status.state==="unavailable" || status.state==="error" || status.previous===true;
        if(active) setResult({key,status});
      } catch {
        if(active) setResult(previous=>previous?.key===key && previous.status.provider!=="hydra" ? {key,status:{provider:previous.status.provider,state:"unavailable"}} : null);
      } finally {busy=false;}
    };
    void refresh();
    const timer=setInterval(()=>void refresh(),5000);
    document.addEventListener("visibilitychange",refresh);
    window.addEventListener("krysta:cloud-status-refresh",refresh);
    return ()=>{active=false;clearInterval(timer);document.removeEventListener("visibilitychange",refresh);window.removeEventListener("krysta:cloud-status-refresh",refresh);};
  },[shop,objectId,key]);
  const status=result?.key===key?result.status:null;
  if(status?.state==="native") return <>{native}</>;
  const view=status?appearances[status.state]:null;
  const previous=status?.state==="synced" && status.previous;
  const label=status?.provider==="hydra"&&"__TAURI_INTERNALS__" in window&&(shop==="steam"||shop==="epic")?(pl?"Odzyskiwanie Hydra":"Hydra recovery"):previous?(pl?"Ostatnio zsynchronizowano":"Last synchronized"):view?(pl?view.pl:view.en):(pl?"Sprawdzanie chmury…":"Checking cloud…");
  const provider=status?.provider==="google"?"Google Drive":"Krysta Cloud";
  return <>
    <button type="button" className={`game-details__cloud-sync-button cloud-save-v2__trigger cloud-save-v2__trigger--${previous?"neutral":view?.tone??"neutral"}`} onClick={()=>setPopupKey(key)} title={provider+" · "+label+(status?.at?" · "+new Date(status.at).toLocaleString(i18n.language):"")} aria-haspopup="dialog" aria-expanded={popupKey===key}>
      {status?.state==="waiting"?<ClockIcon size={20}/>:<CloudSaveStatusIcon icon={previous?"cloud":view?.icon??"spinner"}/>}
      {label}
    </button>
    {popupKey===key&&<KrystaCloudPopup key={key} shop={shop} objectId={objectId} status={status} onClose={()=>setPopupKey(null)}/>}
  </>;
}
