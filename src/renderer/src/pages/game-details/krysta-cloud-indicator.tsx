import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ClockIcon } from "@primer/octicons-react";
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
export function KrystaCloudIndicator({shop,objectId,onOpen,native}:{shop:string;objectId:string;onOpen:()=>void;native:ReactNode}) {
  const {i18n}=useTranslation();
  const pl=i18n.language.startsWith("pl");
  const [result,setResult]=useState<{key:string;status:Status}|null>(null);
  const key=shop+":"+objectId;
  useEffect(()=>{
    let active=true,busy=false;
    const refresh=async()=>{
      if (!active || busy || document.hidden) return;
      busy=true;
      try {
        const status=await window.electron.krystaCloudIndicator(shop,objectId);
        if(active) setResult({key,status});
      } catch {
        if(active) setResult(previous=>previous?.key===key && previous.status.provider!=="hydra" ? {key,status:{provider:previous.status.provider,state:"unavailable"}} : null);
      } finally {busy=false;}
    };
    void refresh();
    const timer=setInterval(()=>void refresh(),5000);
    document.addEventListener("visibilitychange",refresh);
    return ()=>{active=false;clearInterval(timer);document.removeEventListener("visibilitychange",refresh);};
  },[shop,objectId,key]);
  const status=result?.key===key?result.status:null;
  if(status?.state==="native") return <>{native}</>;
  if(!status) return <button type="button" className="game-details__cloud-sync-button" onClick={onOpen}><CloudSaveStatusIcon icon="spinner"/>{pl?"Sprawdzanie chmury…":"Checking cloud…"}</button>;
  const view=appearances[status.state];
  const label=pl?view.pl:view.en;
  const provider=status.provider==="google"?"Google Drive":"Synology Drive";
  return <button type="button" className={`game-details__cloud-sync-button cloud-save-v2__trigger cloud-save-v2__trigger--${view.tone}`} onClick={onOpen} title={provider+" · "+(pl?"Zapisy gry":"Game saves")+(status.at?" · "+new Date(status.at).toLocaleString(i18n.language):"")} aria-live="polite">
    {status.state==="waiting"?<ClockIcon size={20}/>:<CloudSaveStatusIcon icon={view.icon}/>}
    {label}
  </button>;
}
