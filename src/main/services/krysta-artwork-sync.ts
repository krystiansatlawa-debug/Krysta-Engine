import fs from "node:fs/promises";
import {createReadStream} from "node:fs";
import path from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {app} from "electron";
import {fileTypeFromFile} from "file-type";
import {ASSETS_PATH} from "@main/constants";
import {db,gamesSublevel,gamesArtworkSelectionSublevel,levelKeys} from "@main/level";
import {libraryWriteQueue} from "./library-sync/library-write-queue";
import {WindowManager} from "./window-manager";
import {hasTrackedGamesRunning} from "./game-running-state";
import {uploadGoogleMedia,latestGoogleArtworkManifest,downloadGoogleArtworkFile,directCloudIdentity,type ArtworkFolder} from "../events/krysta-cloud-accounts";
import type {Game,GameArtworkSelection,ArtworkAssetType} from "@types";
type FileRef={hash:string;ext:string};
type Slot={image?:FileRef;original?:FileRef;url?:string;artworkId?:number};
type Manifest={version:1;gameKey:string;slots:Partial<Record<ArtworkAssetType,Slot>>;revision:string};
export type ArtworkSyncResult="synced"|"restored"|"empty"|"conflict"|"error";
const baseline=db.sublevel<string,{local:string;remote:string}>("krysta-artwork-baseline-v1",{valueEncoding:"json"});
const fields=[
 ["grid","customCoverImageUrl","customOriginalCoverPath","customCoverImageUrl","Okładki"],
 ["hero","customHeroImageUrl","customOriginalHeroPath","libraryHeroImageUrl","Banery"],
 ["logo","customLogoImageUrl","customOriginalLogoPath","logoImageUrl","Logotypy"],
 ["icon","customIconUrl","customOriginalIconPath","iconUrl","Ikony"]
] as const;
const digest=(value:string)=>createHash("sha256").update(value).digest("hex");
const mimeExtensions:Record<string,string>={"image/png":"png","image/jpeg":"jpg","image/webp":"webp","image/gif":"gif"};
const hashFile=async(file:string,signal:AbortSignal)=>{const h=createHash("sha256");for await(const chunk of createReadStream(file,{signal})){signal.throwIfAborted();h.update(chunk);}return h.digest("hex");};
const trustedUrl=(value:unknown):value is string=>{
 if(typeof value!=="string")return false;
 try{const u=new URL(value);return u.protocol==="https:"&&!u.username&&!u.password&&(u.hostname==="steamgriddb.com"||u.hostname.endsWith(".steamgriddb.com"));}catch{return false;}
};
function validRef(v:unknown):v is FileRef{
 if(!v||typeof v!=="object")return false;const x=v as FileRef;
 return /^[a-f0-9]{64}$/.test(x.hash)&&["png","jpg","webp","gif"].includes(x.ext);
}
function parseManifest(value:unknown,key:string):Manifest{
 const m=value as Manifest;
 if(!m||m.version!==1||m.gameKey!==key||!m.slots||typeof m.slots!=="object"||typeof m.revision!=="string")throw Error("KRYSTA_INTEGRITY: Invalid artwork manifest");
 const slots:Manifest["slots"]={};
 for(const [kind] of fields){
  const x=m.slots[kind];if(!x)continue;
  if(typeof x!=="object"||(x.image!==undefined&&!validRef(x.image))||(x.original!==undefined&&!validRef(x.original))||(x.url!==undefined&&!trustedUrl(x.url))||(x.artworkId!==undefined&&(!Number.isSafeInteger(x.artworkId)||x.artworkId<0)))throw Error("KRYSTA_INTEGRITY: Invalid artwork slot");
  slots[kind]={...(x.image?{image:x.image}:{}),...(x.original?{original:x.original}:{}),...(x.url?{url:x.url}:{}),...(x.artworkId!==undefined?{artworkId:x.artworkId}:{})};
 }
 return {...m,slots};
}
async function localSnapshot(game:Game,signal:AbortSignal){
 const key=levelKeys.game(game.shop,game.objectId);
 const selection=await gamesArtworkSelectionSublevel.get(key);
 const slots:Manifest["slots"]={};
 const files:{ref:FileRef;file:string;folder:ArtworkFolder}[]=[];
 let missing=false;
 const add=async(file:string,folder:ArtworkFolder)=>{
  if(!path.isAbsolute(file))throw Error("Invalid local artwork path");
  const st=await fs.lstat(file).catch(()=>null);if(!st){missing=true;return undefined;}
  if(!st.isFile()||st.isSymbolicLink())throw Error("Invalid local artwork file");
  const type=await fileTypeFromFile(file);const ext=type&&mimeExtensions[type.mime];if(!ext)throw Error("Unsupported artwork image");
  const ref={hash:await hashFile(file,signal),ext};files.push({ref,file,folder});return ref;
 };
 for(const [kind,urlField,originalField,customField,folder] of fields){
  signal.throwIfAborted();
  const manual=game[urlField]??(game.shop==="custom"?game[customField]:undefined);
  const chosen=selection?.selected[kind];
  const slot:Slot={};
  const url=manual??chosen?.url;
  if(url?.startsWith("local:"))slot.image=await add(url.slice(6),folder);
  else if(trustedUrl(url))slot.url=url;
  const originalPath=game[originalField]??(game.shop==="custom"?(kind==="icon"?game.originalIconPath:kind==="logo"?game.originalLogoPath:kind==="hero"?game.originalHeroPath:undefined):undefined);
  if(originalPath)slot.original=await add(originalPath,folder);
  if(chosen&&Number.isSafeInteger(chosen.artworkId)&&(slot.image||slot.url))slot.artworkId=chosen.artworkId;
  if(slot.image||slot.original||slot.url)slots[kind]=slot;
 }
 return {slots,files,missing,hash:digest(JSON.stringify(slots))};
}
async function check(identity:string,signal:AbortSignal){
 signal.throwIfAborted();if(hasTrackedGamesRunning())throw Error("KRYSTA_CLOUD_PAUSED");
 if(await directCloudIdentity("google")!==identity)throw Error("Cloud account changed");
}
export async function syncGameArtwork(identity:string,game:Game,signal:AbortSignal):Promise<ArtworkSyncResult>{
 const key=levelKeys.game(game.shop,game.objectId),remoteGame={key:digest(game.shop+":"+game.objectId),title:game.title},stateKey=identity+":"+key;
 await check(identity,signal);
 const local=await localSnapshot(game,signal),prior=await baseline.get(stateKey);
 const remote=await latestGoogleArtworkManifest(identity,remoteGame,signal);
 const manifest=remote?parseManifest(remote.data,key):null;
 const remoteHash=manifest?digest(JSON.stringify(manifest.slots)):null;
 if(manifest&&local.hash===remoteHash&&!local.missing){
  await baseline.put(stateKey,{local:local.hash,remote:remote!.hash});return Object.keys(local.slots).length?"synced":"empty";
 }
 const hasLocal=Object.keys(local.slots).length>0;
 // Never automatically overwrite an existing customization or resurrect a reset
 // recorded on this device. Restore only a pristine or missing local artwork set.
 const canRestore=manifest&&(!hasLocal||local.missing)&&(!prior||prior.local===local.hash||local.missing);
 if(canRestore){
  if(hasLocal&&local.missing){for(const [kind,slot] of Object.entries(local.slots)){const other=manifest.slots[kind as ArtworkAssetType];if(!other||Object.entries(slot).some(([k,v])=>JSON.stringify(other[k as keyof Slot])!==JSON.stringify(v)))return "conflict";}}
  const directory=path.join(ASSETS_PATH,"custom-games");await fs.mkdir(directory,{recursive:true});
  const created:string[]=[];let committed=false;
  try{
   const patch:Partial<Game>={};const selection:GameArtworkSelection["selected"]={};
   const retrieve=async(ref:FileRef,folder:ArtworkFolder)=>{
    await check(identity,signal);
    const file=path.join(directory,"krysta-cloud-"+randomUUID()+"."+ref.ext);created.push(file);
    await downloadGoogleArtworkFile(identity,remoteGame,folder,ref.hash,file,signal);
    const type=await fileTypeFromFile(file);if(!type||mimeExtensions[type.mime]!==ref.ext)throw Error("KRYSTA_INTEGRITY: Invalid restored image");return file;
   };
   for(const [kind,urlField,originalField,customField,folder] of fields){
    const slot=manifest.slots[kind];if(!slot)continue;
    const image=slot.image?await retrieve(slot.image,folder):null;
    const original=slot.original?await retrieve(slot.original,folder):null;
    const url=image?"local:"+image:slot.url;
    if(url)patch[game.shop==="custom"?customField:urlField]=url;
    if(original){patch[originalField]=original;if(game.shop==="custom"){if(kind==="icon")patch.originalIconPath=original;else if(kind==="logo")patch.originalLogoPath=original;else if(kind==="hero")patch.originalHeroPath=original;}}
    if(url&&slot.artworkId!==undefined)selection[kind]={url,artworkId:slot.artworkId};
   }
   await check(identity,signal);
   await libraryWriteQueue.run(async()=>{
    const current=await gamesSublevel.get(key);
    if(!current||current.isDeleted||signal.aborted||hasTrackedGamesRunning())throw Error("Artwork context changed");
    const now=await localSnapshot(current,signal);if(now.hash!==local.hash||now.missing!==local.missing)throw Error("ARTWORK_CONFLICT");
    const batch=db.batch();batch.put(key,{...current,...patch},{sublevel:gamesSublevel});
    if(Object.keys(selection).length)batch.put(key,{shop:game.shop,objectId:game.objectId,selected:selection,updatedAt:Date.now()},{sublevel:gamesArtworkSelectionSublevel});
    await batch.write();committed=true;
   });
   const current=await gamesSublevel.get(key);if(current)await baseline.put(stateKey,{local:(await localSnapshot(current,signal)).hash,remote:remote!.hash});
   WindowManager.sendToAppWindows("on-library-batch-complete");return "restored";
  }finally{if(!committed)await Promise.all(created.map(file=>fs.rm(file,{force:true}).catch(()=>{})));}
 }
 if(local.missing)return "conflict";
 if(remote&&(!prior||prior.remote!==remote.hash))return "conflict";
 if(!remote&&!hasLocal)return "empty";
 // A matching remote manifest was checked above; never claim sync on a different manifest.
 for(const item of local.files){
  await check(identity,signal);await uploadGoogleMedia(identity,"Krysta-"+item.ref.hash+"."+item.ref.ext,item.file,item.ref.hash,signal,remoteGame,"Grafiki i miniatury",item.folder);
 }
 const current=await gamesSublevel.get(key);if(!current||current.isDeleted||(await localSnapshot(current,signal)).hash!==local.hash)throw Error("Artwork changed during backup");
 await check(identity,signal);
 const latest=await latestGoogleArtworkManifest(identity,remoteGame,signal);if(latest?.hash!==remote?.hash)return "conflict";
 const payload:Manifest={version:1,gameKey:key,slots:local.slots,revision:randomUUID()};
 const file=path.join(app.getPath("temp"),"krysta-artwork-"+payload.revision+".json");
 try{
  const body=JSON.stringify(payload);await fs.writeFile(file,body,{flag:"wx",mode:0o600});const hash=digest(body);
  await uploadGoogleMedia(identity,"Krysta-artwork-manifest-"+payload.revision+".json",file,hash,signal,remoteGame,"Grafiki i miniatury");
  await baseline.put(stateKey,{local:local.hash,remote:hash});return hasLocal?"synced":"empty";
 }finally{await fs.rm(file,{force:true}).catch(()=>{});}
}
