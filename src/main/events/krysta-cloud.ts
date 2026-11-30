import { HydraApi } from "@main/services/hydra-api";
import {
  readKrystaSettings,
  writeKrystaSettings,
} from "@main/services/krysta-settings-recovery";
import { app, dialog, ipcMain, shell, net } from "electron";
import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import { execFile } from "node:child_process";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { db, gamesSublevel, levelKeys } from "@main/level";
import { publishKrystaNotification } from "@main/services/notifications/krysta-notifications";
import { Ludusavi } from "@main/services/ludusavi";
import { getCloudSavePathContext, getCloudSaveGameContext } from "@main/services/cloud-save/cloud-save-game-context";
import { discoverEmulatorSaveFiles } from "@main/services/cloud-save/emulator-save-provider";
import { isKrystaSaveCandidate, stripWindowsSavePathPrefix, selectLudusaviSaveFiles, profileGameFolderMatches, isProfileSaveDirectory, isProfileProgressFile, mapRelocatedSaveFiles, compareSaveFormats } from "@main/services/cloud-save/krysta-save-discovery";
import { scanSavesInUtilityProcess } from "@main/services/krysta-save-scan-process";
import { SystemPath } from "@main/services/system-path";
import { getRecompilationSaveRules } from "@main/services/cloud-save/recompilation-cloud-save";
import { waitForGameBoostBackgroundSync, isGameBoostBackgroundSyncPaused } from "@main/services/game-boost-background-sync";
import {
  gamesPlaytime,
  hasTrackedGamesRunning,
  onTrackedGamesRunningChange,
  isTrackedGameKeyRunning,
} from "@main/services/game-running-state";
import {
  directCloudIdentity,
  uploadAchievementBackup,
  uploadGoogleMedia,
  uploadCloudSnapshot,
  listRemoteCloudSnapshots,
  downloadCloudSnapshot,
} from "./krysta-cloud-accounts";
import { AchievementMemoryStore } from "@main/services/achievements/achievement-memory-store";
import { LocalSouvenirAssetStore, PendingGroupedSouvenirStore, PrivateAchievementCaptureStore } from "@main/services/achievements/grouped-souvenir-store";
import type { GameShop, CloudSaveOverview, CloudSaveV2FileDetails, CloudSaveV2LocalFile, CloudSaveV2RemoteFile, CloudSaveV2FileComparison, CloudSaveState } from "@types";

import { getLocalScreenshots } from "@main/services/screenshots";
import { recordingState, recordingFilePath } from "@main/services/krysta-recordings";

