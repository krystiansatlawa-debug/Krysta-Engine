import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Camera, Film, Cloud, CloudCheck, CloudOff, Clock, AlertTriangle, RefreshCw } from "lucide-react";
import { createScreenshotWriteBus, toLocalScreenshotUrl } from "@shared";
import { useFeature } from "@renderer/hooks";
import type { ScreenshotsGame } from "./game-screenshots/game-screenshots-modal";
import { GameScreenshotThumbnail } from "./game-screenshots/game-screenshot-thumbnail";
import { LocalScreenshotTile } from "./game-screenshots/local-screenshot-tile";
import { useMyGameScreenshots } from "./game-screenshots/use-my-game-screenshots";
import { useLocalScreenshotActions } from "./game-screenshots/use-local-screenshot-actions";
import { useMyScreenshotsViewer } from "./game-screenshots/use-my-screenshots-viewer";
import { MyScreenshotsLightbox } from "./game-screenshots/my-screenshots-lightbox";
import { getMyScreenshotsEntryKey, type MyScreenshotsEntry } from "./game-screenshots/my-screenshots-entries";
import { GalleryLightbox } from "./gallery-slider/gallery-lightbox";
import type { GalleryMediaItem } from "./gallery-slider/gallery-slider";
import "./game-screenshots/game-screenshots.scss";
import "./krysta-game-media.scss";

type Data = Awaited<ReturnType<typeof window.electron.krystaGameMediaStatus>>;
type Souvenir = Awaited<ReturnType<typeof window.electron.getKrystaSouvenirGallery>>[number];
type Tile =
  | { kind: "screenshot"; id: string; time: number; entry: MyScreenshotsEntry }
  | { kind: "achievement"; id: string; time: number; item: Souvenir }
  | { kind: "recording"; id: string; time: number; clip: Data["clips"][number] };

const states = {empty:["Brak plików","No files"],disabled:["Kopia Google Drive wyłączona","Google Drive backup off"],unavailable:["Chmura niedostępna","Cloud unavailable"],synced:["Zsynchronizowano","Synced"],error:["Błąd synchronizacji","Sync error"],syncing:["Synchronizowanie…","Syncing…"],waiting:["Oczekuje na synchronizację","Waiting for sync"]} as const;
function MediaStatus({data,pl}:{data?:Data["screenshots"];pl:boolean}) {
  const state = data?.state;
  const Icon = state==="synced"?CloudCheck:state==="disabled"||state==="unavailable"?CloudOff:state==="error"?AlertTriangle:state==="syncing"?RefreshCw:state==="waiting"?Clock:Cloud;
  return <small className="krysta-game-media__status" data-state={state}><Icon size={16}/>{state?states[state][pl?0:1]:pl?"Sprawdzanie…":"Checking…"}{data&&data.total>0&&state!=="disabled"?" · "+data.synced+"/"+data.total:""}</small>;
}

