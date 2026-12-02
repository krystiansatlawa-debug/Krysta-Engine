import { useEffect, useState } from "react";
import { AlertIcon, CheckCircleIcon, InfoIcon, SyncIcon } from "@primer/octicons-react";
import type { GameShop } from "@types";

type SourceStatus = Awaited<ReturnType<typeof window.electron.getAchievementSourceStatus>>;

export function AchievementSourceIndicator({shop,objectId,running,pl,refreshingAchievements=false,onRefreshAchievements}: {shop:GameShop;objectId:string;running:boolean;pl:boolean;refreshingAchievements?:boolean;onRefreshAchievements?:()=>Promise<boolean>}) {
  const [result,setResult] = useState<SourceStatus | null>(null);
  const [refresh,setRefresh] = useState(0);
  const [loading,setLoading] = useState(false);

  useEffect(()=>{
    if (running) { setLoading(false); return; }
    let active=true;
    setLoading(true);
    window.electron.getAchievementSourceStatus(objectId,shop)
      .then(value=>{if(active)setResult(value);})
      .catch(()=>{if(active)setResult({state:"error",sources:[],count:0});})
      .finally(()=>{if(active)setLoading(false);});
    return ()=>{active=false;};
  },[shop,objectId,running,refresh]);

  const state=result?.state;
  const detected=state==="detected";
  const caution=state==="waiting" || state==="error";
  const label=loading || !result && !running ? (pl?"Sprawdzanie źródła…":"Checking source…") :
    detected ? (pl?"Wykryto źródło osiągnięć":"Achievement source detected") :
    state==="waiting" ? (pl?"Oczekiwanie na plik osiągnięć":"Waiting for achievement file") :
    state==="account" ? (pl?"Źródło zależne od integracji":"Integration-dependent source") :
    state==="error" ? (pl?"Nie udało się sprawdzić źródła":"Source check failed") :
    state==="paused" || running && !result ? (pl?"Sprawdzanie wstrzymane podczas gry":"Check paused during gameplay") :
    (pl?"Nie wykryto źródła osiągnięć":"No achievement source detected");
  const detail=result && detected
    ? (pl? `Pliki: ${result.count}. Format: ${result.sources.join(", ")}. Odblokowanie wymaga testu w grze.` : `Files: ${result.count}. Format: ${result.sources.join(", ")}. Unlocks require an in-game test.`)
    : state==="account"
      ? (result?.sources.filter(Boolean).length ? result.sources.filter(Boolean).join(", ") + (pl?" — postęp z konta.":" — account progress.") : (pl?"Status lokalnego zapisu nie potwierdza synchronizacji konta.":"Local file status does not verify account sync."))
      : state==="waiting"
        ? (pl?"Plik może powstać po pierwszym odblokowaniu.":"The file may appear after the first unlock.")
        : (pl?"Brak potwierdzonego źródła postępu.":"No confirmed progress source.");
  return (
    <div role="status" style={{padding:"8px 0",display:"flex",flexDirection:"column",gap:4}}>
      <div style={{display:"flex",gap:6,alignItems:"center",fontSize:12}}>
        <span style={{color:detected?"#54c78a":caution?"#e9b65b":"inherit"}}>
          {detected?<CheckCircleIcon size={16}/>:caution?<AlertIcon size={16}/>:<InfoIcon size={16}/>}
        </span>
        <span style={{flex:1}}>{label}</span>
        <button type="button" disabled={loading||running||refreshingAchievements} onClick={()=>{setRefresh(x=>x+1);void onRefreshAchievements?.();}} title={pl?"Odśwież osiągnięcia":"Refresh achievements"} aria-label={pl?"Odśwież osiągnięcia":"Refresh achievements"} style={{background:"none",border:0,color:"inherit",cursor:loading||running?"default":"pointer",padding:4}}><SyncIcon size={14}/></button>
      </div>
      {!loading && <small style={{opacity:.75,overflowWrap:"anywhere"}}>{detail}{running && result ? (pl?" Ostatni wynik przed grą.":"Last result before gameplay."):""}</small>}
    </div>
  );
}