type Provider = "google" | "synology" | "local" | "hydra";
type Config = {
  provider: Provider;
  folder?: string;
  autoBackup?: boolean;
  syncBeforeLaunch?: boolean;
  backupScreenshots?: boolean;
  backupRecordings?: boolean;
  backupSaves?: boolean;
  backupAchievements?: boolean;
  backupSouvenirs?: boolean;
  backupArtwork?: boolean;
};
type Entry = { id: string; createdAt: string; files: number; kind?: string; deviceId?: string; location?: "local" | "cloud" | "both" };
function historyMetadata(m: {kind?: unknown; deviceId?: unknown}) {
  return {
    kind: typeof m.kind === "string" && ["manual","automatic","pre-update","before-restore"].includes(m.kind) ? m.kind : undefined,
    deviceId: typeof m.deviceId === "string" && /^[a-f0-9-]{36}$/.test(m.deviceId) ? m.deviceId : undefined,
  };
}
async function config(): Promise<Config> {
  return readKrystaSettings<Config>(app.getPath("userData"), "cloud");
}
async function save(c: Config) {
  return writeKrystaSettings(app.getPath("userData"), "cloud", c);
}
const syncKinds = ["backupSaves","backupAchievements","backupScreenshots","backupRecordings","backupSouvenirs","backupArtwork"] as const;
type SyncKind = typeof syncKinds[number];
type SyncSelection = Record<SyncKind,boolean>;
type SyncOverrides = Partial<SyncSelection>;
const gameSyncOverrides = db.sublevel<string,SyncOverrides>("krysta-google-game-sync-selection-v1",{valueEncoding:"json"});
function globalSelection(c:Config):SyncSelection {
  return {backupSaves:c.backupSaves!==false,backupAchievements:c.backupAchievements!==false,backupScreenshots:c.backupScreenshots===true,backupRecordings:c.backupRecordings===true,backupSouvenirs:c.backupSouvenirs!==false,backupArtwork:false};
}
async function effectiveSelection(c:Config,key?:string):Promise<SyncSelection> {
  const global=globalSelection(c);
  return c.provider==="google" && key ? {...global,...(await gameSyncOverrides.get(key) ?? {}),backupArtwork:false} : global;
}
async function selected(c:Config,kind:SyncKind,key?:string) {
  return c.provider!=="google" || (await effectiveSelection(c,key))[kind];
}
function syncSelectionChanged() {
  backgroundController?.abort();
  metadataDue=0;
  scheduleBackgroundSync(1000);
}
ipcMain.handle("krysta:cloud-selection",async(_e,shop?:GameShop,id?:string)=>{
  const c=await config();
  const key=shop && id ? levelKeys.game(shop,id):undefined;
  if(key && !(await gamesSublevel.get(key))) throw Error("Game not in library");
  const overrides=key ? await gameSyncOverrides.get(key) ?? {} : {};
  return {global:globalSelection(c),overrides,effective:await effectiveSelection(c,key)};
});
ipcMain.handle("krysta:cloud-game-selection",async(_e,shop:GameShop,id:string,kind:unknown,value:unknown)=>{
  if(!syncKinds.includes(kind as SyncKind) || (value!==null && typeof value!=="boolean")) throw Error("Invalid sync selection");
  const c=await config();
  if(c.provider!=="google") throw Error("Select Google Drive");
  const key=levelKeys.game(shop,id);
  if(!(await gamesSublevel.get(key))) throw Error("Game not in library");
  const overrides={...(await gameSyncOverrides.get(key) ?? {})};
  if(value===null) delete overrides[kind as SyncKind]; else overrides[kind as SyncKind]=value as boolean;
  await gameSyncOverrides.put(key,overrides);
  if(kind==="backupSaves") confirmedSaveSync.delete(key);
  syncSelectionChanged();
  return {global:globalSelection(c),overrides,effective:await effectiveSelection(c,key)};
});
let deviceIdPromise: Promise<string> | undefined;
function cloudDeviceId(): Promise<string> {
  deviceIdPromise ??= (async () => {
    const file = path.join(app.getPath("userData"), "krysta-cloud-device-id");
    const id = randomUUID();
    await fs.writeFile(file, id, {flag:"wx", mode:0o600}).catch((e: NodeJS.ErrnoException) => { if (e.code !== "EEXIST") throw e; });
    const value = (await fs.readFile(file, "utf8")).trim();
    if (!/^[a-f0-9-]{36}$/.test(value)) throw Error("Invalid cloud device identity");
    return value;
  })().catch(e => { deviceIdPromise = undefined; throw e; });
  return deviceIdPromise;
}
function digest(s: string) {
  return createHash("sha256").update(s).digest("hex");
}
function within(root: string, p: string) {
  const rel = path.relative(root, p);
  return (
    rel === "" ||
    (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel))
  );
}
async function gameContext(shop: GameShop, id: string, preUpdateLocal = false, legacy = false) {
  if (
    typeof shop !== "string" ||
    typeof id !== "string" ||
    !id ||
    id.length > 200
  )
    throw Error("Invalid game");
  const key = levelKeys.game(shop, id);
  const game = await gamesSublevel.get(key);
  if (!game || game.isDeleted) throw Error("Game not in library");
  if (preUpdateLocal) {
    const folder = path.join(
      app.getPath("userData"),
      "krysta-pre-update-backups"
    );
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    const info = await fs.lstat(folder);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw Error("Unsafe local backup folder");
    const root = await fs.realpath(folder),
      remoteKey = digest(shop + ":" + id);
    return {
      key,
      game,
      root,
      base: path.join(root, "Krysta Cloud", remoteKey),
      provider: null,
      identity: null,
      remoteKey,
    };
  }
  const c = await config();
  if (c.provider === "hydra")
    throw Error("Select a private cloud provider in settings");
  const provider =
    c.provider === "google" || c.provider === "synology" ? c.provider : null;
  const identity = provider ? await directCloudIdentity(provider) : null;
  if (!provider && !c.folder)
    throw Error("Select a local backup folder in settings");
  const cache = provider
    ? path.join(
        app.getPath("userData"),
        "krysta-direct-cache",
        provider,
        identity!
      )
    : null;
  if (cache) await fs.mkdir(cache, { recursive: true });
  const root = await fs.realpath(cache ?? c.folder!);
  const title = sharedSaveTitle(game.title);
  const remoteKey = !legacy && title && shop !== "launchbox"
    ? digest("krysta-save-title-v1:" + title)
    : digest(shop + ":" + id);
  const base = path.join(root, "Krysta Cloud", remoteKey);
  return { key, game, base, root, provider, identity, remoteKey };
}
// Expose existing histories without moving, deleting or overwriting snapshots.
// Exact normalized titles only: remasters, sequels and editions remain distinct.
const sharedSaveTitle = (title: string) => title.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
async function relatedSaveContexts(shop: GameShop, id: string, preUpdateLocal = false) {
  const primary = await gameContext(shop, id, preUpdateLocal);
  const contexts = [primary];
  const title = sharedSaveTitle(primary.game.title);
  if (!title || shop === "launchbox") return contexts;
  if (!preUpdateLocal) {
    const legacy = await gameContext(shop, id, false, true);
    if (legacy.remoteKey !== primary.remoteKey) contexts.push(legacy);
  }
  for await (const game of gamesSublevel.values()) {
    if (game.isDeleted || game.shop === "launchbox" || sharedSaveTitle(game.title) !== title) continue;
    if (game.shop === shop && game.objectId === id) continue;
    if (contexts.length >= 16) break;
    const related = await gameContext(game.shop, game.objectId, preUpdateLocal, true);
    if (!contexts.some(ctx => ctx.remoteKey === related.remoteKey)) contexts.push(related);
  }
  return contexts;
}
async function safeDirectory(root: string, dir: string) {
  await fs.mkdir(dir, { recursive: true });
  const actual = await fs.realpath(dir);
  if (
    !within(root, actual) ||
    path.relative(root, actual) !== path.relative(root, dir)
  )
    throw Error("Unsafe cloud directory");
  return actual;
}
const customSaveFolders = db.sublevel<string,string>("krysta-custom-save-folders-v1",{valueEncoding:"json"});
async function validateCustomSaveFolder(folder:string) {
  if (!path.isAbsolute(folder)) throw Error("KRYSTA_UNSAFE_SAVE_FOLDER");
  const actual=await fs.realpath(folder);
  const info=await fs.lstat(actual);
  if(!info.isDirectory() || comparablePath(actual)!==comparablePath(folder)) throw Error("KRYSTA_UNSAFE_SAVE_FOLDER");
  const protectedRoots=[path.parse(actual).root,app.getPath("home"),app.getPath("documents"),app.getPath("appData"),app.getPath("userData"),app.getPath("desktop"),app.getPath("downloads"),process.env.SystemRoot,process.env.ProgramFiles,process.env["ProgramFiles(x86)"],process.env.LOCALAPPDATA,process.env.ProgramData].filter((p):p is string=>!!p);
  for(const root of protectedRoots) {
    const resolved=await fs.realpath(root).catch(()=>path.resolve(root));
    // Never allow whole user profiles, drives, app-data folders, or Krysta's own data.
    if(within(resolved,actual)&&comparablePath(actual)===comparablePath(resolved) || within(actual,resolved)) throw Error("KRYSTA_UNSAFE_SAVE_FOLDER");
  }
  if(within(await fs.realpath(app.getPath("userData")).catch(()=>app.getPath("userData")),actual)) throw Error("KRYSTA_UNSAFE_SAVE_FOLDER");
  if(process.env.SystemRoot && within(process.env.SystemRoot,actual)) throw Error("KRYSTA_UNSAFE_SAVE_FOLDER");
  return actual;
}
async function scanCustomSaveFolder(folder:string,signal?:AbortSignal) {
  const root=await validateCustomSaveFolder(folder);
  const files:string[]=[];
  let visited=0;
  const walk=async(dir:string,depth:number):Promise<void>=>{
    signal?.throwIfAborted();
    if(depth>12)throw Error("KRYSTA_SAVE_FOLDER_TOO_BROAD");
    if(comparablePath(await fs.realpath(dir))!==comparablePath(dir))return;
    for(const entry of await fs.readdir(dir,{withFileTypes:true})){
      signal?.throwIfAborted();
      if(++visited>10000)throw Error("KRYSTA_SAVE_FOLDER_TOO_BROAD");
      if(entry.isSymbolicLink())continue;
      const file=path.join(dir,entry.name);
      if(entry.isDirectory()) {
        if(!isKrystaSaveCandidate(path.join(file,"slot.sav"),true))continue;
        await walk(file,depth+1);
      } else if(entry.isFile()&&isKrystaSaveCandidate(file,true)) {
        if(comparablePath(await fs.realpath(file))!==comparablePath(file))continue;
        files.push(file);
        if(files.length>5000)throw Error("KRYSTA_SAVE_FOLDER_TOO_BROAD");
      }
    }
  };
  await walk(root,0);
  return files.sort();
}
// Discover nested save folders only under a verified game directory.
async function discoverProfileSaveFolders(title: string, signal?: AbortSignal): Promise<string[]> {
  if (process.platform !== "win32") return [];
  const home = app.getPath("home");
  const roots = [...new Set([process.env.LOCALAPPDATA, app.getPath("appData"), path.join(home, "AppData", "LocalLow"), app.getPath("documents"), path.join(home, "Saved Games"), process.env.PUBLIC ? path.join(process.env.PUBLIC, "Documents") : undefined].filter((v): v is string => !!v))];
  const found = new Map<string, string[]>();
  const scannedGameDirs = new Set<string>();
  const safeDir = async (dir: string) => comparablePath(await fs.realpath(dir).catch(() => "")) === comparablePath(dir);
  const read = async (dir: string) => fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const scanGame = async (gameDir: string) => {
    const gameKey=comparablePath(gameDir);
    if(scannedGameDirs.has(gameKey))return;
    scannedGameDirs.add(gameKey);
    const gameFiles=new Set<string>();
    const queue = [{ dir: gameDir, depth: 0, profile: false }];
    const deadline = Date.now() + 10000;
    for (let i = 0; i < queue.length; i++) {
      if(i>=2500||Date.now()>deadline)throw Error("KRYSTA_SAVE_PROFILE_TIMEOUT");
      signal?.throwIfAborted();
      const { dir, depth, profile } = queue[i];
      if (!await safeDir(dir)) continue;
      if (isProfileSaveDirectory(path.basename(dir))) {
        const files = await scanCustomSaveFolder(dir, signal).catch(error => {
          signal?.throwIfAborted();
          if(String(error).includes("KRYSTA_SAVE_FOLDER_TOO_BROAD"))throw error;
          console.warn("[Krysta Cloud] Save folder scan failed", dir, error);
          return [];
        });
        for(const file of files)gameFiles.add(file);
        if(gameFiles.size>5000)throw Error("KRYSTA_SAVE_FOLDER_TOO_BROAD");
        continue;
      }
      const inProfile = profile || /^(?:profiles?|players)$/i.test(path.basename(dir));
      const progress: string[] = [];
      for (const entry of await read(dir)) {
        signal?.throwIfAborted();
        if (entry.isSymbolicLink()) continue;
        const child = path.join(dir, entry.name);
        if (entry.isDirectory() && depth < 8 && queue.length < 2500 && isKrystaSaveCandidate(path.join(child, "slot.sav"), true)) {
          queue.push({ dir: child, depth: depth + 1, profile: inProfile });
        } else if (entry.isFile() && (inProfile || depth===0) && isProfileProgressFile(title, child)) {
          progress.push(child);
        }
      }
      for(const file of progress)gameFiles.add(file);
      if(gameFiles.size>5000)throw Error("KRYSTA_SAVE_FOLDER_TOO_BROAD");
    }
    if(gameFiles.size)found.set(gameKey,[...gameFiles]);
  };
  // Breadth-first across all profile roots, so Documents and Saved Games
  // are not starved by large AppData trees. Stop at the first successful
  // depth, but check every candidate at that depth for ambiguity.
  const profileDeadline=Date.now()+15000;
  let queue=roots.map(dir=>({dir,depth:0}));
  let visited=0;
  const seenDirs=new Set<string>();
  for(let depth=0;depth<=3&&queue.length;depth++){
    const next:{dir:string;depth:number}[]=[];
    for(const {dir} of queue){
      signal?.throwIfAborted();
      if(Date.now()>profileDeadline||++visited>8000)throw Error("KRYSTA_SAVE_PROFILE_TIMEOUT");
      const key=comparablePath(dir);
      if(seenDirs.has(key)||!await safeDir(dir))continue;
      seenDirs.add(key);
      for(const entry of await read(dir)){
        signal?.throwIfAborted();
        if(Date.now()>profileDeadline)throw Error("KRYSTA_SAVE_PROFILE_TIMEOUT");
        if(!entry.isDirectory()||entry.isSymbolicLink())continue;
        const child=path.join(dir,entry.name);
        if(profileGameFolderMatches(title,entry.name))await scanGame(child);
        else if(depth<3&&isKrystaSaveCandidate(path.join(child,"slot.sav"),true)){
          if(next.length>=8000)throw Error("KRYSTA_SAVE_PROFILE_TIMEOUT");
          next.push({dir:child,depth:depth+1});
        }
      }
    }
    if(found.size)break;
    queue=next;
  }
  if (found.size !== 1) {
    console.warn("[Krysta Cloud] Profile save folders", title, found.size);
    return [];
  }
  return [...found.values()][0];
}
const savePreviews = new Map<string,{count:number;files:string[];at:number}>();
let savePreviewController:AbortController|undefined;
async function discover(shop: GameShop, id: string, signal?: AbortSignal) {
  const files = await discoverLocalFiles(shop,id,signal);
  signal?.throwIfAborted();
  const key = levelKeys.game(shop,id);
  if (savePreviews.size >= 1000 && !savePreviews.has(key)) {
    const oldest = savePreviews.keys().next().value;
    if (oldest !== undefined) savePreviews.delete(oldest);
  }
  savePreviews.set(key,{count:files.length,files:files.slice(0,100),at:Date.now()});
  return files;
}
// Efxlve's original resolver runs out of process. Its result is a candidate,
// never an authorization to upload the entire directory it names.
async function discoverEfxlveSaveFiles(shop: GameShop, id: string, title: string, executablePath?: string, signal?: AbortSignal): Promise<string[]> {
  if (process.platform !== "win32") return [];
  const helper = path.join(app.isPackaged ? process.resourcesPath : app.getAppPath(), "efxlve-save-helper", "efxlve-save-helper.exe");
  const install = executablePath ? path.dirname(executablePath) : "";
  const result = await new Promise<string>((resolve, reject) => {
    execFile(helper, [shop + "::" + id, title, install], {windowsHide:true, timeout:10000, maxBuffer:65536, signal}, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
  signal?.throwIfAborted();
  const candidate: unknown = JSON.parse(result);
  if (typeof candidate !== "string" || !path.isAbsolute(candidate)) return [];
  const folder = await validateCustomSaveFolder(candidate);
  const roots = [app.getPath("documents"),app.getPath("appData"),process.env.LOCALAPPDATA,path.join(app.getPath("home"),"Saved Games"),path.join(app.getPath("home"),"AppData","LocalLow")].filter((v):v is string=>!!v);
  // Upstream may return the parent of a single save file or shorten a title.
  // For automatic backup, accept only an independently game-specific profile path.
  const gameSpecific = roots.some(root => {
    const relative = path.relative(root,folder);
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative) &&
      relative.split(path.sep).some(part => profileGameFolderMatches(title,part));
  });
  // A concrete manifest folder inside the installed game is also eligible,
  // provided it is an actual save subfolder, never the entire installation.
  const installRelative=install?path.relative(install,folder):"";
  const installSaveFolder=!!install&&installRelative!==""&&!installRelative.startsWith("..")&&
    !path.isAbsolute(installRelative)&&installRelative.split(path.sep).some(isProfileSaveDirectory);
  if(!gameSpecific&&!installSaveFolder)return [];
  if(install&&within(folder,install))return [];
  const files = await scanCustomSaveFolder(folder,signal);
  return files.filter(file=>isProfileProgressFile(title,file));
}
// Only inspect explicit save directories below the selected executable.
// A game may use a portable installation that no manifest knows about.
async function discoverInstallLocalSaveFiles(executablePath:string|undefined,signal?:AbortSignal):Promise<string[]> {
  if(!executablePath||!path.isAbsolute(executablePath))return [];
  const executable=await fs.lstat(executablePath).catch(()=>null);
  if(!executable?.isFile()||executable.isSymbolicLink())return [];
  let root=path.dirname(executablePath);
  // Typical UE and Unity binary layouts; do not ascend arbitrary directories.
  for(let i=0;i<3&&/^(?:win64|win32|binaries|bin|bin64|x64|x86)$/i.test(path.basename(root));i++)root=path.dirname(root);
  if(comparablePath(root)===comparablePath(path.parse(root).root))return [];
  await validateCustomSaveFolder(root);
  const folders:string[]=[];
  const files=new Set<string>();
  const queue=[{dir:root,depth:0}];
  let visited=0;
  for(let i=0;i<queue.length;i++){
    signal?.throwIfAborted();
    const {dir,depth}=queue[i];
    if(comparablePath(await fs.realpath(dir).catch(()=> ""))!==comparablePath(dir))continue;
    const entries=await fs.opendir(dir).catch(()=>null);
    if(!entries)continue;
    for await(const entry of entries){
      signal?.throwIfAborted();
      if(++visited>6000)throw Error("KRYSTA_SAVE_FOLDER_TOO_BROAD");
      if(entry.isSymbolicLink())continue;
      const child=path.join(dir,entry.name);
      if(entry.isDirectory()){
        if(isProfileSaveDirectory(entry.name))folders.push(child);
        else if(depth<2&&/^(?:saved|data|userdata|user data|profiles?|players|game|storage)$/i.test(entry.name))queue.push({dir:child,depth:depth+1});
      }else if(entry.isFile()&&depth===0&&isProfileProgressFile("",child))files.add(child);
    }
  }
  for(const folder of folders){
    for(const file of await scanCustomSaveFolder(folder,signal)){
      if(isProfileProgressFile("",file))files.add(file);
      if(files.size>5000)throw Error("KRYSTA_SAVE_FOLDER_TOO_BROAD");
    }
  }
  return [...files];
}
async function discoverLocalFiles(shop: GameShop, id: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const context = await getCloudSavePathContext(id, shop);
  const game = context.game;
  if (!game || game.isDeleted) return [];
  const custom=await customSaveFolders.get(levelKeys.game(shop,id));
  // An explicit location is authoritative; never silently fall back to another folder.
  if(custom)return scanCustomSaveFolder(custom,signal);
  const verify = async (paths: string[], precise: boolean) => {
    if (paths.length > 5000) throw Error("Too many detected save files");
    const files = new Map<string,string>();
    const candidates=[...new Set(paths)];
    for(let offset=0;offset<candidates.length;offset+=8)await Promise.all(candidates.slice(offset,offset+8).map(async raw=>{
      const p=process.platform==="win32"?path.normalize(stripWindowsSavePathPrefix(raw)):raw;
      signal?.throwIfAborted();
      if (!path.isAbsolute(p) || !isKrystaSaveCandidate(p, precise)) return;
      const info = await fs.lstat(p).catch(() => null);
      if (!info?.isFile() || info.isSymbolicLink()) return;
      const actual = await fs.realpath(p).catch(() => null);
      if (!actual) return;
      if (comparablePath(actual) !== comparablePath(p)) return;
      files.set(comparablePath(actual), actual);
    }));
    return [...files.values()].sort();
  };
  if (context.emulatorProvider) {
    const environment = await getCloudSaveGameContext(id,shop);
    const { discovery } = await discoverEmulatorSaveFiles(game,environment.environmentId);
    return verify(discovery.files.filter(file=>file.confidence==="exact").map(file=>file.absolutePath),true);
  }
  const helperId=game.catalogueGame?.shop==="steam"?game.catalogueGame.objectId:id;
  const helperShop=game.catalogueGame?.shop==="steam"?"steam":shop;
  const scanContext=helperShop==="steam"&&/^\d+$/.test(helperId)
    ? {...context.pathContext,shop:helperShop,objectId:helperId}
    : context.pathContext;
  const native = await scanSavesInUtilityProcess({
    input: {
      shop, objectId: id, title: game.title, remoteId: helperId!==id?helperId:game.remoteId ?? undefined,
      userDataPath: SystemPath.getPath("userData"),
      recompilationRules: getRecompilationSaveRules(context.pathContext, game.executablePath)
    },
    context: scanContext
  },signal).catch(error=>{
    signal?.throwIfAborted();
    if(/cloud_save_scan_limit_exceeded|KRYSTA_SAVE_WORKER_(?:ABORTED|SHUTDOWN|BUSY)/.test(String(error)))throw error;
    console.warn("[Krysta Cloud] Save rule scan unavailable",error);
    return [];
  });
  const preciseFiles = await verify(native,true);
  if (preciseFiles.length) return preciseFiles;
  // Only fall back to a manifest result matching the actual game ID or exact
  // title. Never assume that an unrelated single returned entry belongs to it.
  // Hydra's CDN manifest and the official Ludusavi manifest are distinct
  // sources. Use a separate disk cache to avoid invalidating Hydra's index.
  if(!getRecompilationSaveRules(context.pathContext,game.executablePath)){
    const official=await scanSavesInUtilityProcess({
      input:{
        shop,objectId:id,title:game.title,remoteId:helperShop==="steam"&&/^\d+$/.test(helperId)?"steam:"+helperId:game.remoteId??undefined,
        sourceUrl:"https://raw.githubusercontent.com/mtkennerly/ludusavi-manifest/refs/heads/data/data/manifest.yaml",
        userDataPath:path.join(SystemPath.getPath("userData"),"krysta-official-save-manifest-v2")
      },
      context:scanContext
    },signal).catch(error=>{
      signal?.throwIfAborted();
      if(/cloud_save_scan_limit_exceeded|KRYSTA_SAVE_WORKER_(?:ABORTED|SHUTDOWN|BUSY)/.test(String(error)))throw error;
      console.warn("[Krysta Cloud] Official manifest scan unavailable",error);
      return [];
    });
    const officialFiles=await verify(official,true);
    if(officialFiles.length)return officialFiles;
  }
  // Steam userdata belongs to a verified app ID and the selected local account.
  // Never search other users' userdata or infer an ID from a custom title.
  if(shop==="steam"&&/^\d+$/.test(id)&&context.pathContext.steamPath){
    const users=context.pathContext.storeUserContext;
    const account=users.active??(users.known.length===1?users.known[0]:undefined);
    if(account?.accountId32&&/^\d{1,10}$/.test(account.accountId32)){
      const remote=path.join(context.pathContext.steamPath,"userdata",account.accountId32,id,"remote");
      const steamFiles=await scanCustomSaveFolder(remote,signal).catch(error=>{
        signal?.throwIfAborted();
        if(String(error).includes("KRYSTA_SAVE_FOLDER_TOO_BROAD"))throw error;
        return [];
      });
      const verified=await verify(steamFiles.filter(file=>!/(?:^|[\\/])(?:achievements|stats|user_stats|steam_settings)(?:\.|[\\/]|$)/i.test(file)),true);
      if(verified.length)return verified;
    }
  }
  const resolvedTitle = await Ludusavi.findTitle(helperShop, game.title, helperId, signal).catch(error => {
    signal?.throwIfAborted();
    console.warn("[Krysta Cloud] Title resolution failed", error);
    return null;
  });
  for (const identity of new Set([resolvedTitle, game.title, helperId, id].filter((v): v is string => !!v))) {
    signal?.throwIfAborted();
    const data = await Ludusavi.getBackupPreview(shop,identity,context.pathContext.winePrefixPath,signal)
      .catch(error=>{signal?.throwIfAborted();console.warn("[Krysta Cloud] Ludusavi preview failed", identity, error);return null;});
    const files = await verify(selectLudusaviSaveFiles(data,[identity]),true);
    if (files.length) return files;
  }
  const efxlve = await discoverEfxlveSaveFiles(helperShop,helperId,game.title,context.pathContext.executablePath,signal).catch(error=>{
    signal?.throwIfAborted();
    console.warn("[Krysta Cloud] Efxlve helper unavailable",error);
    return [];
  });
  const efxlveFiles = await verify(efxlve,false);
  if(efxlveFiles.length)return efxlveFiles;
  const installFiles=await discoverInstallLocalSaveFiles(context.pathContext.executablePath,signal).catch(error=>{
    signal?.throwIfAborted();
    if(String(error).includes("KRYSTA_SAVE_FOLDER_TOO_BROAD"))throw error;
    console.warn("[Krysta Cloud] Install-local save discovery unavailable",error);
    return [];
  });
  const verifiedInstallFiles=await verify(installFiles,false);
  if(verifiedInstallFiles.length)return verifiedInstallFiles;
  // A bounded profile search is the final fallback, not the first expensive step.
  const profileFiles=await discoverProfileSaveFolders(game.title,signal).catch(error=>{
    signal?.throwIfAborted();
    if(/KRYSTA_SAVE_FOLDER_TOO_BROAD|KRYSTA_SAVE_PROFILE_TIMEOUT/.test(String(error)))throw error;
    console.warn("[Krysta Cloud] Profile scan failed",error);
    return [];
  });
  return verify(profileFiles,true);
}
// A green status means a confirmed save backup/comparison in this session,
 // not merely a connected account or an offline local snapshot.
const confirmedSaveSync = new Map<string,{identity:string;version:string;at:string}>();
function confirmSaveSync(key:string,identity:string,version:string) {
  confirmedSaveSync.set(key,{identity,version,at:new Date().toISOString()});
}
const locks = new Set<string>();
async function saveFolderGameKey(shop:GameShop,id:string) {
  if(typeof shop!=="string"||typeof id!=="string"||!id||id.length>200)throw Error("Invalid game");
  const key=levelKeys.game(shop,id);
  const game=await gamesSublevel.get(key);
  if(!game||game.isDeleted)throw Error("Game not in library");
  return key;
}
ipcMain.handle("krysta:save-folder-status",async(_e,shop:GameShop,id:string)=>{
  const key=await saveFolderGameKey(shop,id);
  return {folder:await customSaveFolders.get(key)??null,preview:savePreviews.get(key)??null};
});
ipcMain.handle("krysta:save-folder-scan",async(_e,shop:GameShop,id:string)=>{
  const key=await saveFolderGameKey(shop,id);
  if(hasTrackedGamesRunning())throw Error("Close the game before scanning saves");
  if(backgroundBusy || savePreviewController || isGameBoostBackgroundSyncPaused())throw Error("KRYSTA_CLOUD_BUSY");
  const controller=new AbortController();
  savePreviewController=controller;
  try {
    return await locked(key,async()=>{
      const folder=await customSaveFolders.get(key)??null;
      const files=await discover(shop,id,controller.signal);
      return {folder,count:files.length,files:files.slice(0,100)};
    });
  } finally { if(savePreviewController===controller)savePreviewController=undefined; }
});
ipcMain.handle("krysta:save-folder-change",async(_e,shop:GameShop,id:string,action:unknown)=>{
  if(action!=="choose"&&action!=="reset")throw Error("Invalid save folder action");
  const key=await saveFolderGameKey(shop,id);
  if(hasTrackedGamesRunning())throw Error("Close the game before changing save folder");
  return locked(key,async()=>{
    const previous=await customSaveFolders.get(key)??null;
    if(action==="choose"){
      const choice=await dialog.showOpenDialog({title:"Wybierz folder zapisów tej gry / Select this game's save folder",properties:["openDirectory"],...(previous?{defaultPath:previous}:{})});
      if(choice.canceled||!choice.filePaths[0])return {folder:previous};
      const folder=await validateCustomSaveFolder(choice.filePaths[0]);
      const files=await scanCustomSaveFolder(folder);
      const answer=await dialog.showMessageBox({type:"question",buttons:["Anuluj / Cancel","Użyj folderu / Use folder"],defaultId:0,cancelId:0,message:"Ustawić lokalizację zapisów tej gry?",detail:folder+"\n\nWykryte pliki / Detected files: "+files.length+"\n"+files.slice(0,8).map(f=>path.relative(folder,f)).join("\n")+"\n\nWybierz wyłącznie folder zapisów gry. Pliki mogą być kopiowane do wybranej chmury."});
      if(answer.response!==1)return {folder:previous};
      if(hasTrackedGamesRunning())throw Error("Close the game before changing save folder");
      await customSaveFolders.put(key,folder);
    } else {
      await customSaveFolders.del(key);
    }
    confirmedSaveSync.delete(key);
    savePreviews.delete(key);
      syncSelectionChanged();
    return {folder:await customSaveFolders.get(key)??null};
  });
});
async function locked<T>(key: string, fn: () => Promise<T>) {
  if (locks.has(key)) throw Error("Backup operation already running");
  locks.add(key);
  try {
    return await fn();
  } finally {
    locks.delete(key);
  }
}
async function copyVerified(src: string, dst: string) {
  const st = await fs.lstat(src);
  if (!st.isFile() || st.isSymbolicLink()) throw Error("Invalid save file");
  await fs.copyFile(src, dst, 1);
  const after = await fs.stat(src);
  if (st.size !== after.size || st.mtimeMs !== after.mtimeMs)
    throw Error("Save changed during backup");
}
ipcMain.handle("krysta:cloud-config", config);
ipcMain.handle("krysta:cloud-provider", async (_e, p: unknown) => {
  if (p !== "google" && p !== "synology" && p !== "local" && p !== "hydra")
    throw Error("Invalid provider");
  const current = await config();
  if (current.provider === p) return current;
  backgroundController?.abort();
  confirmedSaveSync.clear();
  metadataDue = 0;
  const next=await save({...current,provider:p,folder:undefined,autoBackup:current.autoBackup??false});
  if(next.autoBackup)scheduleBackgroundSync(1000);
  return next;
});
ipcMain.handle("krysta:cloud-folder", async () => {
  const c = await config();
  if (c.provider !== "local") return c;
  const result = await dialog.showOpenDialog({
    properties: ["openDirectory", "createDirectory"],
  });
  if (result.canceled || !result.filePaths[0]) return c;
  return save({ ...c, folder: await fs.realpath(result.filePaths[0]) });
});
async function localEntries(base: string, root: string): Promise<Entry[]> {
  await safeDirectory(root, base);
  const list: Entry[] = [];
  for (const name of await fs.readdir(base)) {
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(name)) continue;
    try {
      const dir = await fs.realpath(path.join(base, name));
      if (dir !== path.join(base, name)) continue;
      const mp = path.join(dir, "manifest.json"),
        st = await fs.lstat(mp);
      if (!st.isFile() || st.isSymbolicLink() || st.size > 8 * 1024 ** 2)
        continue;
      const m = JSON.parse(await fs.readFile(mp, "utf8"));
      if (
        m.id === name &&
        Array.isArray(m.files) &&
        typeof m.createdAt === "string" && Number.isFinite(Date.parse(m.createdAt))
      )
        list.push({ id: name, createdAt: m.createdAt, files: m.files.length, ...historyMetadata(m), location:"local" });
    } catch {
      continue;
    }
  }
  return list;
}
ipcMain.handle("krysta:cloud-list", async (_e, shop: GameShop, id: string) => {
  const list: Entry[] = [];
  const merge = (e: Entry) => {
    const existing = list.find(item => item.id === e.id);
    if (!existing) list.push(e);
    else if (existing.location !== e.location) existing.location = "both";
  };
  for (const local of await relatedSaveContexts(shop, id, true))
    for (const e of await localEntries(local.base, local.root)) merge(e);
  try {
    for (const { base, root, provider, identity, remoteKey } of await relatedSaveContexts(shop, id)) {
      for (const e of await localEntries(base, root)) merge(e);
      if (provider) {
        const remote = await listRemoteCloudSnapshots(provider, identity!, remoteKey);
        for (const m of remote) merge({
          id: m.id, createdAt: m.createdAt, files: m.files.length,
          ...historyMetadata(m as typeof m & {kind?: unknown; deviceId?: unknown}),
          location: "cloud",
        });
      }
    }
  } catch (e) {
    if (!list.length) throw e;
  }
  return list.sort((a,b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id));
});
ipcMain.handle("krysta:cloud-open-pre-update-folder", async () => {
  const folder = path.join(
    app.getPath("userData"),
    "krysta-pre-update-backups"
  );
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  const st = await fs.lstat(folder);
  if (!st.isDirectory() || st.isSymbolicLink())
    throw Error("Unsafe local backup folder");
  const error = await shell.openPath(folder);
  if (error) throw Error("Cannot open backup folder");
});
type PendingCloudSave = {shop:GameShop; id:string; provider:"google"|"synology"; identity:string; version:string; expectedRemote:string|null; automatic?:boolean; attempts?:number; nextAttemptAt?:number};
const pendingCloudSaves = db.sublevel<string, PendingCloudSave>("krysta-pending-cloud-saves",{valueEncoding:"json"});
let pendingCloudBusy = false;
let lastPendingCloudCheck = 0;
async function flushPendingCloudSaves() {
  if (pendingCloudBusy || launchSyncs.size || !net.isOnline() || hasTrackedGamesRunning() || isGameBoostBackgroundSyncPaused()) return;
  // Both the retry timer and automatic sync use this function. Do not
  // enumerate the same persistent queue twice in a short interval.
  if(Date.now()-lastPendingCloudCheck<60_000)return;
  lastPendingCloudCheck=Date.now();
  pendingCloudBusy = true;
  try {
    for await (const [queueKey, item] of pendingCloudSaves.iterator()) {
      if (!net.isOnline() || hasTrackedGamesRunning()) break;
      if ((item.nextAttemptAt ?? 0) > Date.now()) continue;
      try {
        const current = await config();
        if (item.automatic && (!current.autoBackup || !await selected(current,"backupSaves",levelKeys.game(item.shop,item.id)))) continue;
        let ctx = await gameContext(item.shop,item.id);
        // Pending snapshots created before the shared key migration remain in their original folder.
        if (!(await fs.lstat(path.join(ctx.base,item.version)).catch(()=>null))) {
          const legacy = await gameContext(item.shop,item.id,false,true);
          if (await fs.lstat(path.join(legacy.base,item.version)).catch(()=>null)) ctx = legacy;
        }
        if (ctx.provider !== item.provider || ctx.identity !== item.identity) continue;
        await locked(ctx.remoteKey,async () => {
          if (hasTrackedGamesRunning()) return;
          const remote = await listRemoteCloudSnapshots(item.provider,item.identity,ctx.remoteKey);
          if (remote.some(m=>m.id===item.version)) { await pendingCloudSaves.del(queueKey); if (remote[0]?.id===item.version) confirmSaveSync(ctx.key,item.identity,item.version); await clearCloudIssue(item.identity+":"+ctx.key,"Zapisy gry"); return; }
          if ((remote[0]?.id ?? null) !== item.expectedRemote) {
            await reportCloudIssue(item.identity+":"+ctx.key,"Zapisy gry","SAVE_CONFLICT",ctx.game.title);
            await pendingCloudSaves.put(queueKey,{...item,nextAttemptAt:Date.now()+15*60_000});
            return;
          }
          if (!/^[a-f0-9-]{36}$/.test(item.version)) return;
          const dir = path.join(ctx.base,item.version);
          await safeDirectory(ctx.root,dir);
          const manifest = path.join(dir,"manifest.json");
          const manifestStat = await fs.lstat(manifest);
          if (!manifestStat.isFile() || manifestStat.isSymbolicLink() || manifestStat.size > 8*1024**2) return;
          const m = JSON.parse(await fs.readFile(manifest,"utf8"));
          if (m.id!==item.version || !Array.isArray(m.files) || !m.files.length || m.files.length>5000) return;
          if (item.automatic && remote[0] && remote[0].files.length > m.files.length) {
            await reportCloudIssue(item.identity+":"+ctx.key,"Zapisy gry","SAVE_CONFLICT",ctx.game.title);
            await pendingCloudSaves.put(queueKey,{...item,nextAttemptAt:Date.now()+15*60_000});
            return;
          }
          const names:string[] = [];
          for (const f of m.files) {
            if (hasTrackedGamesRunning() || isGameBoostBackgroundSyncPaused()) return;
            if (typeof f.name!=="string" || !/^\d+$/.test(f.name) || names.includes(f.name)) return;
            const file = path.join(dir,f.name), st = await fs.lstat(file);
            if (!st.isFile() || st.isSymbolicLink() || st.size!==f.size) return;
            if (f.sha256 !== undefined && (typeof f.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(f.sha256) || await fileHash(file) !== f.sha256)) throw Error("KRYSTA_INTEGRITY: Uszkodzona kopia lokalna");
            names.push(f.name);
          }
          const latest = await config();
          if (hasTrackedGamesRunning() || latest.provider!==item.provider || (item.automatic && (!latest.autoBackup || !await selected(latest,"backupSaves",ctx.key)))) return;
          await uploadCloudSnapshot(item.provider,item.identity,ctx.remoteKey,item.version,dir,names, () => hasTrackedGamesRunning() || isGameBoostBackgroundSyncPaused(),ctx.game.title);
          await pendingCloudSaves.del(queueKey);
          confirmSaveSync(ctx.key,item.identity,item.version);
          await clearCloudIssue(item.identity+":"+ctx.key,"Zapisy gry");
        });
      } catch (error) {
        if (!hasTrackedGamesRunning() && net.isOnline()) await reportCloudIssue(item.identity+":"+levelKeys.game(item.shop,item.id),"Zapisy gry",error,"Krysta Cloud").catch(()=>{});
        const attempts = (item.attempts ?? 0)+1;
        await pendingCloudSaves.put(queueKey,{...item,attempts,nextAttemptAt:Date.now()+Math.min(3600_000,60_000*2**Math.min(attempts,6))}).catch(()=>{});
      }
    }
  } finally { pendingCloudBusy = false; }
}
const pendingCloudTimer = setInterval(() => { void flushPendingCloudSaves().catch(()=>{}); },60_000);
pendingCloudTimer.unref();
app.once("before-quit",()=>clearInterval(pendingCloudTimer));

async function backupGame(
  shop: GameShop,
  id: string,
  automatic = false,
  expected?: Config,
  beforeUpdate = false,
  signal?: AbortSignal,
  detectedFiles?: readonly string[],
  archiveOnly = false
) {
  const { key, game, base, root, provider, identity, remoteKey } =
    await gameContext(shop, id, beforeUpdate || archiveOnly);
  return locked(remoteKey, async () => {
    if (signal?.aborted) return false;
    if (isTrackedGameKeyRunning(key))
      throw Error("Close the game before backing up");
    if (automatic) {
      const c = await config();
      if (
        (automatic && (!c.autoBackup || !await selected(c,"backupSaves",key))) ||
        c.provider !== expected?.provider ||
        c.folder !== expected?.folder
      )
        return false;
    }
    if (automatic && provider && identity) {
      for await (const item of pendingCloudSaves.values()) {
        if (item.shop === shop && item.id === id && item.provider === provider && item.identity === identity)
          throw Error("KRYSTA_PENDING_UPLOAD: Poprzednia kopia oczekuje na synchronizację");
      }
    }
    if ((automatic || archiveOnly) && hasTrackedGamesRunning()) throw Error("KRYSTA_CLOUD_PAUSED");
    const files = detectedFiles ? [...detectedFiles] : await discover(shop, id, signal);
    if (signal?.aborted || ((automatic || archiveOnly) && hasTrackedGamesRunning())) throw Error("KRYSTA_CLOUD_PAUSED");
    if (!files.length) {
      throw Error(
        "KRYSTA_NO_SAVE_FILES: Hydra i Ludusavi nie wykryły plików zapisów / No save files detected"
      );
    }
    if (files.length > 5000) throw Error("Too many save files");
    if (files.some((p) => within(root, p)))
      throw Error("Save files overlap cloud folder");
    const comparison = beforeUpdate
      ? { state: "no-backup", version: undefined }
      : await compareSaves(base, root, files,signal);
    // A smaller detected save set can indicate accidental deletion or a failed scan.
    // Never promote it automatically; keep all previous snapshots untouched.
    if (automatic && "cloudFiles" in comparison && typeof comparison.cloudFiles === "number" && comparison.cloudFiles > files.length)
      throw Error("SAVE_CONFLICT: Wykryto mniej plików zapisów niż w poprzedniej kopii. Sprawdź historię w menu Chmura.");
    if ((automatic || archiveOnly) && comparison.state === "same" && !provider) return false;
    if (provider && automatic && net.isOnline()) {
      const remote = await listRemoteCloudSnapshots(
        provider,
        identity!,
        remoteKey
      ).catch(error => {
        const message = String(error);
        if (/fetch failed|network|timeout|timed out|\b(?:408|429|500|502|503|504)\b/i.test(message))
          throw Error("KRYSTA_RETRYABLE_READ: " + message);
        throw error;
      });
      if (remote[0] && remote[0].files.length > files.length)
        throw Error("SAVE_CONFLICT: Brakuje lokalnych plików zapisów. Poprzednia kopia w chmurze została zachowana.");
      if (comparison.state === "same" && remote[0] && remote[0].id === comparison.version) {
        confirmSaveSync(key,identity!,remote[0].id);
        await clearCloudIssue(identity!+":"+key,"Zapisy gry");
        return false;
      }
      // A pre-launch conflict was left unresolved to avoid interrupting play.
      // Do not make the conflicting local version the new cloud head on exit.
      const unresolved=await cloudIssues.get(identity!+":"+key+":Zapisy gry").catch(()=>undefined);
      if(unresolved?.reason==="conflict")throw Error("SAVE_CONFLICT: Obie wersje zapisów zachowano. Wymagają rozstrzygnięcia w oknie chmury.");
      // A remote version unknown to this PC must not become superseded
      // by an automatic upload from an older local installation.
      if (remote.length && remote[0]?.id !== comparison.version)
        throw Error("SAVE_CONFLICT: Wykryto kopię z innego komputera. Wybierz wersję w menu Chmura.");

    }
    if (
      automatic &&
      !provider &&
      (comparison.state === "different" || comparison.state === "unavailable")
    )
      throw Error(
        "SAVE_CONFLICT: Local and cloud saves differ or cannot be verified. Open Cloud saves to choose a version."
      );
    // The explicit backup button is already consent to create a new copy.
    // Existing snapshots are immutable; no additional confirmation is needed.
    if (isTrackedGameKeyRunning(key)) throw Error("Game started before backup");
    await safeDirectory(root, base);
    const uuid = randomUUID(),
      temp = path.join(base, ".pending-" + uuid);
    await fs.mkdir(temp);
    try {
      const entries: { name: string; original: string; size: number; sha256: string }[] = [];
      let total = 0;
      for (const [i, p] of files.entries()) {
        if (signal?.aborted || isTrackedGameKeyRunning(key) || ((automatic || archiveOnly) && hasTrackedGamesRunning())) throw Error("Backup cancelled: game restarted");
        if (automatic || archiveOnly) await waitForGameBoostBackgroundSync(signal);
        if (signal?.aborted || isTrackedGameKeyRunning(key) || ((automatic || archiveOnly) && hasTrackedGamesRunning())) throw Error("Backup cancelled: game restarted");
        const st = await fs.stat(p);
        total += st.size;
        if (total > 5 * 1024 ** 3) throw Error("Backup exceeds 5 GB");
        const name = String(i);
        const dest = path.join(temp, name);
        await copyVerified(p, dest);
        const copied = await fs.lstat(dest);
        if(!copied.isFile()||copied.isSymbolicLink()||copied.size!==st.size)
          throw Error("KRYSTA_INTEGRITY: Save backup verification failed");
        const sha256 = await fileHash(dest,signal);
        if (sha256 !== await fileHash(p,signal)) throw Error("KRYSTA_INTEGRITY: Save changed during backup");
        const after=await fs.lstat(p);
        if(!after.isFile()||after.isSymbolicLink()||after.size!==st.size||after.mtimeMs!==st.mtimeMs||after.ctimeMs!==st.ctimeMs)
          throw Error("Save changed during backup");
        entries.push({ name, original: p, size: st.size, sha256 });
      }
      if (signal?.aborted || isTrackedGameKeyRunning(key) || ((automatic || archiveOnly) && hasTrackedGamesRunning()))
        throw Error("Game started during backup");
      await fs.writeFile(
        path.join(temp, "manifest.json"),
        JSON.stringify({
          id: uuid,
          createdAt: new Date().toISOString(),
          deviceId: await cloudDeviceId(),
          kind: archiveOnly ? "automatic" : beforeUpdate
            ? "pre-update"
            : automatic
              ? "automatic"
              : "manual",
          files: entries,
        })
      );
      if (provider) {
        const current = await config();
        if (
          current.provider !== provider ||
          (automatic && (!current.autoBackup || !await selected(current,"backupSaves",key))) ||
          (await directCloudIdentity(provider)) !== identity
        )
          throw Error("Cloud provider changed");
        const queueKey = identity+":"+uuid;
        const item: PendingCloudSave = {shop,id,provider,identity:identity!,version:uuid,expectedRemote:comparison.version ?? null,automatic};
        const destination = path.join(base,uuid);
        await fs.rename(temp,destination);
        await pendingCloudSaves.put(queueKey,item);
        if (net.isOnline()) {
          try {
            await uploadCloudSnapshot(provider,identity!,remoteKey,uuid,destination,entries.map(e=>e.name), () => !!signal?.aborted || (automatic && (hasTrackedGamesRunning() || isGameBoostBackgroundSyncPaused())),game.title);
            await pendingCloudSaves.del(queueKey);
            confirmSaveSync(key,identity!,uuid);
            await clearCloudIssue(identity!+":"+key,"Zapisy gry");
            return true;
          } catch { /* keep the same snapshot ID for retry */ }
        }
        // Queued offline/paused uploads are not errors and do not generate alerts.
        return true;
      }
      await fs.rename(temp, path.join(base, uuid));
      if (!automatic && !archiveOnly) await publishKrystaNotification(
        "KRYSTA_CLOUD",
        game.title,
        beforeUpdate
          ? "Lokalna kopia zapisów przed aktualizacją / Local pre-update save backup"
          : "Kopia zapisów wykonana / Save backup completed"
      ).catch(() => {});
      return true;
    } catch (e) {
      await fs.rm(temp, { recursive: true, force: true });
      throw e;
    }
  });
}
export async function backupBeforeGameUpdate(shop: GameShop, id: string) {
  return backupGame(shop, id, false, undefined, true);
}
ipcMain.handle("krysta:cloud-backup", (_e, shop: GameShop, id: string) =>
  backupGame(shop, id)
);

// Disaster recovery exports verified copies to a user-selected directory.
 // Never write to a path supplied by a remote manifest.
ipcMain.handle("krysta:cloud-recovery-export", async (_e, shop:GameShop,id:string,version:unknown) => {
  if (typeof version !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(version)) throw Error("Invalid version");
  const ctx = await gameContext(shop,id);
  if (!ctx.provider || !ctx.identity) throw Error("Select a cloud account");
  const selected = await dialog.showOpenDialog({properties:["openDirectory","createDirectory"],title:"Wybierz folder odzyskiwania zapisów"});
  if (selected.canceled || !selected.filePaths[0]) return false;
  return locked(ctx.key,async () => {
    if (hasTrackedGamesRunning()) throw Error("Zamknij grę przed odzyskiwaniem");
    const root = await fs.realpath(selected.filePaths[0]);
    const dest = path.join(root,"Krysta-Recovery-"+version);
    const temp = path.join(root,".krysta-recovery-"+randomUUID());
    await fs.mkdir(temp,{mode:0o700});
    try {
      await downloadCloudSnapshot(ctx.provider!,ctx.identity!,ctx.remoteKey,version,temp);
      // Exclusive directory creation prevents overwriting an earlier recovery.
      await fs.mkdir(dest,{mode:0o700});
      try {
        for (const name of await fs.readdir(temp)) {
          if (name !== "manifest.json" && !/^\d+$/.test(name)) throw Error("Invalid recovery file");
          await copyVerified(path.join(temp,name),path.join(dest,name));
        }
      } catch(e) { throw Error("Niepełny eksport odzyskiwania: "+dest+" / "+String(e)); }
      return true;
    } finally { await fs.rm(temp,{recursive:true,force:true}); }
  });
});

/* Restore only files independently detected for this game on this PC.
 * The remote manifest is never trusted to choose a writable destination. */
async function readSaveHeader(file: string) {
  const handle = await fs.open(file, "r");
  try {
    const bytes = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    return bytes.subarray(0, bytesRead);
  } finally { await handle.close(); }
}
type AutomaticCloudRestore = {provider:"google"|"synology";identity:string;remoteKey:string};
async function restoreGame(shop: GameShop, id: string, version: unknown, automatic?:AutomaticCloudRestore) {
  if (
    typeof version !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      version
    )
  )
    throw Error("Invalid backup version");
  const target = await gameContext(shop, id, true);
  let source: Awaited<ReturnType<typeof gameContext>> | undefined;
  if(!automatic)for (const ctx of await relatedSaveContexts(shop, id, true)) {
    if (await fs.lstat(path.join(ctx.base, version)).catch(() => null)) { source = ctx; break; }
  }
  if (!source) {
    for (const ctx of await relatedSaveContexts(shop, id)) {
      if(automatic && (ctx.provider!==automatic.provider||ctx.identity!==automatic.identity||ctx.remoteKey!==automatic.remoteKey))continue;
      if (await fs.lstat(path.join(ctx.base, version)).catch(() => null)) { source = ctx; break; }
      if (ctx.provider && (await listRemoteCloudSnapshots(ctx.provider, ctx.identity!, ctx.remoteKey)).some(m => m.id === version)) {
        source = ctx; break;
      }
    }
  }
  if (!source) { if(automatic)return false; throw Error("Backup version not found"); }
  const { base, root, provider, identity, remoteKey } = source;
  const key = target.key;
  return locked(remoteKey, async () => {
    const queuedAtStart=automatic?await deferredGameBackups.get(key):undefined;
    if(automatic){
      if(hasTrackedGamesRunning()||!provider||!identity)return false;
      const cfg=await config();
      if(cfg.provider!==provider||!await selected(cfg,"backupSaves",key)||
          !(cfg.syncBeforeLaunch??cfg.autoBackup)||
          await directCloudIdentity(provider)!==identity)return false;
      for await(const pending of pendingCloudSaves.values()){
        if(pending.shop===shop&&pending.id===id&&pending.provider===provider&&pending.identity===identity)return false;
      }
      const latest=(await listRemoteCloudSnapshots(provider,identity,remoteKey))[0];
      if(latest?.id!==version||!latest.files.every(f=>typeof f.sha256==="string"&&/^[a-f0-9]{64}$/.test(f.sha256)))return false;
    }
    if (isTrackedGameKeyRunning(key))
      throw Error("Close the game before restoring");
    await safeDirectory(root, base);
    const dir = path.join(base, version);
    if (provider && !(await fs.lstat(dir).catch(() => null))) {
      const temp = path.join(base, ".pending-" + randomUUID());
      await fs.mkdir(temp);
      try {
        await downloadCloudSnapshot(
          provider,
          identity!,
          remoteKey,
          version,
          temp
        );
        await fs.rename(temp, dir);
      } catch (e) {
        await fs.rm(temp, { recursive: true, force: true });
        throw e;
      }
    }
    if ((await fs.realpath(dir)) !== dir)
      throw Error("Unsafe backup directory");
    const manifestPath = path.join(dir, "manifest.json");
    const manifestStat = await fs.lstat(manifestPath);
    if (
      !manifestStat.isFile() ||
      manifestStat.isSymbolicLink() ||
      manifestStat.size > 8 * 1024 ** 2
    )
      throw Error("Invalid backup manifest");
    const m = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    if (
      m.id !== version ||
      !Array.isArray(m.files) ||
      !m.files.length ||
      m.files.length > 5000
    )
      throw Error("Invalid backup manifest");
    const current = await discover(shop, id);
    const originals = m.files.map((entry: {original?: unknown}) => entry?.original);
    if (!originals.every((value: unknown) => typeof value === "string")) throw Error("Invalid backup entry");
    const mapping = mapRelocatedSaveFiles(originals as string[], current, process.platform === "win32");
    if (!mapping) {if(automatic)return false;throw Error("SAVE_CONFLICT: Nie można jednoznacznie dopasować zapisów do nowego wydania.");}
    if(automatic&&(current.length!==m.files.length||originals.some((original:string)=>comparablePath(original)!==comparablePath(mapping.get(original)!))))return false;
    const seen = new Set<string>();
    const files: { src: string; dst: string; size: number }[] = [];
    let total = 0;
    let relocatedUnknown = false;
    for (const entry of m.files) {
      if (
        !entry ||
        typeof entry.original !== "string" ||
        typeof entry.name !== "string" ||
        !/^[0-9]+$/.test(entry.name) ||
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0
      )
        throw Error("Invalid backup entry");
      const dst = mapping.get(entry.original);
      if (!dst || seen.has(comparablePath(dst)) || within(root, dst))
        throw Error("Unsafe or ambiguous save destination");
      seen.add(comparablePath(dst));
      const src = path.join(dir, entry.name);
      const st = await fs.lstat(src);
      if (
        !st.isFile() ||
        st.isSymbolicLink() ||
        st.size !== entry.size ||
        (await fs.realpath(src)) !== src
      )
        throw Error("Backup file missing, incomplete or unsafe");
      if (entry.sha256 !== undefined && (typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256) || await fileHash(src) !== entry.sha256)) throw Error("KRYSTA_INTEGRITY: Uszkodzona kopia zapisu");
      total += st.size;
      if (total > 5 * 1024 ** 3) throw Error("Backup exceeds 5 GB");
      if (comparablePath(entry.original) !== comparablePath(dst)) {
        const format = compareSaveFormats(await readSaveHeader(src), await readSaveHeader(dst));
        if (format === "mismatch") throw Error("SAVE_CONFLICT: Niezgodne formaty zapisów między wydaniami. Kopie pozostają bez zmian.");
        if (format === "unknown") relocatedUnknown = true;
      }
      files.push({ src, dst, size: st.size });
    }
    const restoreBaseline = new Map<string, {size:number; mtimeMs:number; hash:string}>();
    for (const f of files) {
      const st = await fs.lstat(f.dst);
      if (!st.isFile() || st.isSymbolicLink()) throw Error("Unsafe save destination");
      const hash = await fileHash(f.dst);
      const after = await fs.lstat(f.dst);
      if (st.size !== after.size || st.mtimeMs !== after.mtimeMs) throw Error("Save changed during verification");
      restoreBaseline.set(f.dst,{size:st.size,mtimeMs:st.mtimeMs,hash});
    }
    const backupDate = typeof m.createdAt === "string" ? Date.parse(m.createdAt) : NaN;
    const possiblyNewer = !Number.isFinite(backupDate) || [...restoreBaseline.values()].some(st => st.mtimeMs > backupDate);
    if(automatic&&(possiblyNewer||relocatedUnknown||hasTrackedGamesRunning()))return false;
    const answer = automatic?{response:1}:await dialog.showMessageBox({
      type: "warning",
      buttons: ["Cancel / Anuluj", "Restore / Przywróć"],
      defaultId: 0,
      cancelId: 0,
      message:
        possiblyNewer ? "Lokalne zapisy mogą być nowsze. Przywrócić starszą kopię? / Local saves may be newer. Restore anyway?" : "Restore selected save version? / Przywrócić wybraną wersję zapisów?",
      detail:
        (relocatedUnknown ? "Nie rozpoznano formatu części przenoszonych zapisów. / Some relocated save formats are unknown.\n" : "") + "Existing save files will be backed up before replacement. Matching container signatures do not guarantee game compatibility. / Aktualne pliki zostaną skopiowane przed nadpisaniem. Zgodny format kontenera nie gwarantuje zgodności gry.",
    });
    if (answer.response !== 1) return false;
    if (isTrackedGameKeyRunning(key))
      throw Error("Close the game before restoring");
    const safetyId = randomUUID(),
      pending = path.join(base, ".pending-" + safetyId);
    await fs.mkdir(pending);
    try {
      const entries: { name: string; original: string; size: number; sha256: string }[] = [];
      for (const [i, f] of files.entries()) {
        const st = await fs.lstat(f.dst);
        if (
          !st.isFile() ||
          st.isSymbolicLink() ||
          (await fs.realpath(f.dst)) !== f.dst
        )
          throw Error("Save destination changed");
        const name = String(i);
        await copyVerified(f.dst, path.join(pending, name));
        const baseline = restoreBaseline.get(f.dst)!;
        if (st.size !== baseline.size || st.mtimeMs !== baseline.mtimeMs || await fileHash(path.join(pending,name)) !== baseline.hash)
          throw Error("SAVE_CONFLICT: Lokalny zapis zmienił się po potwierdzeniu.");
        entries.push({ name, original: f.dst, size: st.size, sha256: baseline.hash });
      }
      await fs.writeFile(
        path.join(pending, "manifest.json"),
        JSON.stringify({
          id: safetyId,
          createdAt: new Date().toISOString(),
          kind: "before-restore",
          files: entries,
        })
      );
      await fs.rename(pending, path.join(base, safetyId));
    } catch (e) {
      await fs.rm(pending, { recursive: true, force: true });
      throw e;
    }
    const safety = path.join(base, safetyId);
    const changed: number[] = [];
    async function replace(src: string, dst: string) {
      if ((await fs.realpath(dst)) !== dst) throw Error("Unsafe destination");
      const tmp = path.join(
        path.dirname(dst),
        ".krysta-restore-" + randomUUID() + ".tmp"
      );
      try {
        await copyVerified(src, tmp);
        if ((await fs.realpath(dst)) !== dst)
          throw Error("Destination changed");
        await fs.rename(tmp, dst);
      } finally {
        await fs.rm(tmp, { force: true }).catch(() => {});
      }
    }
    try {
      for (const [i, f] of files.entries()) {
        if (isTrackedGameKeyRunning(key))
          throw Error("Game started during restore");
        const baseline = restoreBaseline.get(f.dst)!;
        const st = await fs.lstat(f.dst);
        if (st.size !== baseline.size || st.mtimeMs !== baseline.mtimeMs || await fileHash(f.dst) !== baseline.hash) throw Error("SAVE_CONFLICT: Lokalny zapis zmienił się przed przywróceniem.");
        await replace(f.src, f.dst);
        changed.push(i);
      }
      if(automatic&&identity){
        if((await deferredGameBackups.get(key))?.generation===queuedAtStart?.generation&&queuedAtStart)
          await deferredGameBackups.del(key).catch(()=>{});
        confirmSaveSync(key,identity,version);
        await clearCloudIssue(identity+":"+key,"Zapisy gry").catch(()=>{});
      }
      return true;
    } catch (e) {
      const failures: number[] = [];
      for (const i of changed.reverse()) {
        try {
          await replace(path.join(safety, String(i)), files[i].dst);
        } catch {
          failures.push(i);
        }
      }
      if (failures.length)
        throw Error(
          "Restore failed; rollback incomplete. Safety backup: " + safetyId
        );
      throw e;
    }
  });
}
ipcMain.handle(
  "krysta:cloud-restore",
  (_e, shop: GameShop, id: string, version: unknown) =>
    restoreGame(shop, id, version)
);

