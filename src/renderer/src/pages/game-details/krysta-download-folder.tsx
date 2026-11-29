import { useEffect,useState } from "react";
import { FileDirectoryIcon } from "@primer/octicons-react";
import { useTranslation } from "react-i18next";
import type { GameShop } from "@types";

type Folder=Awaited<ReturnType<typeof window.electron.krystaDownloadFolder>>;
export function KrystaDownloadFolder({shop,objectId}:{shop:GameShop;objectId:string}){
  const {i18n}=useTranslation();const pl=i18n.language.startsWith("pl");
  const [folder,setFolder]=useState<Folder>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState(false);
  useEffect(()=>{
    let active=true,loading=false;
    const refresh=async()=>{
      if(!active||loading||document.hidden)return;
      loading=true;
      try{const value=await window.electron.krystaDownloadFolder(shop,objectId);if(active)setFolder(value);}
      catch{if(active)setFolder(null);}
      finally{loading=false;}
    };
    void refresh();const timer=setInterval(()=>void refresh(),15000);
    window.addEventListener("focus",refresh);document.addEventListener("visibilitychange",refresh);
    return()=>{active=false;clearInterval(timer);window.removeEventListener("focus",refresh);document.removeEventListener("visibilitychange",refresh);};
  },[shop,objectId]);
  const label=folder?.kind==="game"?(pl?"Folder pobierania":"Download folder"):folder?.kind==="default"?(pl?"Domyślny folder pobierania":"Default download folder"):(pl?"Folder pobierania":"Download folder");
  const hint=folder?.kind==="download-root"?(pl?"Folder bazowy – brak osobnego katalogu gry":"Download root – no separate game folder"):label;
  const open=async()=>{
    setBusy(true);setError(false);
    try{await window.electron.krystaOpenDownloadFolder(shop,objectId);}
    catch{setError(true);}
    finally{setBusy(false);}
  };
  return <div className="game-details__download-folder">
    <button type="button" className="game-details__cloud-sync-button game-details__download-folder-button"
      disabled={busy||!folder?.available}
      title={hint+(folder?.path?" · "+folder.path:"")+(folder?.available?"":pl?" · Niedostępny":" · Unavailable")}
      aria-label={hint+(folder?.path?" · "+folder.path:"")}
      onClick={()=>void open()}>
      <FileDirectoryIcon size={18}/><span>{label}</span>
    </button>
    {error&&<span role="alert" className="game-details__download-folder-error">{pl?"Nie udało się otworzyć folderu.":"Could not open folder."}</span>}
  </div>;
}
