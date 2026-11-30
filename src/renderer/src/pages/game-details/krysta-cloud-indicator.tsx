import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { getSharedCloudStatus, equalCloudStatus } from "./krysta-cloud-status-request";
import { ClockIcon } from "@primer/octicons-react";
import { Modal } from "@renderer/components";
import "./krysta-cloud-popup.scss";
import { KrystaGameCloud } from "./krysta-game-cloud";
import { KrystaHydraCloud } from "./krysta-hydra-cloud";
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
export function KrystaCloudIndicator({shop,objectId,native}:{shop:string;objectId:string;native:ReactNode}) {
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
        const status=await getSharedCloudStatus(shop,objectId);
        if(active) setResult(previous=>previous?.key===key && equalCloudStatus(previous.status,status) ? previous : {key,status});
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
    {popupKey===key&&(status?.provider==="google"||status?.provider==="synology"?<KrystaHydraCloud key={key} shop={shop} objectId={objectId} provider={status.provider} onClose={()=>setPopupKey(null)}/>:<Modal key={key} visible title={pl?"Zapisy w chmurze":"Cloud saves"} onClose={()=>setPopupKey(null)} clickOutsideToClose={false} className="krysta-cloud-popup"><KrystaGameCloud shop={shop} objectId={objectId}/></Modal>)}
  </>;
}