const achievementBackupState = db.sublevel<string, string>("krysta-google-achievement-backup", { valueEncoding: "json" });
let achievementBackupBusy = false;
async function backupAchievementsToGoogle(expected: Config, signal: AbortSignal) {
  if (achievementBackupBusy || signal.aborted || expected.provider !== "google" || !expected.autoBackup) return;
  achievementBackupBusy = true;
  try {
    await waitForGameBoostBackgroundSync(signal);
    const current = await config();
    if (signal.aborted || current.provider !== "google" || !current.autoBackup || gamesPlaytime.size) return;
    const identity = await directCloudIdentity("google");
    for (const [key, entry] of AchievementMemoryStore.all()) {
      if (signal.aborted || gamesPlaytime.size) return;
      const game = await gamesSublevel.get(key);
      if (!game || game.isDeleted || !await selected(current,"backupAchievements",key)) continue;
      const unlocked = entry.unlockedAchievements.filter(a => typeof a.name === "string" && Number.isFinite(a.unlockTime) && a.unlockTime > 0).map(a => ({ name:a.name, unlockTime:a.unlockTime, hardcoreUnlockTime:a.hardcoreUnlockTime }));
      if (!unlocked.length) continue;
      const remoteKey = digest(game.shop + ":" + game.objectId);
      const hash = digest(JSON.stringify(unlocked));
      const stateKey = "game-achievement-v2:" + identity + ":" + remoteKey;
      if (await achievementBackupState.get(stateKey).catch(() => undefined) === hash) continue;
      const latest = await config();
      if (signal.aborted || gamesPlaytime.size || latest.provider !== "google" || !latest.autoBackup) return;
      if (!await selected(latest,"backupAchievements",key)) continue;
      try {
        await uploadAchievementBackup(identity, JSON.stringify({version:1,createdAt:new Date().toISOString(),games:[{key,unlocked}]}),"achievement",{key:remoteKey,title:game.title},signal,hash);
        await achievementBackupState.put(stateKey,hash);
        await clearCloudIssue(identity+":"+key,"Osiągnięcia");
      } catch(error) {
        if (!signal.aborted && !hasTrackedGamesRunning()) await reportCloudIssue(identity+":"+key,"Osiągnięcia",error,game.title);
        throw error;
      }
    }
  } finally { achievementBackupBusy = false; }
}
let libraryBackupBusy = false;
async function backupLibraryToGoogle(expected: Config, signal: AbortSignal) {
  if (libraryBackupBusy || signal.aborted || expected.provider !== "google" || !expected.autoBackup) return;
  libraryBackupBusy = true;
  try {
    await waitForGameBoostBackgroundSync(signal);
    const current = await config();
    if (signal.aborted || current.provider !== "google" || !current.autoBackup || gamesPlaytime.size) return;
    const identity = await directCloudIdentity("google");
    const games: { shop: string; objectId: string; title: string; favorite?: boolean; isPinned?: boolean; playTimeInMilliseconds: number; collectionIds?: string[]; collectionPositions?: Record<string, number> }[] = [];
    for await (const game of gamesSublevel.values()) {
      if (signal.aborted || gamesPlaytime.size) return;
      if (game.isDeleted) continue;
      games.push({ shop: game.shop, objectId: game.objectId, title: game.title, favorite: game.favorite, isPinned: game.isPinned, playTimeInMilliseconds: game.playTimeInMilliseconds, collectionIds: game.collectionIds, collectionPositions: game.collectionPositions });
    }
    if (!games.length) return;
    games.sort((a, b) => (a.shop + ":" + a.objectId).localeCompare(b.shop + ":" + b.objectId));
    const hash = digest(JSON.stringify(games));
    const stateKey = "library:" + identity;
    if (await achievementBackupState.get(stateKey).catch(() => undefined) === hash) return;
    const latest = await config();
    if (signal.aborted || gamesPlaytime.size || latest.provider !== "google" || !latest.autoBackup) return;
    await uploadAchievementBackup(identity, JSON.stringify({ version: 1, createdAt: new Date().toISOString(), games }), "library", undefined, signal, hash);
    await achievementBackupState.put(stateKey, hash);
  } finally { libraryBackupBusy = false; }
}
let settingsBackupBusy = false;
async function backupSettingsToGoogle(expected: Config, signal: AbortSignal) {
  if (settingsBackupBusy || signal.aborted || expected.provider !== "google" || !expected.autoBackup) return;
  settingsBackupBusy = true;
  try {
    await waitForGameBoostBackgroundSync(signal);
    const current = await config();
    if (signal.aborted || gamesPlaytime.size || current.provider !== "google" || !current.autoBackup) return;
    const identity = await directCloudIdentity("google");
    const pick = (source: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.filter(key => ["boolean", "number", "string"].includes(typeof source[key])).map(key => [key, source[key]]));
    const preferences = await db.get<string, Record<string, unknown>>(levelKeys.userPreferences, {valueEncoding:"json"});
    const root = app.getPath("userData");
    const fps = await readKrystaSettings<Record<string, unknown>>(root, "fps");
    const updates = await readKrystaSettings<Record<string, unknown>>(root, "updates");
    const gameUpdates = await readKrystaSettings<Record<string, unknown>>(root, "game-updates");
    const settings = {
      preferences: pick(preferences ?? {}, ["language", "gameBoostEnabled", "enableSteamAchievements", "achievementNotificationsEnabled", "achievementSoundVolume", "screenshotsEnabled", "startMinimized", "launchToLibraryPage"]),
      fps: pick(fps, ["enabled", "position", "output", "hotkey"]),
      updates: pick(updates, ["automatic", "notifications"]),
      gameUpdates: pick(gameUpdates, ["enabled", "intervalHours", "notifications", "startup", "pauseDuringPlay", "autoOpenSteamQueue", "autoDownloadEpic", "backupBeforeUpdate"])
    };
    const hash = digest(JSON.stringify(settings));
    const stateKey = "settings:" + identity;
    if (await achievementBackupState.get(stateKey).catch(() => undefined) === hash) return;
    const latest = await config();
    if (signal.aborted || gamesPlaytime.size || latest.provider !== "google" || !latest.autoBackup) return;
    await uploadAchievementBackup(identity, JSON.stringify({ version: 1, createdAt: new Date().toISOString(), settings }), "settings", undefined, signal, hash);
    await achievementBackupState.put(stateKey, hash);
  } finally { settingsBackupBusy = false; }
}
type MediaReceipt={size:number;mtimeMs:number;hash:string;ctimeMs?:number;verifiedAt?:number};
const mediaReceipts=db.sublevel<string,MediaReceipt>("krysta-media-receipts-v1",{valueEncoding:"json"});
const mediaReceiptKey=(identity:string,key:string,category:string,file:string)=>digest(JSON.stringify([identity,key,category,file]));
async function recordMediaReceipt(identity:string,key:string,category:string,file:string,hash:string,before:{size:number;mtimeMs:number;ctimeMs:number}){
  const after=await fs.lstat(file);
  if(after.isFile()&&!after.isSymbolicLink()&&before.size===after.size&&before.mtimeMs===after.mtimeMs&&before.ctimeMs===after.ctimeMs)
    await mediaReceipts.put(mediaReceiptKey(identity,key,category,file),{size:after.size,mtimeMs:after.mtimeMs,ctimeMs:after.ctimeMs,hash,verifiedAt:Date.now()});
}
// Reuse a locally verified media receipt only while file metadata and the
// existing account-scoped upload marker agree. Rehash at least daily.
async function alreadyBackedUpMedia(identity:string,key:string,category:string,file:string,stat:{size:number;mtimeMs:number;ctimeMs:number},prefix:string){
  const receipt=await mediaReceipts.get(mediaReceiptKey(identity,key,category,file)).catch(()=>undefined);
  if(!receipt||receipt.size!==stat.size||receipt.mtimeMs!==stat.mtimeMs||receipt.ctimeMs!==stat.ctimeMs||
    !receipt.verifiedAt||Date.now()-receipt.verifiedAt>=24*60*60_000||Date.now()<receipt.verifiedAt||
    !/^[a-f0-9]{64}$/.test(receipt.hash))return false;
  return (await achievementBackupState.get(prefix+receipt.hash).catch(()=>undefined))===receipt.hash;
}
let mediaBusy = false;
async function backupMediaToGoogle(c: Config, signal: AbortSignal) {
  if (mediaBusy || c.provider !== "google" || !c.autoBackup) return;
  mediaBusy = true;
  try {
    const identity = await directCloudIdentity("google");
    const allowed = async (kind: "backupScreenshots" | "backupRecordings", key?:string) => {
      await waitForGameBoostBackgroundSync(signal);
      const latest = await config();
      return !signal.aborted && !hasTrackedGamesRunning() && latest.provider === "google" && latest.autoBackup && (await effectiveSelection(latest,key))[kind];
    };
    const send = async (name: string, file: string, game: {key:string;title:string}, category: "Nagrania" | "Zrzuty ekranu") => {
      const before=await fs.lstat(file);
      if(!before.isFile()||before.isSymbolicLink())return;
      const prefix="media-v2:"+identity+":"+game.key+":"+category+":";
      signal.throwIfAborted();
      if(await alreadyBackedUpMedia(identity,game.key,category,file,before,prefix))return;
      const hash = await fileHash(file,signal,1024*1024);
      const key = prefix + hash;
      if (!await achievementBackupState.get(key).catch(() => undefined)) {
        await uploadGoogleMedia(identity, name, file, hash, signal,game,category);
        await achievementBackupState.put(key, hash);
      }
      await recordMediaReceipt(identity,game.key,category,file,hash,before);
    };
    {
      for (const shot of await getLocalScreenshots()) {
        if (signal.aborted || hasTrackedGamesRunning()) break;
        const game = shot.shop && shot.objectId ? await gamesSublevel.get(levelKeys.game(shot.shop,shot.objectId)) : undefined;
        const gameKey = shot.shop && shot.objectId ? levelKeys.game(shot.shop,shot.objectId) : undefined;
        if (!await allowed("backupScreenshots",gameKey)) continue;
        const ext = path.extname(shot.path).toLowerCase();
        if (![".png",".jpg",".jpeg",".webp"].includes(ext)) continue;
        const st = await fs.lstat(shot.path).catch(() => null);
        if (!st?.isFile() || st.isSymbolicLink()) continue;
        if (game && !game.isDeleted && await allowed("backupScreenshots",gameKey)) await send("Krysta-screenshot-" + shot.clientId + ext, shot.path,{key:digest(game.shop + ":" + game.objectId),title:game.title},"Zrzuty ekranu");
        else if (!game && await allowed("backupScreenshots",gameKey)) await send("Krysta-screenshot-" + shot.clientId + ext,shot.path,{key:digest("unassigned-media"),title:"Nieprzypisane"},"Zrzuty ekranu");
      }
    }
    {
      const library = (await gamesSublevel.values().all()).filter(game => !game.isDeleted);
      for (const clip of (await recordingState()).clips) {
        if (signal.aborted || hasTrackedGamesRunning()) break;
        const matches = library.filter(game => clip.gameKey ? levelKeys.game(game.shop,game.objectId)===clip.gameKey : game.title.slice(0,300) === clip.game);
        const game = matches.length === 1 ? matches[0] : undefined;
        // Do not guess the owner of a legacy recording with ambiguous title.
        if (matches.length > 1) continue;
        const gameKey = game ? levelKeys.game(game.shop,game.objectId):undefined;
        if (!await allowed("backupRecordings",gameKey)) continue;
        const file = await recordingFilePath(clip.id);
        if (await allowed("backupRecordings",gameKey)) await send("Krysta-recording-" + clip.id + "." + clip.format,file,game ? {key:digest(game.shop + ":" + game.objectId),title:game.title} : {key:digest("unassigned-media"),title:"Nieprzypisane"},"Nagrania");
      }
    }
  } finally { mediaBusy = false; }
}
// Preserve locally available achievement souvenirs, independently of Hydra upload state.
async function backupSouvenirsToGoogle(c: Config, signal: AbortSignal) {
  if (c.provider !== "google" || !c.autoBackup || signal.aborted || hasTrackedGamesRunning()) return;
  const identity = await directCloudIdentity("google");
  const ownerId=HydraApi.getAuthContext()?.userId??null;
  const assets = [...(ownerId ? (await LocalSouvenirAssetStore.list()).filter(a=>a.ownerId===ownerId) : []), ...(ownerId ? (await PendingGroupedSouvenirStore.list()).filter(a=>a.ownerId===ownerId) : []), ...await PrivateAchievementCaptureStore.list()];
  for (const asset of assets) {
    signal.throwIfAborted();
    const latest = await config();
    if (hasTrackedGamesRunning() || latest.provider !== "google" || !latest.autoBackup) return;
    const game = await gamesSublevel.get(asset.gameKey);
    if (!game || game.isDeleted || !await selected(latest,"backupSouvenirs",asset.gameKey)) continue;
    const ext = path.extname(asset.screenshotPath).toLowerCase();
    if (![".png",".jpg",".jpeg",".webp"].includes(ext)) continue;
    const st = await fs.lstat(asset.screenshotPath).catch(() => null);
    if (!st?.isFile() || st.isSymbolicLink()) continue;
    signal.throwIfAborted();
    if (hasTrackedGamesRunning()) return;
    const remoteKey = digest(game.shop + ":" + game.objectId);
    const prefix="souvenir-v1:"+identity+":"+remoteKey+":";
    if(await alreadyBackedUpMedia(identity,remoteKey,"Osiągnięcia",asset.screenshotPath,st,prefix))continue;
    const hash = await fileHash(asset.screenshotPath,signal,1024*1024);
    const stateKey = prefix + hash;
    if (await achievementBackupState.get(stateKey).catch(() => undefined) === hash) {
      await recordMediaReceipt(identity,remoteKey,"Osiągnięcia",asset.screenshotPath,hash,st);continue;
    }
    if ((HydraApi.getAuthContext()?.userId??null)!==ownerId) return;
    if (!await selected(await config(),"backupSouvenirs",asset.gameKey)) continue;
    await uploadGoogleMedia(identity,"Krysta-pamiatka-" + digest(asset.clientId).slice(0,32) + ext,asset.screenshotPath,hash,signal,{key:remoteKey,title:game.title},"Osiągnięcia");
    await achievementBackupState.put(stateKey,hash);
    await recordMediaReceipt(identity,remoteKey,"Osiągnięcia",asset.screenshotPath,hash,st);
  }
}
// Kept for older renderer versions; artwork is no longer synchronized.
ipcMain.handle("krysta:artwork-status", () => "disabled");
ipcMain.handle("krysta:cloud-media", async (_e, kind: unknown, enabled: unknown) => {
  if (!syncKinds.includes(kind as SyncKind) || typeof enabled !== "boolean") throw Error("Invalid media setting");
  const c = await config();
  if (c.provider !== "google") throw Error("Select Google Drive");
  if (enabled) await directCloudIdentity("google");
  const result=await save({...c, [kind as SyncKind]: enabled});
  if(kind==="backupSaves") confirmedSaveSync.clear();
  syncSelectionChanged();
  return result;
});
type AutoResult = {
  state: "saved" | "skipped" | "error";
  at: string;
  message?: string;
};
type CloudIssue = { category:string; reason:string; at:string };
const cloudIssues = db.sublevel<string,CloudIssue>("krysta-cloud-issues-v1",{valueEncoding:"json"});
function cloudIssueReason(error:unknown) {
  const message = String(error);
  if (/SAVE_CONFLICT|conflict/i.test(message)) return "conflict";
  if (/KRYSTA_INTEGRITY|incomplete|corrupt/i.test(message)) return "integrity";
  if (/invalid_grant|401|credential|account changed|connect the selected|access token/i.test(message)) return "account";
  if (/403|permission|forbidden/i.test(message)) return "permission";
  if (/quota|507|ENOSPC|storage full/i.test(message)) return "storage";
  if (/429|timeout|network|fetch failed|offline|\b50[0234]\b|KRYSTA_RETRYABLE_READ/i.test(message)) return "connection";
  return "failed";
}
async function reportCloudIssue(scope:string, category:string, error:unknown, title:string) {
  if (/KRYSTA_PENDING_UPLOAD|KRYSTA_CLOUD_PAUSED|game restarted|AbortError/i.test(String(error))) return;
  const reason = cloudIssueReason(error);
  const key = scope + ":" + category;
  const previous = await cloudIssues.get(key).catch(()=>undefined);
  await cloudIssues.put(key,{category,reason,at:new Date().toISOString()});
  if (previous?.reason !== reason)
    await publishKrystaNotification("KRYSTA_ERROR",title,"Google Drive / chmura: "+category+" — "+({conflict:"konflikt zapisów",integrity:"niekompletna lub uszkodzona kopia",account:"problem z kontem",permission:"brak uprawnień",storage:"brak miejsca",connection:"problem z połączeniem",failed:"nie udało się zsynchronizować"}[reason] ?? reason)).catch(()=>{});
}
async function clearCloudIssue(scope:string, category:string) {
  await cloudIssues.del(scope+":"+category);
}

