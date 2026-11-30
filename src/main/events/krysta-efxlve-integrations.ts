import { app, ipcMain } from "electron";
import { execFile } from "node:child_process";
import path from "node:path";
import fs from "node:fs/promises";
import { hasTrackedGamesRunning } from "@main/services/game-running-state";

type InstalledGame = {store:"ea"|"ubisoft"|"battlenet"; id:string; name:string; installPath:string};
let pending: Promise<InstalledGame[]> | undefined;

async function scan(): Promise<InstalledGame[]> {
  if (process.platform !== "win32") return [];
  if (hasTrackedGamesRunning()) throw Error("Close the game before scanning integrations");
  const helper=path.join(app.isPackaged?process.resourcesPath:app.getAppPath(),"efxlve-save-helper","efxlve-save-helper.exe");
  const stdout=await new Promise<string>((resolve,reject)=>{
    execFile(helper,["installed-games"],{windowsHide:true,timeout:15000,maxBuffer:2*1024*1024},(error,result)=>error?reject(error):resolve(result));
  });
  const result:unknown=JSON.parse(stdout);
  if (!Array.isArray(result)||result.length>5000) throw Error("Invalid integration scan result");
  const games:InstalledGame[]=[];
  const seen=new Set<string>();
  for (const row of result) {
    if (!row || !["ea","ubisoft","battlenet"].includes(row.store) || typeof row.id!=="string" || typeof row.name!=="string" || typeof row.install_path!=="string" || !path.isAbsolute(row.install_path) || !row.installed) continue;
    const directory=await fs.stat(row.install_path).catch(()=>null);
    if (!directory?.isDirectory()) continue;
    const key=row.store+":"+row.id+":"+row.install_path.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    games.push({store:row.store,id:row.id,name:row.name,installPath:row.install_path});
  }
  return games;
}
ipcMain.handle("krysta:efxlve-installed-games",()=>{
  pending??=scan().finally(()=>{pending=undefined;});
  return pending;
});
