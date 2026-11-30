import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ClockIcon } from "@primer/octicons-react";
import { Button, Modal } from "@renderer/components";
import "./krysta-cloud-popup.scss";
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
function KrystaCloudPopup({shop,objectId,status,onClose,onAdvanced}:{shop:string;objectId:string;status:Status|null;onClose:()=>void;onAdvanced:()=>void}) {
  const {i18n}=useTranslation();
  const pl=i18n.language.startsWith("pl");
  const [cfg,setCfg]=useState<Awaited<ReturnType<typeof window.electron.krystaCloudConfig>>|null>(null);
  const [folder,setFolder]=useState<{folder:string|null}|null>(null);
  const [selection,setSelection]=useState<Awaited<ReturnType<typeof window.electron.krystaCloudSelection>>|null>(null);
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState("");
  const [error,setError]=useState(false);
  const [comparison,setComparison]=useState<Awaited<ReturnType<typeof window.electron.krystaCloudCompare>>|null>(null);
  useEffect(()=>{
    let active=true;
    void Promise.allSettled([window.electron.krystaCloudConfig(),window.electron.krystaSaveFolderStatus(shop,objectId),window.electron.krystaCloudSelection(shop,objectId)]).then(([c,f,sel])=>{
      if(!active)return;
      if(c.status==="fulfilled")setCfg(c.value);
      if(f.status==="fulfilled")setFolder(f.value);
      if(sel.status==="fulfilled")setSelection(sel.value);
    });
    return()=>{active=false;};
  },[shop,objectId]);
  const provider=status?.provider??cfg?.provider;
  const providerName=provider==="google"?"Google Drive":provider==="synology"?"Synology Drive":provider==="local"?(pl?"Folder lokalny":"Local folder"):"Krysta Cloud";
  const view=status&&status.state!=="native"?appearances[status.state]:null;
  const synchronize=async()=>{
    if(busy)return;
    setBusy(true);setError(false);setNotice("");setComparison(null);
    try{
      const result=await window.electron.krystaCloudCompare(shop,objectId);
      setComparison(result);
      if(result.state==="same")setNotice(pl?"Zapisy są zgodne z kopią w chmurze.":"Saves match the cloud backup.");
      else if(result.state==="different")setNotice(pl?"Wykryto różnice. Wybierz wersję w szczegółach synchronizacji.":"Different saves found. Choose a version in sync details.");
      else if(result.state==="unavailable")setNotice(pl?"Nie udało się zweryfikować kopii. Spróbuj ponownie lub otwórz szczegóły.":"Could not verify the backup. Retry or open details.");
      else if(!result.localFiles)setNotice(pl?"Nie wykryto lokalnych zapisów. Sprawdź lokalizację w szczegółach.":"No local saves found. Check their location in details.");
      else if(await window.electron.krystaCloudBackup(shop,objectId)){
        setComparison(null);
        setNotice(pl?"Utworzono kopię. Ikona chmury potwierdzi przesłanie po weryfikacji.":"Backup created. The cloud icon confirms upload after verification.");
      }
    }catch{setError(true);}
    finally{setBusy(false);}
  };
  return <Modal visible title={pl?"Synchronizacja zapisów":"Save synchronization"} description={providerName} onClose={onClose} clickOutsideToClose={!busy} className="krysta-cloud-popup">
    <div className="krysta-cloud-popup__body">
      <div className="krysta-cloud-popup__status" data-state={status?.state??"loading"} role="status">
        <CloudSaveStatusIcon icon={busy?"spinner":view?.icon??"spinner"} size={30}/>
        <div><strong>{busy?(pl?"Sprawdzanie zapisów…":"Checking saves…"):view?(pl?view.pl:view.en):(pl?"Sprawdzanie chmury…":"Checking cloud…")}</strong>
        {status?.at&&<small>{pl?"Ostatnie potwierdzenie: ":"Last verified: "}{new Date(status.at).toLocaleString(i18n.language)}</small>}</div>
      </div>
      <dl className="krysta-cloud-popup__details">
        <div><dt>{pl?"Automatyczna synchronizacja":"Automatic synchronization"}</dt><dd>{cfg?(cfg.autoBackup&&selection?.effective.backupSaves!==false?(pl?"Włączona":"On"):(pl?"Wyłączona":"Off")):"—"}</dd></div>
        <div><dt>{pl?"Lokalizacja zapisów":"Save location"}</dt><dd>{folder?(folder.folder?(pl?"Ręczna":"Custom"):(pl?"Automatyczna":"Automatic")):"—"}</dd></div>
      </dl>
      {folder?.folder&&<small className="krysta-cloud-popup__path">{folder.folder}</small>}
      {comparison&&<div className="krysta-cloud-popup__comparison"><span>{pl?"Lokalnie":"Local"}: <strong>{comparison.localFiles}</strong></span><span>{pl?"W chmurze":"Cloud"}: <strong>{comparison.cloudFiles}</strong></span></div>}
      {notice&&<p className="krysta-cloud-popup__message" role="status">{notice}</p>}
      {error&&<p className="krysta-cloud-popup__message krysta-cloud-popup__message--error" role="alert">{pl?"Nie udało się zsynchronizować zapisów. Otwórz szczegóły, aby sprawdzić przyczynę.":"Save synchronization failed. Open details to investigate."}</p>}
      <div className="krysta-cloud-popup__actions">
        <Button theme="primary" disabled={busy||!cfg||status?.state==="syncing"} onClick={()=>void synchronize()}>{pl?"Synchronizuj teraz":"Sync now"}</Button>
        <Button theme="outline" disabled={busy} onClick={onAdvanced}>{pl?"Szczegóły i historia":"Details and history"}</Button>
      </div>
    </div>
  </Modal>;
}