const autoResults = new Map<string, AutoResult>();
type DeferredGameBackup = {provider:Provider; folder?:string; identity?:string; generation:string; attempts:number; nextAttemptAt:number};
const deferredGameBackups = db.sublevel<string,DeferredGameBackup>("krysta-deferred-played-game-backups-v2",{valueEncoding:"json"});
let previousRunning = new Set(gamesPlaytime.keys());
let shuttingDown = false;
let backgroundController: AbortController | undefined;
let backgroundBusy = false;
let metadataDue = 0;
let metadataFailures = 0;
let enqueueChain = Promise.resolve();
let automaticCloudTimer: ReturnType<typeof setTimeout> | undefined;
let automaticCloudWakeAt = 0;
const CLOUD_IDLE_INTERVAL = 60_000;
const CLOUD_QUEUE_INTERVAL = 15_000;
const retryDelay = (attempts:number) => Math.min(3600_000,15_000 * 2 ** Math.min(attempts,8));
const paused = () => shuttingDown || hasTrackedGamesRunning() || isGameBoostBackgroundSyncPaused();
function scheduleBackgroundSync(delay = CLOUD_IDLE_INTERVAL) {
  if(shuttingDown || paused())return;
  const at=Date.now()+delay;
  if(automaticCloudTimer && automaticCloudWakeAt<=at)return;
  if(automaticCloudTimer)clearTimeout(automaticCloudTimer);
  automaticCloudWakeAt=at;
  automaticCloudTimer=setTimeout(()=>{
    automaticCloudTimer=undefined;
    automaticCloudWakeAt=0;
    wakeBackgroundSync();
  },delay);
  automaticCloudTimer.unref();
}
function wakeBackgroundSync() {
  if(paused())return;
  void runBackgroundSync().catch(()=>{}).finally(()=>scheduleBackgroundSync());
}
async function enqueueExitedGames(keys:string[]) {
  const c = await config();
  if (!c.autoBackup || c.provider === "hydra" || (c.provider === "local" && !c.folder)) return;
  const identity = c.provider === "google" || c.provider === "synology" ? await directCloudIdentity(c.provider).catch(()=>undefined) : undefined;
  for (const key of keys) {
    confirmedSaveSync.delete(key);
    if (!await selected(c,"backupSaves",key)) continue;
    await deferredGameBackups.put(key,{provider:c.provider,folder:c.folder,identity,generation:randomUUID(),attempts:0,nextAttemptAt:Date.now()+2000});
  }
  metadataDue = 0;
}
async function runBackgroundSync() {
  if (backgroundBusy || savePreviewController || launchSyncs.size || paused()) return;
  backgroundBusy = true;
  const controller = new AbortController();
  backgroundController = controller;
  const signal = controller.signal;
  try {
    await enqueueChain;
    const c = await config();
    if (paused() || signal.aborted || !c.autoBackup || c.provider === "hydra") return;
    const direct = c.provider === "google" || c.provider === "synology";
    const identity = direct ? await directCloudIdentity(c.provider as "google"|"synology").catch(()=>undefined) : undefined;
    // A failed upload already owns a persistent snapshot ID. Flush it before
    // creating another snapshot so an offline retry cannot fork the history.
    await flushPendingCloudSaves();
    let processed=0;
    for await (const [key,job] of deferredGameBackups.iterator()) {
      if (paused() || signal.aborted) return;
      if (job.provider !== c.provider || job.folder !== c.folder) continue;
      if(job.nextAttemptAt>Date.now()){scheduleBackgroundSync(Math.max(1000,Math.min(CLOUD_IDLE_INTERVAL,job.nextAttemptAt-Date.now())));continue;}
      // Bound work per pass so a large initial queue cannot starve media sync.
      if (processed++>=3) { scheduleBackgroundSync(CLOUD_QUEUE_INTERVAL); break; }
      const game = await gamesSublevel.get(key);
      if (!game || game.isDeleted) {
        if ((await deferredGameBackups.get(key))?.generation === job.generation) await deferredGameBackups.del(key);
        continue;
      }
      try {
        if(!await selected(c,"backupSaves",key)){
          if((await deferredGameBackups.get(key))?.generation===job.generation)await deferredGameBackups.del(key);
          continue;
        }
        // Archive changed local saves independently of cloud account and conflict.
        // Reuse the discovered paths for the subsequent cloud upload.
        const files=await discover(game.shop,game.objectId,signal);
        if(!files.length)throw Error("KRYSTA_NO_SAVE_FILES");
        if(direct)await backupGame(game.shop,game.objectId,false,undefined,false,signal,files,true);
        if(direct&&(!identity||job.identity!==identity))
          throw Error("KRYSTA_RETRYABLE_READ: Cloud account unavailable or changed; local backup preserved");
        const done = await backupGame(game.shop,game.objectId,true,c,false,signal,files);
        if (paused() || signal.aborted) return;
        if ((await deferredGameBackups.get(key))?.generation === job.generation) await deferredGameBackups.del(key);
        autoResults.set(key,{state:done?"saved":"skipped",at:new Date().toISOString()});
        if (identity && !done) await clearCloudIssue(identity+":"+key,"Zapisy gry");
      } catch(error) {
        if (paused() || signal.aborted) return;
        const message = String(error);
        const attempts = job.attempts + 1;
        if (message.includes("KRYSTA_NO_SAVE_FILES")) {
          if ((await deferredGameBackups.get(key))?.generation === job.generation)
            await deferredGameBackups.put(key,{...job,attempts,nextAttemptAt:Date.now()+Math.max(10*60_000,retryDelay(attempts))});
          autoResults.set(key,{state:"skipped",at:new Date().toISOString(),message});
          continue;
        }
        if ((await deferredGameBackups.get(key))?.generation === job.generation)
          await deferredGameBackups.put(key,{...job,attempts,nextAttemptAt:Date.now()+retryDelay(attempts)});
        autoResults.set(key,{state:"error",at:new Date().toISOString(),message});
        if (identity && net.isOnline()) await reportCloudIssue(identity+":"+key,"Zapisy gry",error,game.title).catch(()=>{});
      }
    }
    // Each metadata/media category runs independently even if a save has failed.
    // Content hashes prevent repeated uploads; after restart the scan resumes.
    if (c.provider !== "google" || !identity || !net.isOnline() || Date.now() < metadataDue || paused() || signal.aborted) return;
    let failed = false;
    const tasks = [
      ["Osiągnięcia",backupAchievementsToGoogle],["Biblioteka",backupLibraryToGoogle],["Ustawienia",backupSettingsToGoogle],["Zdjęcia i nagrania",backupMediaToGoogle],["Pamiątki",backupSouvenirsToGoogle]
    ] as const;
    for (const [category,task] of tasks) {
      if (paused() || signal.aborted) return;
      try {
        await task(c,signal);
        if (!paused() && !signal.aborted && identity) await clearCloudIssue(identity+":global",category);
      } catch(error) {
        if (paused() || signal.aborted) return;
        failed = true;
        // Achievement failures are already attributed to their specific game.
        if (identity && category !== "Osiągnięcia") await reportCloudIssue(identity+":global",category,error,"Google Drive").catch(()=>{});
      }
    }
    metadataFailures = failed ? metadataFailures + 1 : 0;
    metadataDue = Date.now() + (failed ? retryDelay(metadataFailures) : 15 * 60_000);
  } finally {
    if (backgroundController === controller) backgroundController = undefined;
    backgroundBusy = false;
  }
}
ipcMain.handle("krysta:cloud-auto", async (_e, enabled: unknown) => {
  if (typeof enabled !== "boolean") throw Error("Invalid automatic backup setting");
  const c = await config();
  if (enabled) {
    if (c.provider === "hydra" || (c.provider === "local" && !c.folder)) throw Error("Select a backup destination first");
    if (c.provider === "google" || c.provider === "synology") await directCloudIdentity(c.provider);
    const answer = await dialog.showMessageBox({
      type:"question",buttons:["Anuluj / Cancel","Włącz / Enable"],defaultId:0,cancelId:0,
      message:c.provider === "google" ? "Włączyć automatyczne prywatne kopie zapisów, osiągnięć, zdjęć, nagrań i pamiątek na Google Drive? / Enable automatic private Google Drive backups?" : "Automatycznie kopiować wykryte zapisy gier? / Automatically back up detected saves?",
      detail:c.provider === "google" ? "Dotychczasowe wyłączenia zdjęć, nagrań i synchronizacji przed grą zostaną zachowane. / Existing opt-outs are preserved." : ""
    });
    if (answer.response !== 1) return c;
  } else backgroundController?.abort();
  const result = await save({...c,autoBackup:enabled,...(enabled && c.provider === "google" ? {syncBeforeLaunch:c.syncBeforeLaunch ?? true,backupScreenshots:c.backupScreenshots ?? true,backupRecordings:c.backupRecordings ?? true} : {})});
  if (enabled) { metadataDue = 0; wakeBackgroundSync(); }
  return result;
});
ipcMain.handle("krysta:cloud-auto-status", (_e,shop:GameShop,id:string) => autoResults.get(levelKeys.game(shop,id)) ?? null);
ipcMain.handle("krysta:cloud-indicator", async (_e,shop:GameShop,id:string) => {
  const c = await config();
  const provider = c.provider ?? "hydra";
  if (provider !== "google" && provider !== "synology")
    return {provider,state:"native" as const};
  const key = levelKeys.game(shop,id);
  if (!await selected(c,"backupSaves",key)) return {provider,state:"disabled" as const,reason:"selection"};
  let identity:string;
  try { identity = await directCloudIdentity(provider); }
  catch { return {provider,state:"unavailable" as const}; }
  if (locks.has(key) || launchSyncs.has(key)) return {provider,state:"syncing" as const};
  const issue = await cloudIssues.get(identity+":"+key+":Zapisy gry").catch(()=>undefined);
  if (issue) return {provider,state:"error" as const,reason:issue.reason};
  const job = await deferredGameBackups.get(key).catch(()=>undefined);
  let queued = !!job && c.autoBackup === true && job.identity === identity && job.provider === provider;
  if (!queued) for await (const item of pendingCloudSaves.values()) {
    if (item.shop===shop && item.id===id && item.provider===provider && item.identity===identity && (!item.automatic || c.autoBackup)) { queued=true; break; }
  }
  if (queued || isTrackedGameKeyRunning(key)) return {provider,state:"waiting" as const};
  if (!net.isOnline()) return {provider,state:"unavailable" as const};
  const confirmed=confirmedSaveSync.get(key);
  if (confirmed?.identity===identity) return {provider,state:"synced" as const,at:confirmed.at};
  if (!c.autoBackup && !c.syncBeforeLaunch) return {provider,state:"disabled" as const};
  return {provider,state:"waiting" as const};
});
// Hash only already indexed game photos, and reuse results while the file
// is unchanged. Never read the contents of recordings for gallery deduplication.
const galleryPhotoHashes = new Map<string,{size:number;mtimeMs:number;hash:string}>();
async function galleryPhotoFingerprint(file:string):Promise<string|undefined> {
  try {
    const st=await fs.lstat(file);
    if(!st.isFile()||st.isSymbolicLink()||st.size===0||st.size>40*1024**2)return undefined;
    const cached=galleryPhotoHashes.get(file);
    if(cached&&cached.size===st.size&&cached.mtimeMs===st.mtimeMs)return cached.hash;
    if(hasTrackedGamesRunning())return undefined;
    const hash=await fileHash(file);
    const after=await fs.lstat(file);
    if(!after.isFile()||after.isSymbolicLink()||after.size!==st.size||after.mtimeMs!==st.mtimeMs)return undefined;
    if(galleryPhotoHashes.size>=1024)galleryPhotoHashes.delete(galleryPhotoHashes.keys().next().value!);
    galleryPhotoHashes.set(file,{size:st.size,mtimeMs:st.mtimeMs,hash});
    return hash;
  }catch{return undefined;}
}
ipcMain.handle("krysta:game-media-status",async(_e,shop:GameShop,id:string)=>{
  const key=levelKeys.game(shop,id);
  const game=await gamesSublevel.get(key);
  const empty={state:"empty" as const,total:0,synced:0};
  if(!game||game.isDeleted)return {screenshots:empty,recordings:empty,clips:[]};
  const cfg=await config(),selection=await effectiveSelection(cfg,key),remoteKey=digest(shop+":"+id);
  const ownerId=HydraApi.getAuthContext()?.userId??null;
  const [shots,privateAssets,recordings]=await Promise.all([getLocalScreenshots(),PrivateAchievementCaptureStore.list(),recordingState()]);
  const otherAssets=ownerId?[...await LocalSouvenirAssetStore.list(),...await PendingGroupedSouvenirStore.list()].filter(x=>x.ownerId===ownerId):[];
  // Modern clips carry the exact game key. Only legacy clips need a title
  // collision check; stream the library instead of allocating every row.
  let uniqueTitle=false;
  const title=game.title.slice(0,300);
  if(recordings.clips.some(clip=>!clip.gameKey&&clip.game===title)){
    let matches=0;
    for await(const entry of gamesSublevel.values()){
      if(!entry.isDeleted&&entry.title.slice(0,300)===title&&++matches>1)break;
    }
    uniqueTitle=matches===1;
  }
  const clips=recordings.clips.filter(clip=>clip.gameKey?clip.gameKey===key:uniqueTitle&&clip.game===game.title.slice(0,300));
  const photos=new Map<string,{file:string;category:string;enabled:boolean}>();
  for(const shot of shots)if(shot.shop===shop&&shot.objectId===id)photos.set(shot.path,{file:shot.path,category:"Zrzuty ekranu",enabled:selection.backupScreenshots});
  for(const asset of [...privateAssets,...otherAssets])if(asset.gameKey===key) {
    const existing=photos.get(asset.screenshotPath);
    if(!existing?.enabled)photos.set(asset.screenshotPath,{file:asset.screenshotPath,category:"Osiągnięcia",enabled:selection.backupSouvenirs});
  }
  let identity:string|undefined;
  if(cfg.provider==="google"&&cfg.autoBackup)identity=await directCloudIdentity("google").catch(()=>undefined);
  async function summarize(files:{file:string;category:string;enabled:boolean}[],issueCategories:string[]){
    const active=files.filter(f=>f.enabled);
    if(!files.length)return empty;
    if(cfg.provider!=="google"||!cfg.autoBackup||!active.length)return {state:"disabled" as const,total:files.length,synced:0};
    if(!identity)return {state:"unavailable" as const,total:active.length,synced:0};
    let synced=0;
    for(const f of active){
      if(!f.file)continue;
      const receipt=await mediaReceipts.get(mediaReceiptKey(identity,remoteKey,f.category,f.file)).catch(()=>undefined);
      const stat=await fs.lstat(f.file).catch(()=>null);
      if(receipt&&stat?.isFile()&&!stat.isSymbolicLink()&&receipt.size===stat.size&&receipt.mtimeMs===stat.mtimeMs)synced++;
    }
    const issues=await Promise.all(issueCategories.map(category=>cloudIssues.get(identity+":global:"+category).catch(()=>undefined)));
    return {state:synced===active.length?"synced" as const:issues.some(Boolean)?"error" as const:!net.isOnline()?"unavailable" as const:mediaBusy?"syncing" as const:"waiting" as const,total:active.length,synced};
  }
  const result=await Promise.all([summarize([...photos.values()],["Zdjęcia i nagrania","Pamiątki"]),summarize(await Promise.all(clips.map(async clip=>({file:await recordingFilePath(clip.id).catch(()=>""),category:"Nagrania",enabled:selection.backupRecordings}))),["Zdjęcia i nagrania"])]);
  if((HydraApi.getAuthContext()?.userId??null)!==ownerId)return {screenshots:empty,recordings:empty,clips:[]};
  const fingerprints:Record<string,string>=Object.create(null);
  for(const photo of photos.values()){
    const hash=await galleryPhotoFingerprint(photo.file);
    if(hash)fingerprints[photo.file]=hash;
  }
  if((HydraApi.getAuthContext()?.userId??null)!==ownerId)return {screenshots:empty,recordings:empty,clips:[]};
  return {screenshots:result[0],recordings:result[1],clips,photoFingerprints:fingerprints};
});
ipcMain.handle("krysta:cloud-warning-status", async (_e,shop:GameShop,id:string) => {
  const c = await config();
  if (c.provider !== "google") return {provider:c.provider,enabled:false,achievementVerified:false,issues:[] as CloudIssue[]};
  if (!c.autoBackup) return {provider:c.provider,enabled:false,achievementVerified:false,issues:[] as CloudIssue[]};
  let identity:string;
  try { identity = await directCloudIdentity("google"); }
  catch { return {provider:"google",enabled:true,achievementVerified:false,issues:[{category:"Konto Google Drive",reason:"account",at:new Date().toISOString()}]}; }
  const key = levelKeys.game(shop,id);
  const issues:CloudIssue[] = [];
  const selection=await effectiveSelection(c,key);
  for (const category of ["Zapisy gry","Osiągnięcia"]) {
    if(category==="Zapisy gry" ? !selection.backupSaves : !selection.backupAchievements) continue;
    const issue = await cloudIssues.get(identity+":"+key+":"+category).catch(()=>undefined);
    if (issue) issues.push(issue);
  }
  for (const category of ["Biblioteka","Ustawienia","Zdjęcia i nagrania","Pamiątki"]) {
    if(category==="Pamiątki" && !selection.backupSouvenirs || category==="Zdjęcia i nagrania" && !selection.backupScreenshots && !selection.backupRecordings) continue;
    const issue = await cloudIssues.get(identity+":global:"+category).catch(()=>undefined);
    if (issue) issues.push(issue);
  }
  const unlocked = (AchievementMemoryStore.get(shop,id)?.unlockedAchievements ?? []).filter(a=>typeof a.name==="string" && Number.isFinite(a.unlockTime) && a.unlockTime>0).map(a=>({name:a.name,unlockTime:a.unlockTime,hardcoreUnlockTime:a.hardcoreUnlockTime}));
  const stored = await achievementBackupState.get("game-achievement-v2:"+identity+":"+digest(shop+":"+id)).catch(()=>undefined);
  return {provider:"google",enabled:true,achievementVerified:!!unlocked.length && stored===digest(JSON.stringify(unlocked)),issues};
});
onTrackedGamesRunningChange(() => {
  const now = new Set(gamesPlaytime.keys());
  if (hasTrackedGamesRunning()) {
    backgroundController?.abort(); savePreviewController?.abort();
    if(automaticCloudTimer)clearTimeout(automaticCloudTimer);
    automaticCloudTimer=undefined; automaticCloudWakeAt=0;
  }
  for (const key of now) { confirmedSaveSync.delete(key); savePreviews.delete(key); }
  const exited = [...previousRunning].filter(key=>!now.has(key));
  const started = [...now].filter(key=>!previousRunning.has(key));
  previousRunning = now;
  // Persist an intent at launch as well as exit; if Krysta is closed before
  // the game exits, the next idle startup can still capture its saves.
  const changed=[...new Set([...started,...exited])];
  if (changed.length && !shuttingDown) {
    enqueueChain = enqueueChain.then(()=>enqueueExitedGames(changed)).catch(error=>{ console.warn("[Krysta Cloud] Cannot persist game backup job",error); });
    if (!hasTrackedGamesRunning()) void enqueueChain.then(()=>scheduleBackgroundSync(2500));
  }
  // Emulator-only sessions and other tracked sessions may have no PC game key.
  if(!hasTrackedGamesRunning())scheduleBackgroundSync(2500);
});
// First idle pass, then schedule on demand and slow idle fallback.
scheduleBackgroundSync(CLOUD_QUEUE_INTERVAL);
app.once("before-quit",()=> {
  shuttingDown = true;
  backgroundController?.abort();
  savePreviewController?.abort();
  if(automaticCloudTimer)clearTimeout(automaticCloudTimer);
});

