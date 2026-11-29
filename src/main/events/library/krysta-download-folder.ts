import { shell } from "electron";
import fs from "node:fs/promises";
import path from "node:path";
import { downloadsSublevel, gamesSublevel, levelKeys } from "@main/level";
import { getDownloadsPath } from "../helpers/get-downloads-path";
import { registerEvent } from "../register-event";
import type { GameShop } from "@types";

type FolderInfo={path:string;kind:"game"|"download-root"|"default";available:boolean};
async function resolveDownloadFolder(shop:GameShop,objectId:string):Promise<FolderInfo|null>{
  if(typeof shop!=="string"||typeof objectId!=="string"||!objectId)return null;
  const key=levelKeys.game(shop,objectId);
  const game=await gamesSublevel.get(key);
  if(!game||game.isDeleted)return null;
  const download=await downloadsSublevel.get(key);
  const recorded=download?.downloadPath;
  const root=recorded||await getDownloadsPath();
  if(!root||!path.isAbsolute(root))return null;
  const isDirectory=async(file:string)=>(await fs.stat(file).catch(()=>null))?.isDirectory()===true;
  if(download?.folderName&&!path.isAbsolute(download.folderName)){
    const candidate=path.resolve(root,download.folderName);
    const relative=path.relative(root,candidate);
    if(relative&&relative!==".."&&!relative.startsWith(".."+path.sep)&&!path.isAbsolute(relative)&&await isDirectory(candidate))
      return {path:candidate,kind:"game",available:true};
  }
  return {path:root,kind:download?"download-root":"default",available:await isDirectory(root)};
}
registerEvent("krysta:get-download-folder",async(_event,shop:GameShop,id:string)=>resolveDownloadFolder(shop,id));
registerEvent("krysta:open-download-folder",async(_event,shop:GameShop,id:string)=>{
  const folder=await resolveDownloadFolder(shop,id);
  if(!folder?.available)throw Error("Download folder unavailable");
  // Never create a directory just by opening this shortcut.
  const result=await shell.openPath(folder.path);
  if(result)throw Error(result);
});
