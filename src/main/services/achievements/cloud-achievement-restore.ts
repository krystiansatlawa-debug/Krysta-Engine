import { app } from "electron";
import { createHash } from "node:crypto";
import type { Game, UnlockedAchievement } from "@types";
import { db, gamesSublevel, levelKeys } from "@main/level";
import { HydraApi } from "../hydra-api";
import { readKrystaSettings } from "../krysta-settings-recovery";
import { hasTrackedGamesRunning } from "../game-running-state";
import { isGameBoostBackgroundSyncPaused } from "../game-boost-background-sync";
import { mergeRestoredUnlocks } from "./cloud-achievement-restore-data";

type RestoreRecord = {unlocked:UnlockedAchievement[]; checkedAt:number};
type CloudConfig = {provider?:string;autoBackup?:boolean;backupAchievements?:boolean};
const records = db.sublevel<string,RestoreRecord>("krysta-restored-achievements-v1",{valueEncoding:"json"});
const selections = db.sublevel<string,{backupAchievements?:boolean}>("krysta-google-game-sync-selection-v1",{valueEncoding:"json"});
const pending = new Map<string,Promise<UnlockedAchievement[]>>();
const nextAttempt = new Map<string,number>();
const localGame = (g:Game|undefined) => !!g && !g.isDeleted && g.shop==="steam" &&
  !g.hasActiveSteamImport && !g.hasActiveEpicImport && !g.epicInstallation &&
  !g.ubisoftAchievementObjectId && !g.rockstarAchievementTitle && g.source!=="steam" && g.source!=="epic";

// Restored private copies are presentation-only. Never pass them to platform
// synchronization, live achievement notifications or local emulator files.
export async function readRestoredAchievements(objectId:string, current:()=>boolean):Promise<UnlockedAchievement[]> {
  const key = levelKeys.game("steam",objectId);
  const auth = HydraApi.getAuthContext();
  const valid = () => current() && (auth ? HydraApi.isAuthContextCurrent(auth) : HydraApi.getAuthContext()===null);
  const allowed = async () => {
    const c = await readKrystaSettings<CloudConfig>(app.getPath("userData"),"cloud");
    const selection = await selections.get(key);
    return valid() && c.provider==="google" && c.autoBackup===true &&
      (selection?.backupAchievements ?? c.backupAchievements ?? true) &&
      localGame(await gamesSublevel.get(key));
  };
  if (!/^\d+$/.test(objectId) || !await allowed()) return [];
  const {directCloudIdentity,readGoogleAchievementBackups} = await import("@main/events/krysta-cloud-accounts");
  const identity = await directCloudIdentity("google").catch(()=>null);
  if (!identity || !valid()) return [];
  const scoped = createHash("sha256").update(JSON.stringify([identity,auth?.environment??null,auth?.userId??null,key])).digest("hex");
  const stillAllowed = async () => await allowed() && await directCloudIdentity("google").catch(()=>null)===identity;
  const previous = await records.get(scoped);
  if (!await stillAllowed()) return [];
  const cached = previous?.unlocked ?? [];
  if (hasTrackedGamesRunning() || isGameBoostBackgroundSyncPaused() ||
      (previous?.checkedAt ?? 0)+15*60_000>Date.now() || (nextAttempt.get(scoped)??0)>Date.now()) return cached;
  const existing = pending.get(scoped);
  if (existing) {
    const value = await existing;
    return await stillAllowed() ? value : [];
  }
  nextAttempt.set(scoped,Date.now()+60_000);
  if (nextAttempt.size>1000) nextAttempt.delete(nextAttempt.keys().next().value!);
  const task = (async()=>{
    try {
      const controller = new AbortController();
      const {onTrackedGamesRunningChange} = await import("../game-running-state");
      const stop = onTrackedGamesRunningChange(()=>{if(hasTrackedGamesRunning())controller.abort();});
      try {
        if (hasTrackedGamesRunning()) return cached;
        const remote = await readGoogleAchievementBackups(identity,key,AbortSignal.any([controller.signal,AbortSignal.timeout(15000)]));
        if (!await stillAllowed() || hasTrackedGamesRunning()) return [];
        const unlocked = mergeRestoredUnlocks(cached,remote);
        await records.put(scoped,{unlocked,checkedAt:Date.now()});
        return await stillAllowed()?unlocked:[];
      } finally { stop(); }
    } catch { return await stillAllowed()?cached:[]; }
  })();
  pending.set(scoped,task);
  try {return await task;} finally {if(pending.get(scoped)===task)pending.delete(scoped);}
}