type Comparison = {
  state: "same" | "different" | "no-backup" | "unavailable";
  version?: string;
  createdAt?: string;
  localFiles: number;
  cloudFiles: number;
};
async function fileHash(file: string, signal?:AbortSignal, highWaterMark=64*1024) {
  signal?.throwIfAborted();
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file,{signal,highWaterMark})) { signal?.throwIfAborted(); h.update(chunk); }
  return h.digest("hex");
}
const comparablePath = (p: string) =>
  process.platform === "win32"
    ? path.normalize(stripWindowsSavePathPrefix(p)).toLowerCase()
    : path.normalize(p);
async function compareSaves(
  base: string,
  root: string,
  files: string[],
  signal?:AbortSignal
): Promise<Comparison> {
  await safeDirectory(root, base);
  // Only the newest eligible snapshot is needed; do not retain all manifests.
  let latest: {id:string;createdAt:string;dir:string;files:unknown[]}|undefined;
  let incomplete = false;
  for (const id of await fs.readdir(base)) {
    signal?.throwIfAborted();
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) continue;
    try {
      const dir = path.join(base, id);
      if ((await fs.realpath(dir)) !== dir) throw Error("Unsafe version");
      const mp = path.join(dir, "manifest.json"),
        s = await fs.lstat(mp);
      if (!s.isFile() || s.isSymbolicLink() || s.size > 8 * 1024 ** 2)
        throw Error("Invalid manifest");
      const m = JSON.parse(await fs.readFile(mp, "utf8"));
      if (
        m.id !== id ||
        !Array.isArray(m.files) ||
        !m.files.length ||
        m.files.length > 5000 ||
        typeof m.createdAt !== "string" ||
        !Number.isFinite(Date.parse(m.createdAt))
      )
        throw Error("Invalid version");
      if (m.kind !== "before-restore" && (!latest ||
          Date.parse(m.createdAt)>Date.parse(latest.createdAt) ||
          (Date.parse(m.createdAt)===Date.parse(latest.createdAt)&&id.localeCompare(latest.id)>0)))
        latest={id,createdAt:m.createdAt,dir,files:m.files};
    } catch {
      incomplete = true;
    }
  }
  const result: Comparison = {
    state: "unavailable",
    version: latest?.id,
    createdAt: latest?.createdAt,
    localFiles: files.length,
    cloudFiles: latest?.files.length ?? 0,
  };
  if (incomplete) return result;
  if (!latest) return { ...result, state: "no-backup" };
  if (!files.length) return result;
  const locals = new Map(files.map((p) => [comparablePath(p), p]));
  let same = locals.size === latest.files.length,
    total = 0;
  const seen = new Set<string>();
  try {
    for (const entry of latest.files) {
      signal?.throwIfAborted();
      const e = entry as { original?: unknown; name?: unknown; size?: unknown };
      if (
        !e ||
        typeof e.original !== "string" ||
        typeof e.name !== "string" ||
        !/^\d+$/.test(e.name) ||
        typeof e.size !== "number" ||
        !Number.isSafeInteger(e.size) ||
        e.size < 0
      )
        throw Error("Invalid entry");
      const key = comparablePath(e.original);
      if (seen.has(key)) throw Error("Duplicate destination");
      seen.add(key);
      const src = path.join(latest.dir, e.name),
        st = await fs.lstat(src);
      if (
        !st.isFile() ||
        st.isSymbolicLink() ||
        st.size !== e.size ||
        (await fs.realpath(src)) !== src
      )
        throw Error("Incomplete backup");
      total += st.size;
      if (total > 5 * 1024 ** 3) throw Error("Too large");
      const local = locals.get(key);
      if (!local) {
        same = false;
        continue;
      }
      const before = await fs.lstat(local);
      if (
        !before.isFile() ||
        before.isSymbolicLink() ||
        (await fs.realpath(local)) !== local
      )
        throw Error("Unsafe local file");
      if (
        before.size !== st.size ||
        (await fileHash(local,signal)) !== (await fileHash(src,signal))
      )
        same = false;
      const after = await fs.stat(local),
        remoteAfter = await fs.stat(src);
      if (
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        st.size !== remoteAfter.size ||
        st.mtimeMs !== remoteAfter.mtimeMs
      )
        throw Error("Files changed while comparing");
    }
  } catch {
    signal?.throwIfAborted();
    return result;
  }
  return { ...result, state: same ? "same" : "different" };
}
ipcMain.handle(
  "krysta:cloud-compare",
  async (_e, shop: GameShop, id: string) => {
    const { key, base, root, provider, identity, remoteKey } = await gameContext(shop, id);
    return locked(key, async () => {
      if (isTrackedGameKeyRunning(key))
        throw Error("Close the game before comparing saves");
      const files = await discover(shop, id);
      if (!provider || !identity) return compareSaves(base, root, files);
      try {
        const remote = (await listRemoteCloudSnapshots(provider, identity, remoteKey))[0];
        if (!remote) return {state:"no-backup",localFiles:files.length,cloudFiles:0};
        const result: Comparison = {state:"unavailable",version:remote.id,createdAt:remote.createdAt,localFiles:files.length,cloudFiles:remote.files.length};
        if (!files.length || isTrackedGameKeyRunning(key)) return result;
        await safeDirectory(root, base);
        const temp = path.join(base, ".compare-" + randomUUID());
        await fs.mkdir(temp);
        try {
          await downloadCloudSnapshot(provider, identity, remoteKey, remote.id, temp);
          const locals = new Map(files.map(p => [comparablePath(p),p]));
          let same = locals.size === remote.files.length;
          for (const entry of remote.files) {
            if (isTrackedGameKeyRunning(key)) return result;
            const target = locals.get(comparablePath(entry.original));
            if (!target) { same = false; continue; }
            const before = await fs.lstat(target);
            if (!before.isFile() || before.isSymbolicLink()) return result;
            if (before.size !== entry.size || await fileHash(target) !== await fileHash(path.join(temp,entry.name))) same = false;
            const after = await fs.lstat(target);
            if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) return result;
          }
          if (same) { confirmSaveSync(key,identity,remote.id); await clearCloudIssue(identity+":"+key,"Zapisy gry"); }
          else { confirmedSaveSync.delete(key); await reportCloudIssue(identity+":"+key,"Zapisy gry","SAVE_CONFLICT","Krysta Cloud"); }
          return {...result,state:same ? "same" : "different"};
        } finally { await fs.rm(temp,{recursive:true,force:true}); }
      } catch {
        return {state:"unavailable",localFiles:files.length,cloudFiles:0};
      }
    });
  }
);