export function KrystaCloudIndicator({shop,objectId,onOpen,native}:{shop:string;objectId:string;onOpen:()=>void;native:ReactNode}) {
  const {i18n}=useTranslation();
  const pl=i18n.language.startsWith("pl");
  const [result,setResult]=useState<{key:string;status:Status}|null>(null);
  const [popupKey,setPopupKey]=useState<string|null>(null);
  const key=shop+":"+objectId;
  useEffect(()=>{
    let active=true,busy=false;
    const refresh=async()=>{
      if (!active || busy || document.hidden || !document.hasFocus()) return;
      busy=true;
      try {
        const status=await window.electron.krystaCloudIndicator(shop,objectId);
        if(active) setResult(previous=>previous?.key===key && previous.status.provider===status.provider && previous.status.state===status.state && previous.status.at===status.at && previous.status.reason===status.reason ? previous : {key,status});
      } catch {
        if(active) setResult(previous=>previous?.key===key && previous.status.provider!=="hydra" ? {key,status:{provider:previous.status.provider,state:"unavailable"}} : null);
      } finally {busy=false;}
    };
    void refresh();
    const timer=setInterval(()=>void refresh(),15000);
    window.addEventListener("focus",refresh);
    document.addEventListener("visibilitychange",refresh);
    return ()=>{active=false;clearInterval(timer);window.removeEventListener("focus",refresh);document.removeEventListener("visibilitychange",refresh);};
  },[shop,objectId,key]);
  const status=result?.key===key?result.status:null;
  if(status?.state==="native") return <>{native}</>;
  const view=status?appearances[status.state]:null;
  const label=view?(pl?view.pl:view.en):(pl?"Sprawdzanie chmury…":"Checking cloud…");
  const provider=status?.provider==="google"?"Google Drive":"Krysta Cloud";
  return <>
    <button type="button" className={`game-details__cloud-sync-button cloud-save-v2__trigger cloud-save-v2__trigger--${view?.tone??"neutral"}`} onClick={()=>setPopupKey(key)} title={provider+" · "+label} aria-haspopup="dialog" aria-expanded={popupKey===key}>
      {status?.state==="waiting"?<ClockIcon size={20}/>:<CloudSaveStatusIcon icon={view?.icon??"spinner"}/>}
      {label}
    </button>
    {popupKey===key&&<KrystaCloudPopup key={key} shop={shop} objectId={objectId} status={status} onClose={()=>setPopupKey(null)} onAdvanced={()=>{setPopupKey(null);onOpen();}}/>}
  </>;
}
