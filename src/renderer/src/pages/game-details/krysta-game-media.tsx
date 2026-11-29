import { useEffect,useState } from "react";
import { useTranslation } from "react-i18next";
import { Camera,Film,Cloud,CloudCheck,CloudOff,Clock,AlertTriangle,RefreshCw } from "lucide-react";
import { GameScreenshots } from "./game-screenshots/game-screenshots";
import type { ScreenshotsGame } from "./game-screenshots/game-screenshots-modal";
import "./krysta-game-media.scss";
type Data=Awaited<ReturnType<typeof window.electron.krystaGameMediaStatus>>;
const states={empty:["Brak plików","No files"],disabled:["Kopia Google Drive wyłączona","Google Drive backup off"],unavailable:["Chmura niedostępna","Cloud unavailable"],synced:["Zsynchronizowano","Synced"],error:["Błąd synchronizacji","Sync error"],syncing:["Synchronizowanie…","Syncing…"],waiting:["Oczekuje na synchronizację","Waiting for sync"]} as const;
function MediaStatus({data,pl}:{data?:Data["screenshots"];pl:boolean}){
 const state=data?.state;
 const Icon=state==="synced"?CloudCheck:state==="disabled"||state==="unavailable"?CloudOff:state==="error"?AlertTriangle:state==="syncing"?RefreshCw:state==="waiting"?Clock:Cloud;
 return <small className="krysta-game-media__status" data-state={state}><Icon size={16}/>{state?states[state][pl?0:1]:pl?"Sprawdzanie…":"Checking…"}{data&&data.total>0&&state!=="disabled"?" · "+data.synced+"/"+data.total:""}</small>;
}
export function KrystaGameMedia({game,catalogueGame}:{game:ScreenshotsGame;catalogueGame:ScreenshotsGame}){
 const {i18n}=useTranslation();const pl=i18n.language.startsWith("pl");
 const [data,setData]=useState<Data>();const [expanded,setExpanded]=useState(false);const [error,setError]=useState(false);
 useEffect(()=>{
  let active=true,busy=false;
  const load=async()=>{if(!active||busy||document.hidden)return;busy=true;try{const value=await window.electron.krystaGameMediaStatus(game.shop,game.objectId);if(active){setData(value);setError(false);}}catch{if(active)setError(true);}finally{busy=false;}};
  void load();const timer=setInterval(()=>void load(),30000);const unsub=window.electron.onLocalScreenshotsChange(()=>void load());window.addEventListener("focus",load);
  return()=>{active=false;clearInterval(timer);unsub();window.removeEventListener("focus",load);};
 },[game.shop,game.objectId]);
 const clips=data?.clips??[];
 const hasPhotos=(data?.screenshots.total??0)>0;
 if(!hasPhotos&&!clips.length)return null;
 return <section className="krysta-game-media">
   {hasPhotos&&<><div className="krysta-game-media__heading"><span><Camera size={18}/>{pl?"Moje zrzuty ekranu":"My screenshots"}</span><MediaStatus data={data?.screenshots} pl={pl}/></div>
   <GameScreenshots libraryGame={game} catalogueGame={catalogueGame} privateOnly/></>}
   {clips.length>0&&<>
   <div className="krysta-game-media__heading"><span><Film size={18}/>{pl?"Moje nagrania":"My recordings"}</span><MediaStatus data={data?.recordings} pl={pl}/></div>
   {error&&<small role="alert">{pl?"Nie udało się odczytać statusu multimediów.":"Could not load media status."}</small>}
   <div className="krysta-game-media__grid">{(expanded?clips:clips.slice(0,4)).map(clip=><button key={clip.id} type="button" onClick={()=>void window.electron.krystaRecordingOpen(clip.id).catch(()=>setError(true))} title={pl?"Otwórz w odtwarzaczu":"Open in player"}>
     {clip.thumbnail?<img src={clip.thumbnail} loading="lazy" alt=""/>:<Film size={32}/>}
     <strong>{clip.achievement||new Date(clip.createdAt).toLocaleString(i18n.language)}</strong><small>{Math.floor(clip.duration/60)}:{String(Math.floor(clip.duration%60)).padStart(2,"0")}</small>
   </button>)}</div>
   {clips.length>4&&<button type="button" onClick={()=>setExpanded(x=>!x)}>{expanded?(pl?"Pokaż mniej":"Show less"):(pl?"Pokaż wszystkie":"Show all")}</button>}
   </>}
 </section>;
}