export function KrystaGameMedia({game}:{game:ScreenshotsGame;catalogueGame:ScreenshotsGame}) {
  const { i18n } = useTranslation();
  const pl = i18n.language.startsWith("pl");
  const { isFeatureEnabled, Feature } = useFeature();
  const [writeBus] = useState(createScreenshotWriteBus);
  const [data,setData] = useState<Data>();
  const [souvenirs,setSouvenirs] = useState<Souvenir[]>([]);
  const [limit,setLimit] = useState(4);
  const [selected,setSelected] = useState<string|null>(null);
  const [error,setError] = useState(false);
  const mine = useMyGameScreenshots({shop:game.shop,objectId:game.objectId,sort:"recent",take:40,isEnabled:true,writeBus});
  const { collection } = mine;
  const local = useLocalScreenshotActions();
  const viewer = useMyScreenshotsViewer({
    lightbox:collection.lightbox,feed:collection.feed,localScreenshots:mine.localScreenshots,
    hasLocalLoaded:mine.hasLoaded,uploadedItems:collection.feed.items,getUploadStatus:local.getUploadStatus,
  });
  useEffect(()=>{
    let active=true,busy=false,revision=0;
    const load=async()=>{
      if(!active||busy||document.hidden||!document.hasFocus())return;
      busy=true;
      const started=revision;
      try {
        const [status, captures] = await Promise.allSettled([
          window.electron.krystaGameMediaStatus(game.shop,game.objectId),
          window.electron.getKrystaSouvenirGallery(game.shop+":"+game.objectId),
        ]);
        if(!active||started!==revision)return;
        if(status.status==="fulfilled")setData(status.value);
        if(captures.status==="fulfilled")setSouvenirs(captures.value.filter(row=>row.gameKey===game.shop+":"+game.objectId));
        setError(status.status==="rejected"||captures.status==="rejected");
      } finally {
        busy=false;
        if(active&&started!==revision)void load();
      }
    };
    const onChange=()=>{revision++;void load();};
    const unsub=window.electron.onLocalScreenshotsChange(onChange);
    void load();
    const timer=setInterval(()=>void load(),120000);
    window.addEventListener("focus",load);
    document.addEventListener("visibilitychange",load);
    return()=>{active=false;clearInterval(timer);unsub();window.removeEventListener("focus",load);document.removeEventListener("visibilitychange",load);};
  },[game.shop,game.objectId]);

  const entries = useMemo<MyScreenshotsEntry[]>(()=>mine.items.map(item=>item.kind==="local"
    ? {kind:"local",time:item.screenshot.capturedAt,screenshot:item.screenshot}
    : {kind:"uploaded",time:item.screenshot.capturedAt,screenshot:item.screenshot}),[mine.items]);
  const tiles = useMemo<Tile[]>(()=>{
    const paths=new Set<string>();
    const ids=new Set<string>();
    const clientIds=new Set<string>();
    const fingerprints=new Set<string>();
    const photoKey=(file:string)=>data?.photoFingerprints?.[file];
    const rememberPhoto=(file:string)=>{ const hash=photoKey(file); if(hash)fingerprints.add(hash); };
    const isDuplicatePhoto=(file:string)=>{ const hash=photoKey(file); return !!hash&&fingerprints.has(hash); };
    const pathKey=(value:string)=>value.replace(/\\/g,"/").replace(/\/+/g,"/").toLowerCase();
    const publishedIds=new Set(entries.flatMap(entry=>entry.kind==="uploaded"?[entry.screenshot.id]:[]));
    for(const screenshot of mine.localScreenshots) {
      if(screenshot.screenshotId&&publishedIds.has(screenshot.screenshotId)){
        paths.add(pathKey(screenshot.path));
        clientIds.add(screenshot.clientId);
        rememberPhoto(screenshot.path);
      }
    }
    const result:Tile[]=[];
    for(const entry of entries){
      const id=getMyScreenshotsEntryKey(entry);
      if(ids.has(id))continue;
      ids.add(id);
      if(entry.kind==="local"){
        const path=pathKey(entry.screenshot.path);
        if(paths.has(path)||isDuplicatePhoto(entry.screenshot.path))continue;
        paths.add(path);
        clientIds.add(entry.screenshot.clientId);
        rememberPhoto(entry.screenshot.path);
      }
      result.push({kind:"screenshot",id:getMyScreenshotsEntryKey(entry),time:entry.time,entry});
    }
    for(const item of souvenirs){
      const path=pathKey(item.path);
      const clientId=item.id.replace(/^(?:private|pending):/,"");
      if(paths.has(path)||clientIds.has(clientId)||ids.has("achievement:"+item.id)||isDuplicatePhoto(item.path))continue;
      rememberPhoto(item.path);
      ids.add("achievement:"+item.id);
      paths.add(path);
      result.push({kind:"achievement",id:"achievement:"+item.id,time:item.capturedAt,item});
    }
    for(const clip of data?.clips??[]){
      const id="recording:"+clip.id;
      if(ids.has(id))continue;
      ids.add(id);
      result.push({kind:"recording",id,time:Date.parse(clip.createdAt)||0,clip});
    }
    return result.sort((a,b)=>b.time-a.time||a.id.localeCompare(b.id));
  },[entries,mine.localScreenshots,souvenirs,data]);
  const achievementMedia = useMemo<GalleryMediaItem[]>(()=>tiles.flatMap(tile=>tile.kind==="achievement"?[{
    id:tile.id,type:"image" as const,src:toLocalScreenshotUrl(tile.item.path),alt:tile.item.achievementNames.join(", ")||tile.item.gameTitle,
  }]:[]),[tiles]);
  const activeIndex=selected?achievementMedia.findIndex(item=>item.id===selected):-1;
  const hasPhotos=tiles.some(tile=>tile.kind!=="recording");
  const hasRecordings=tiles.some(tile=>tile.kind==="recording");
  const { feed,actions,lightbox }=collection;
  if(!tiles.length)return null;
  const date=(time:number)=>time>0?new Date(time).toLocaleString(i18n.language):"";
  return <section className="krysta-game-media">
    <div className="krysta-game-media__heading"><span><Camera size={18}/>{pl?"Moje zdjęcia i nagrania":"My screenshots and recordings"}</span></div>
    <div className="krysta-game-media__heading">
      {hasPhotos&&<span><Camera size={16}/><MediaStatus data={data?.screenshots} pl={pl}/></span>}
      {hasRecordings&&<span><Film size={16}/><MediaStatus data={data?.recordings} pl={pl}/></span>}
    </div>
    {(error||mine.hasFailed||mine.isPartial)&&<small role="alert">{pl?"Nie udało się wczytać części multimediów.":"Some media could not be loaded."}</small>}
    <div className="krysta-game-media__compact-grid">
      {tiles.slice(0,limit).map(tile=><div key={tile.id} className="krysta-game-media__tile">
        {tile.kind==="recording"?<button type="button" className="game-screenshots-box__thumbnail" title={pl?"Odtwórz nagranie":"Play recording"} aria-label={pl?"Odtwórz nagranie":"Play recording"} onClick={()=>void window.electron.krystaRecordingOpen(tile.clip.id).catch(()=>setError(true))}>
          {tile.clip.thumbnail?<img className="game-screenshots-box__thumbnail-image" src={tile.clip.thumbnail} loading="lazy" alt=""/>:<span className="game-screenshots-box__thumbnail-placeholder"><Film size={32}/></span>}
        </button>:tile.kind==="achievement"?<button type="button" className="game-screenshots-box__thumbnail" onClick={()=>setSelected(tile.id)}><img className="game-screenshots-box__thumbnail-image" src={toLocalScreenshotUrl(tile.item.path)} loading="lazy" alt={tile.item.achievementNames.join(", ")||tile.item.gameTitle}/></button>:tile.entry.kind==="local"?<LocalScreenshotTile
          screenshot={tile.entry.screenshot} alt={local.describe(tile.entry.screenshot)} isBusy={local.busyIds.has(tile.entry.screenshot.clientId)} uploadStatus={local.getUploadStatus(tile.entry.screenshot)}
          onOpen={screenshot=>viewer.openEntry({kind:"local",time:screenshot.capturedAt,screenshot})} onDelete={local.requestDelete}
        />:<GameScreenshotThumbnail screenshot={tile.entry.screenshot} isLiking={actions.likingIds.has(tile.entry.screenshot.id)} showCommentCount={isFeatureEnabled(Feature.ScreenshotComments)}
          onOpen={screenshot=>viewer.openEntry({kind:"uploaded",time:screenshot.capturedAt,screenshot})} onLike={screenshot=>void actions.toggleLike(screenshot)} onImageError={lightbox.refreshScreenshot}/>}
        <small style={{display:"flex",alignItems:"center",gap:5}}>{tile.kind==="recording"?<><Film size={14}/>{pl?"Nagranie":"Recording"} · {Math.floor(tile.clip.duration/60)}:{String(Math.floor(tile.clip.duration%60)).padStart(2,"0")}</>:<><Camera size={14}/>{pl?"Zdjęcie":"Screenshot"}</>}</small>
        <small>{date(tile.time)}</small>
      </div>)}
    </div>
    {(tiles.length>limit||feed.hasMore)&&<button type="button" disabled={feed.isLoading} onClick={()=>{setLimit(n=>n+20);if(feed.hasMore)void feed.loadMore();}}>{pl?"Pokaż więcej":"Show more"}</button>}
    {limit>4&&<button type="button" onClick={()=>setLimit(4)}>{pl?"Pokaż mniej":"Show less"}</button>}
    <MyScreenshotsLightbox collection={collection} entries={entries} openLocal={viewer.openLocal} describeLocal={local.describe} onOpenEntry={viewer.openEntry} onClose={viewer.close}/>
    {local.elements}
    {activeIndex>=0&&<GalleryLightbox visible items={achievementMedia} index={activeIndex} showFilmstrip={false} trapFocus onClose={()=>setSelected(null)} onNavigate={i=>setSelected(achievementMedia[i]?.id??null)}/>}
  </section>;
}
