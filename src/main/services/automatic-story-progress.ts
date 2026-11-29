// Story progress is retired. Keep compatibility entry points for callers
// in older integrations, without save scanning, timers or network requests.
import type { Game, GameStoryProgressView } from "@types";
export function queueAutomaticStoryProgress(_game:Game,_saveObjectId?:string):void {}
export function refreshQueuedStoryProgress():void {}
export async function getAutomaticStoryProgress(_game:Game,_readSave:boolean):Promise<Omit<GameStoryProgressView,"manual">>{
  return {automatic:null,automaticStatus:"not-found",lastSaveAt:null,hasCustomSaveFolder:false,canSelectSaveFolder:false};
}
export async function setStorySaveFolder(game:Game,_folder:string|null){
  return getAutomaticStoryProgress(game,false);
}