// Private-provider adapter for Hydra's original Cloud Saves V2 renderer.
// It reads only this game's local paths and remote manifest metadata.
ipcMain.handle("krysta:cloud-hydra-overview",async(_e,shop:GameShop,id:string):Promise<{overview:CloudSaveOverview;details:CloudSaveV2FileDetails;remoteUnavailable:boolean}>=>{
  const c=await config();
  const key=await saveFolderGameKey(shop,id);
  const automatic=!!c.autoBackup&&await selected(c,"backupSaves",key);
  if(hasTrackedGamesRunning()||launchSyncs.size||savePreviewController||backgroundBusy||isGameBoostBackgroundSyncPaused())throw Error("KRYSTA_CLOUD_BUSY");
  const controller=new AbortController();
  savePreviewController=controller;
  const signal=controller.signal;
  try {
    return await locked(key,async()=>{
      const files=await discover(shop,id,signal);
      const localFiles:CloudSaveV2LocalFile[]=[];
      const makeIdentity=(file:string)=>({variantId:"default",rawPath:path.dirname(file),relativePath:path.basename(file)});
      for(const file of files){
        signal.throwIfAborted();
        const st=await fs.lstat(file);
        if(!st.isFile()||st.isSymbolicLink()||comparablePath(await fs.realpath(file))!==comparablePath(file))throw Error("Unsafe local save");
        localFiles.push({...makeIdentity(file),source:"local",absolutePath:file,sizeBytes:st.size,lastModifiedAt:st.mtime.toISOString(),userLabel:"Local"});
      }
      let remote:Awaited<ReturnType<typeof listRemoteCloudSnapshots>>[number]|undefined;
      let versionCount=0,remoteUnavailable=false,identity:string|undefined;
      try{
        const ctx=await gameContext(shop,id);
        if(!ctx.provider||!ctx.identity||!net.isOnline())throw Error("Cloud unavailable");
        identity=ctx.identity;
        const versions=await listRemoteCloudSnapshots(ctx.provider,identity,ctx.remoteKey);
        remote=versions[0];
        versionCount=versions.length;
      }catch{remoteUnavailable=true;}
      signal.throwIfAborted();
      const remoteFiles:CloudSaveV2RemoteFile[]=(remote?.files??[]).map(entry=>({...makeIdentity(entry.original),source:"remote",sizeBytes:entry.size,lastModifiedAt:null,userLabel:"Cloud"}));
      const localByPath=new Map(localFiles.map(file=>[comparablePath(file.absolutePath),file]));
      const comparisons:CloudSaveV2FileComparison[]=[];
      let allVerified=true,localNewer=false,remoteNewer=false;
      for(const [index,entry] of (remote?.files??[]).entries()){
        signal.throwIfAborted();
        const local=localByPath.get(comparablePath(entry.original))??null;
        const remoteFile=remoteFiles[index];
        let status:CloudSaveV2FileComparison["status"]="remote-only";
        if(local){
          localByPath.delete(comparablePath(entry.original));
          if(entry.sha256&&/^[a-f0-9]{64}$/.test(entry.sha256)){
            const before=await fs.lstat(local.absolutePath);
            const hash=await fileHash(local.absolutePath,signal);
            const after=await fs.lstat(local.absolutePath);
            if(before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ctimeMs!==after.ctimeMs)throw Error("Save changed during verification");
            status=hash===entry.sha256&&before.size===entry.size?"unchanged":"modified";
          }else{allVerified=false;status="modified";}
          if(status==="modified"){
            if(Date.parse(local.lastModifiedAt??"")>Date.parse(remote!.createdAt))localNewer=true;
            else remoteNewer=true;
          }
        }
        comparisons.push({...makeIdentity(entry.original),local,remote:remoteFile,status});
      }
      for(const local of localByPath.values())comparisons.push({...makeIdentity(local.absolutePath),local,remote:null,status:"local-only"});
      const localSize=localFiles.reduce((sum,file)=>sum+file.sizeBytes,0);
      const remoteSize=remoteFiles.reduce((sum,file)=>sum+file.sizeBytes,0);
      const updatedAt=localFiles.reduce<string|null>((latest,file)=>!latest||Date.parse(file.lastModifiedAt??"")>Date.parse(latest)?file.lastModifiedAt:latest,null);
      let state:CloudSaveState="untracked";
      let suggestedAction:CloudSaveOverview["suggestedAction"]="none";
      if(remoteUnavailable){state="partial";}
      else if(!remote){if(localFiles.length){state="local-ahead";suggestedAction="upload";}}
      else if(allVerified&&comparisons.every(file=>file.status==="unchanged")){
        state="synced";
        if(identity){confirmSaveSync(key,identity,remote.id);await clearCloudIssue(identity+":"+key,"Zapisy gry");}
      }else if(!localFiles.length){state="partial";}
      else if(allVerified&&comparisons.every(file=>file.local!==null)&&(localNewer||comparisons.some(file=>file.status==="local-only"))&&!remoteNewer){state="local-ahead";suggestedAction="upload";}
      else if(allVerified&&localFiles.length===remoteFiles.length&&comparisons.every(file=>file.local&&file.remote)&&remoteNewer&&!localNewer){state="remote-ahead";suggestedAction="restore";}
      else{state="conflict";suggestedAction="conflict";}
      const activeRemoteSnapshot=remote?{id:remote.id,version:versionCount,createdAt:remote.createdAt,updatedAt:remote.createdAt,fileCount:remoteFiles.length,totalSizeBytes:remoteSize,aggregateHash:""}:null;
      const overview:CloudSaveOverview={state,hasChanged:state!=="synced"&&state!=="untracked",activeRemoteSnapshot,
        localSnapshotSummary:{updatedAt,totalSizeBytes:localSize},isAutomaticSyncEnabled:automatic,suggestedAction,
        discoveredVariantCount:localFiles.length?1:0,unresolvedRemoteVariantCount:0,unconfiguredCustomPathCount:0,warnings:[]};
      const folder=await customSaveFolders.get(key);
      const details:CloudSaveV2FileDetails={state,local:{kind:"local",files:localFiles,fileCount:localFiles.length,totalSizeBytes:localSize},
        activeSnapshot:remote?{kind:"active-snapshot",snapshotId:remote.id,version:versionCount,updatedAt:remote.createdAt,files:remoteFiles,fileCount:remoteFiles.length,totalSizeBytes:remoteSize}:null,
        customPaths:folder?[{rawPath:"krysta-custom",path:folder,platform:process.platform==="win32"?"windows":process.platform==="darwin"?"mac":"linux",kind:"dir"}]:[],
        unresolvedCustomPaths:[],comparisons,variants:[],unresolvedRemoteVariantCount:0};
      return {overview,details,remoteUnavailable};
    });
  }finally{if(savePreviewController===controller)savePreviewController=undefined;}
});

