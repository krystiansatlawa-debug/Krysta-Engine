import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ArrowClockwiseIcon, CloudIcon, MonitorIcon, PlusIcon } from "@phosphor-icons/react";
import { useTranslation } from "react-i18next";
import { Button, Modal } from "@renderer/components";
import { gameDetailsContext } from "@renderer/context";
import { formatBytes } from "@shared";
import type { CloudSaveConflictResolution } from "@types";
import { CloudSaveModal } from "./cloud-save-v2/cloud-save-modal";
import { CloudSaveV2FileTreeView } from "./cloud-save-v2/cloud-save-v2-file-tree-view";
import { buildCloudSaveV2ComparisonTree, buildCloudSaveV2LocalFileTree } from "./cloud-save-v2/cloud-save-v2-file-tree";
import "./cloud-save-v2/cloud-save-v2.scss";

type Data=Awaited<ReturnType<typeof window.electron.krystaCloudHydraOverview>>;
type Selection=Awaited<ReturnType<typeof window.electron.krystaCloudSelection>>;

// Reuse Hydra's existing panel and file tree. Only the provider adapter is private.
export function KrystaHydraCloud({shop,objectId,provider,onClose}:{shop:string;objectId:string;provider:string;onClose:()=>void}){
  const {t,i18n}=useTranslation("game_details");
  const pl=i18n.language.startsWith("pl");
  const {isGameRunning}=useContext(gameDetailsContext);
  const [data,setData]=useState<Data|null>(null);
  const [selection,setSelection]=useState<Selection|null>(null);
  const [auto,setAuto]=useState<boolean|null>(null);
  const [loading,setLoading]=useState(true);
  const [syncing,setSyncing]=useState(false);
  const [error,setError]=useState<"cloud_save_v2_load_error"|"cloud_save_v2_sync_error"|null>(null);
  const [browser,setBrowser]=useState(false);
  const busy=useRef(false);
  const mounted=useRef(true);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  const refresh=useCallback(async()=>{
    if(isGameRunning||busy.current)return;
    busy.current=true;
    setLoading(true);setError(null);
    try{
      const [next,cfg,scope]=await Promise.all([
        window.electron.krystaCloudHydraOverview(shop,objectId),
        window.electron.krystaCloudConfig(),
        window.electron.krystaCloudSelection(shop,objectId)
      ]);
      if(!mounted.current)return;
      setData(next);setSelection(scope);
      setAuto(!!cfg.autoBackup&&scope.effective.backupSaves);
    }catch{if(mounted.current)setError("cloud_save_v2_load_error");}
    finally{busy.current=false;if(mounted.current)setLoading(false);}
  },[shop,objectId,isGameRunning]);
  useEffect(()=>{
    if(isGameRunning){setLoading(false);return;}
    void refresh();
  },[refresh,isGameRunning]);
  useEffect(()=>{
    let active=true;
    void Promise.all([window.electron.krystaCloudConfig(),window.electron.krystaCloudSelection(shop,objectId)]).then(([cfg,scope])=>{
      if(active){setSelection(scope);setAuto(!!cfg.autoBackup&&scope.effective.backupSaves);}
    }).catch(()=>{});
    return()=>{active=false;};
  },[shop,objectId]);

  const perform=async(action:"backup"|"restore"|"choose"|"reset")=>{
    if(busy.current||isGameRunning)return;
    busy.current=true;setSyncing(true);setError(null);
    try{
      if(action==="backup"){
        if(!await window.electron.krystaCloudBackup(shop,objectId))throw Error("Backup not completed");
      }else if(action==="restore"){
        const version=data?.overview.activeRemoteSnapshot?.id;
        if(!version)throw Error("No snapshot");
        if(!await window.electron.krystaCloudRestore(shop,objectId,version))return;
      }else{
        await window.electron.krystaSaveFolderChange(shop,objectId,action);
      }
    }catch{if(mounted.current)setError("cloud_save_v2_sync_error");return;}
    finally{busy.current=false;if(mounted.current)setSyncing(false);}
    await refresh();
  };
  const sync=()=>{
    switch(data?.overview.suggestedAction){
      case "upload":void perform("backup");break;
      case "restore":void perform("restore");break;
      default:void refresh();
    }
  };
  const resolve=(resolution:CloudSaveConflictResolution)=>void perform(resolution==="keep-local"?"backup":"restore");
  const toggle=async(enabled:boolean)=>{
    if(busy.current)throw Error("Cloud busy");
    busy.current=true;
    try{
      if(provider==="google"){
        if(enabled){
          const c=await window.electron.krystaCloudConfig();
          if(!c.autoBackup){
            const result=await window.electron.krystaCloudAuto(true);
            if(!result.autoBackup)throw Error("Automatic sync not enabled");
          }
          if(!c.syncBeforeLaunch)await window.electron.krystaCloudSyncBeforeLaunch(true);
        }
        const scope=await window.electron.krystaCloudGameSelection(shop,objectId,"backupSaves",enabled);
        setSelection(scope);
      }else{
        const result=await window.electron.krystaCloudAuto(enabled);
        if(!!result.autoBackup!==enabled)throw Error("Automatic sync unchanged");
        if(enabled)await window.electron.krystaCloudSyncBeforeLaunch(true);
      }
      setAuto(enabled);
    }finally{busy.current=false;}
  };
  const changeSelection=async(kind:string,value:boolean|null)=>{
    if(busy.current||isGameRunning)return;
    busy.current=true;setSyncing(true);
    try{
      const scope=await window.electron.krystaCloudGameSelection(shop,objectId,kind,value);
      setSelection(scope);
      const c=await window.electron.krystaCloudConfig();
      setAuto(!!c.autoBackup&&scope.effective.backupSaves);
    }catch{setError("cloud_save_v2_sync_error");}
    finally{busy.current=false;setSyncing(false);}
  };
  const details=data?.details;
  const conflict=data?.overview.state==="conflict"&&!!details?.activeSnapshot;
  const roots=useMemo(()=>!details?[]:conflict?buildCloudSaveV2ComparisonTree(details.comparisons,details.customPaths):buildCloudSaveV2LocalFileTree(details.local.files,details.customPaths),[details,conflict]);
  const disabled=loading||syncing||isGameRunning;
  const noOp=()=>{};
  return <>
    <CloudSaveModal visible={!browser} onClose={onClose}
      showLaunchConflictWarning={false} overview={data?.overview??null}
      isLoading={loading} isSyncing={syncing} isGameRunning={isGameRunning}
      hasExecutablePath={true} requiresRom={false} discProvider={null}
      onRetryRetroArchExecutable={noOp} onConfigureRetroArch={noOp}
      isAutomaticSyncEnabled={auto} hasError={!!error||!!data?.remoteUnavailable}
      onRetryEmulatorConfig={noOp} onRetryDiscIdentity={noOp} onConfigureEmulator={noOp}
      errorMessageKey={error??(data?.remoteUnavailable?"cloud_save_v2_load_error":null)}
      progress={null} onSync={sync} onOpenFileBrowser={()=>setBrowser(true)}
      onSelectExecutable={()=>setBrowser(true)} onAutomaticSyncChange={toggle}
      onResolveConflict={resolve}
      additionalContent={(!data&&!loading||!!error)?<div className="cloud-save-v2__browser-toolbar-actions"><Button theme="outline" disabled={disabled} onClick={()=>void refresh()}>{pl?"Sprawdź ponownie":"Check again"}</Button><Button theme="outline" onClick={()=>setBrowser(true)}>{pl?"Lokalizacje zapisów":"Save locations"}</Button></div>:undefined}/>
    <Modal visible={browser} onClose={()=>setBrowser(false)}
      title={pl?"Lokalizacje zapisów gry":"Game save locations"}
      className={`cloud-save-v2__file-browser-modal ${conflict?"cloud-save-v2__file-browser-modal--comparison":""}`}>
      <div className="cloud-save-v2__file-browser">
        <div className="cloud-save-v2__browser-toolbar">
          <div className="cloud-save-v2__browser-source-summary">
            <span><MonitorIcon size={20}/><strong>{details?.local.fileCount??0}</strong>{details?formatBytes(details.local.totalSizeBytes):"—"}</span>
            {details?.activeSnapshot&&<span><CloudIcon size={20}/><strong>{details.activeSnapshot.fileCount}</strong>{formatBytes(details.activeSnapshot.totalSizeBytes)}</span>}
          </div>
          <div className="cloud-save-v2__browser-toolbar-actions">
            <Button theme="outline" disabled={disabled} onClick={()=>void refresh()}><ArrowClockwiseIcon size={18}/>{pl?"Odśwież":"Refresh"}</Button>
            <Button disabled={disabled} onClick={()=>void perform("choose")}><PlusIcon size={18}/>{pl?"Dodaj lokalizację":"Add location"}</Button>
          </div>
        </div>
        {error&&<p role="alert" className="cloud-save-v2__error">{t(error)}</p>}
        {data?.remoteUnavailable&&<p className="cloud-save-v2__partial-warning">{pl?"Chmura niedostępna. Lokalne pliki są nadal widoczne.":"Cloud unavailable. Local files are still visible."}</p>}
        {isGameRunning&&<p className="cloud-save-v2__game-running-warning">{t("cloud_save_v2_close_game_before_manual_sync")}</p>}
        <div className={conflict?"cloud-save-v2__browser-table-scroll":"cloud-save-v2__browser-local-tree"} style={{flex:1,minHeight:0,overflow:"auto"}}>
          {roots.length>0?<CloudSaveV2FileTreeView roots={roots} mode={conflict?"comparison":"local"}
            onOpenFolder={folder=>void window.electron.openFolder(folder)}
            onRebindCustomPath={()=>void perform("choose")}
            onRemoveCustomPath={()=>void perform("reset")} customPathActionsDisabled={disabled}/>
            :<p className="cloud-save-v2__browser-empty">{loading?(pl?"Wykrywanie zapisów…":"Detecting saves…"):(pl?"Nie wykryto lokalnych zapisów. Możesz wskazać folder lub utworzyć zapis w grze.":"No local saves found. Choose a folder or create a save in-game.")}</p>}
        </div>
        {provider==="google"&&selection&&<details>
          <summary>{pl?"Zakres synchronizacji":"Sync selection"}</summary>
          {([["backupSaves","Zapisy gry","Game saves"],["backupAchievements","Osiągnięcia","Achievements"],["backupScreenshots","Zrzuty ekranu","Screenshots"],["backupRecordings","Nagrania","Recordings"],["backupSouvenirs","Pamiątki","Souvenirs"]] as const).map(([kind,label,en])=>
            <div className="cloud-save-v2__toggle-row" key={kind}>
              <span>{pl?label:en}</span>
              <select aria-label={pl?label:en} disabled={disabled} value={selection.overrides[kind]===undefined?"inherit":selection.overrides[kind]?"on":"off"} onChange={event=>void changeSelection(kind,event.target.value==="inherit"?null:event.target.value==="on")}>
                <option value="inherit">{pl?"Globalne":"Global"}</option><option value="on">{pl?"Włącz":"Enable"}</option><option value="off">{pl?"Wyłącz":"Disable"}</option>
              </select>
            </div>)}
        </details>}
      </div>
    </Modal>
  </>;
}