ipcMain.handle(
  "krysta:cloud-sync-before-launch",
  async (_e, enabled: unknown) => {
    if (typeof enabled !== "boolean") throw Error("Invalid sync setting");
    const c = await config();
    if (enabled) {
      if (c.provider !== "google" && c.provider !== "synology")
        throw Error("Select a direct cloud provider");
      await directCloudIdentity(c.provider);
    }
    return save({ ...c, syncBeforeLaunch: enabled });
  }
);
const launchSyncs = new Set<string>();
export async function syncKrystaCloudBeforeLaunch(
  shop: GameShop,
  id: string
): Promise<boolean> {
  const c = await config();
  if (
    !await selected(c,"backupSaves",levelKeys.game(shop,id)) ||
    !(c.syncBeforeLaunch ?? c.autoBackup) ||
    (c.provider !== "google" && c.provider !== "synology") ||
    shop === "launchbox"
  )
    return true;
  const gameKey = levelKeys.game(shop, id);
  if (launchSyncs.has(gameKey)) return false;
  launchSyncs.add(gameKey);
  backgroundController?.abort();
  savePreviewController?.abort();
  try {
    const { key, base, root, provider, identity, remoteKey, game } =
      await gameContext(shop, id);
    if (!provider || !identity) return true;
    if (isTrackedGameKeyRunning(key)) return false;
    let firstBackupFiles:string[]|undefined;
    const latest = await locked(remoteKey, async () => {
      const histories = await relatedSaveContexts(shop, id);
      const versions = (await Promise.all(histories.map(async ctx => (await listRemoteCloudSnapshots(provider, identity, ctx.remoteKey)).map(remote => ({remote, remoteKey:ctx.remoteKey}))))).flat().sort((a,b)=>Date.parse(b.remote.createdAt)-Date.parse(a.remote.createdAt));
      const latestVersion = versions[0];
      const remote = latestVersion?.remote;
      const current = await discover(shop, id);
      if (!remote) {
        if(c.autoBackup&&current.length&&net.isOnline()&&!hasTrackedGamesRunning())firstBackupFiles=current;
        return null;
      }
      await safeDirectory(root, base);
      const dir = path.join(base, remote.id);
      if (!(await fs.lstat(dir).catch(() => null))) {
        const temp = path.join(base, ".pending-" + randomUUID());
        await fs.mkdir(temp);
        try {
          await downloadCloudSnapshot(
            provider,
            identity,
            latestVersion!.remoteKey,
            remote.id,
            temp
          );
          await fs.rename(temp, dir);
        } catch (e) {
          await fs.rm(temp, { recursive: true, force: true });
          throw e;
        }
      }
      if ((await fs.realpath(dir)) !== dir) throw Error("Unsafe snapshot");
      const mapping = mapRelocatedSaveFiles(remote.files.map(entry => entry.original), current, process.platform === "win32");
      let same = current.length === remote.files.length && !!mapping,
        canRestore = !!mapping;
      const completeLocalMapping=!!mapping&&remote.files.every(entry=>comparablePath(mapping.get(entry.original)??"")===comparablePath(entry.original));
      let localNewer=completeLocalMapping&&current.length>remote.files.length, cloudNewer=false;
      const remoteDate=Date.parse(remote.createdAt);
      for (const entry of remote.files) {
        const target = mapping?.get(entry.original);
        if (!target) {
          same = false;
          canRestore = false;
          continue;
        }
        const source = path.join(dir, entry.name),
          st = await fs.lstat(source);
        if (
          !st.isFile() ||
          st.isSymbolicLink() ||
          st.size !== entry.size ||
          (await fs.realpath(source)) !== source
        )
          throw Error("Incomplete snapshot");
        const localHash=await fileHash(target),sourceHash=await fileHash(source);
        if(entry.sha256 && sourceHash!==entry.sha256)throw Error("KRYSTA_INTEGRITY: Uszkodzona kopia zapisu");
        if(localHash!==sourceHash){
          same=false;
          const modified=(await fs.stat(target)).mtimeMs;
          if(Number.isFinite(remoteDate)&&modified>remoteDate)localNewer=true;else cloudNewer=true;
        }
      }
      if (same) { confirmSaveSync(key,identity,remote.id); await clearCloudIssue(identity+":"+key,"Zapisy gry"); }
      else confirmedSaveSync.delete(key);
      return same ? null : { remote, canRestore, remoteKey:latestVersion!.remoteKey, title: game.title, localNewer, cloudNewer, complete:completeLocalMapping&&current.length>=remote.files.length };
    });
    if (!latest) {
      if(firstBackupFiles?.length){
        // Existing staged uploads retain their normal retry path; never fork them.
        let pending=false;
        for await(const item of pendingCloudSaves.values()){
          if(item.shop===shop&&item.id===id&&item.identity===identity&&item.provider===provider){pending=true;break;}
        }
        if(!pending)await backupGame(shop,id,true,c,false,undefined,firstBackupFiles);
      }
      return true;
    }
    // Never block a game on a routine sync dialog. Prefer an independently
    // verified newer cloud version; retain the local version when uncertain.
    if(latest.canRestore && !latest.localNewer && await restoreGame(shop,id,latest.remote.id,{provider,identity,remoteKey:latest.remoteKey}))return true;
    if(latest.complete&&latest.localNewer&&!latest.cloudNewer&&latest.remoteKey===remoteKey){
      // A newer local save remains authoritative on this PC. Exit backup
      // still verifies that the remote version has not changed in the meantime.
      await clearCloudIssue(identity+":"+key,"Zapisy gry").catch(()=>{});
      return true;
    }
    await reportCloudIssue(identity+":"+key,"Zapisy gry","SAVE_CONFLICT: Nie można bezpiecznie automatycznie połączyć zapisów. Obie wersje zachowano.",latest.title).catch(()=>{});
    return true;
  } catch(error) {
    // Network/scanner failure must not stop play or overwrite either copy.
    console.warn("[Krysta Cloud] Pre-launch synchronization deferred",error);
    const identity=await directCloudIdentity(c.provider as "google"|"synology").catch(()=>undefined);
    if(identity&&net.isOnline())await reportCloudIssue(identity+":"+gameKey,"Zapisy gry",error,"Krysta Cloud").catch(()=>{});
    return true;
  } finally {
    launchSyncs.delete(gameKey);
    scheduleBackgroundSync(CLOUD_QUEUE_INTERVAL);
  }
}
