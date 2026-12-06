import { HydraApi } from "@main/services/hydra-api";
import {
  readKrystaSettings,
  writeKrystaSettings,
} from "@main/services/krysta-settings-recovery";
import { app, dialog, ipcMain, shell, net } from "electron";
import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { db, gamesSublevel, levelKeys } from "@main/level";
import { publishKrystaNotification } from "@main/services/notifications/krysta-notifications";
import { getCloudSaveGameContext } from "@main/services/cloud-save/cloud-save-game-context";
import { buildLocalGameSnapshotContext } from "@main/services/cloud-save/build-local-game-snapshot";
import { canonicalHydraSaveSource, nativePathKey, normalizeNativePath } from "@main/services/cloud-save/krysta-native-path";
import { buildPrivateNativeEnvelope, readPrivateNativeEnvelope, planPrivateNativePreLaunch } from "@main/services/cloud-save/krysta-native-snapshot-transport";
import { cloudSaveFileKey } from "@main/services/cloud-save/cloud-save-contract";
import { buildCloudSaveAggregateHash } from "@main/services/cloud-save/snapshot-aggregate-hash";
import { resolveRestoreManifestTargets } from "@main/services/cloud-save/resolve-remote-snapshot-targets";
import { replaceRestoreTargets } from "@main/services/cloud-save/replace-restore-targets";
import type { LocalGameSnapshotContext, CloudSaveSyncAnchor } from "@types";
import { assertEmulatorDiscIdentity } from "@main/services/cloud-save/emulator-disc-identity.js";
import { isKrystaSaveCandidate, mapRelocatedSaveFiles, compareSaveFormats } from "@main/services/cloud-save/krysta-save-discovery";
import { discoverExtraSaveLocations } from "@main/services/cloud-save/krysta-extra-save-locations";
import { waitForGameBoostBackgroundSync, isGameBoostBackgroundSyncPaused } from "@main/services/game-boost-background-sync";
import {
  gamesPlaytime,
  getTrackedGameKeys,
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
  verifyRemoteCloudSnapshot,
  type VerifiedCacheEntry,
} from "./krysta-cloud-accounts";
import { AchievementMemoryStore } from "@main/services/achievements/achievement-memory-store";
import { LocalSouvenirAssetStore, PendingGroupedSouvenirStore, PrivateAchievementCaptureStore } from "@main/services/achievements/grouped-souvenir-store";
import type { GameShop } from "@types";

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
type Entry = { id: string; createdAt: string; files: number; sizeBytes?:number; kind?: string; deviceId?: string; location?: "local" | "cloud" | "both" };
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
  initialScanScope=undefined;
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
  if(kind==="backupSaves") await invalidateSaveSync(key);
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
type SavePreview = {count:number;files:string[];at:number;details?:{absolutePath:string;sizeBytes:number;lastModifiedAt:string}[]};
const savePreviews = new Map<string,SavePreview>();
const storedSavePreviews = db.sublevel<string,SavePreview>("krysta-save-preview-v1",{valueEncoding:"json"});
const previewRequests = new Map<string,Promise<{folder:string|null;count:number;files:string[]}>>();
let savePreviewController:AbortController|undefined;
async function discover(shop: GameShop, id: string, signal?: AbortSignal, onSnapshot?: (snapshot: LocalGameSnapshotContext) => void) {
  const files = await discoverLocalFiles(shop,id,signal,onSnapshot);
  signal?.throwIfAborted();
  const key = levelKeys.game(shop,id);
  if (savePreviews.size >= 1000 && !savePreviews.has(key)) {
    const oldest = savePreviews.keys().next().value;
    if (oldest !== undefined) savePreviews.delete(oldest);
  }
  const visible=files.slice(0,100);
  const details:NonNullable<SavePreview["details"]>=[];
  for(let offset=0;offset<visible.length;offset+=16){
    signal?.throwIfAborted();
    const batch=await Promise.all(visible.slice(offset,offset+16).map(async absolutePath=>{
      const st=await fs.lstat(absolutePath);
      if(!st.isFile()||st.isSymbolicLink())throw Error("Save file changed during preview");
      return {absolutePath,sizeBytes:st.size,lastModifiedAt:st.mtime.toISOString()};
    }));
    details.push(...batch);
  }
  const preview={count:files.length,files:visible,details,at:Date.now()};
  savePreviews.set(key,preview);
  await storedSavePreviews.put(key,preview).catch(()=>{});
  return files;
}
async function discoverLocalFiles(shop: GameShop, id: string, signal?: AbortSignal, onSnapshot?: (snapshot: LocalGameSnapshotContext) => void) {
  signal?.throwIfAborted();
  const context = await getCloudSaveGameContext(id, shop);
  if (!context.game || context.game.isDeleted) return [];
  const custom = await customSaveFolders.get(levelKeys.game(shop, id));
  // Keep the existing explicit Krysta location authoritative for old backups.
  if (custom) return scanCustomSaveFolder(custom, signal);

  // The same native pipeline as Hydra Cloud, including resolved environments,
  // emulator providers, custom bindings, coverage and persistent hash cache.
  // No second manifest scanner or broad profile-directory crawl.
  const identity = await assertEmulatorDiscIdentity(context.game);
  const snapshot = await buildLocalGameSnapshotContext(id, shop, context, {
    // Private cloud has its own manually selected folder and does not depend on a Hydra account.
    customPathBindings: { ready: [], unresolved: [] },
    savedataTitleIds: identity?.savedataTitleIds,
  });
  if (snapshot.sourceFiles.length > 5000) throw Error("Too many detected save files");
  signal?.throwIfAborted();
  const paths = new Map<string, string>();
  const canonicalSources: LocalGameSnapshotContext["sourceFiles"] = [];
  // Keep the native Hydra result and verify it with bounded parallel I/O,
  // rather than waiting on three sequential filesystem calls for each file.
  for (let offset=0;offset<snapshot.sourceFiles.length;offset+=16) {
    signal?.throwIfAborted();
    const batch=await Promise.all(snapshot.sourceFiles.slice(offset,offset+16).map(async source=>({
      ...source, absolutePath:await canonicalHydraSaveSource(source.absolutePath,source.localBindings.concretePath),
    })));
    for(const source of batch){
      canonicalSources.push(source);
      paths.set(comparablePath(source.absolutePath),source.absolutePath);
    }
  }
  const nativeCount=paths.size;
  if(process.platform==="win32" && shop!=="launchbox"){
    const extras=await discoverExtraSaveLocations({
      title:context.game.title,
      executablePath:context.game.executablePath,
      documentsDir:app.getPath("documents"),
      localAppDataDir:process.env.LOCALAPPDATA,
      localLowAppDataDir:path.join(app.getPath("home"),"AppData","LocalLow"),
      roamingAppDataDir:app.getPath("appData"),
      homeDir:app.getPath("home"),
      excludedRoots:[app.getPath("home"),app.getPath("documents"),app.getPath("appData"),app.getPath("userData"),app.getPath("desktop"),app.getPath("downloads"),process.env.LOCALAPPDATA??"",process.env.ProgramFiles??"",process.env["ProgramFiles(x86)"]??"",process.env.SystemRoot??""],
    },signal);
    for(const file of extras)paths.set(comparablePath(file),file);
  }
  if(paths.size>5000)throw Error("Too many detected save files");
  // Preserve native manifests when they describe the complete set. Otherwise
  // use the verified local-path snapshot rather than silently dropping extras.
  if(paths.size===nativeCount)onSnapshot?.({...snapshot, sourceFiles:canonicalSources});
  return [...paths.values()].sort();
}
// Persist verified receipts immediately, never merely a staged/offline upload.
type SaveSyncReceipt = {identity:string;version:string;at:string};
const confirmedSaveSync = new Map<string,SaveSyncReceipt>();
const savedSyncReceipts = db.sublevel<string,SaveSyncReceipt>("krysta-save-sync-receipts-v1",{valueEncoding:"json"});
const privateSyncHeads = db.sublevel<string, string>("krysta-native-sync-head-v1", {valueEncoding:"json"});
const privateSyncHeadKey = (key: string, identity: string) => JSON.stringify([identity,key]);
const receiptWrites = new Map<string,Promise<void>>();
function writeReceipt(key:string,write:()=>Promise<unknown>) {
  const operation = (receiptWrites.get(key) ?? Promise.resolve()).catch(()=>{}).then(async()=>{await write();});
  receiptWrites.set(key,operation);
  const clear=()=>{if(receiptWrites.get(key)===operation)receiptWrites.delete(key);};
  void operation.then(clear,clear);
  return operation.catch(error=>console.warn("[Krysta Cloud] Cannot persist save sync status",error));
}
async function confirmSaveSync(key:string,identity:string,version:string) {
  if(isTrackedGameKeyRunning(key))return;
  const receipt={identity,version,at:new Date().toISOString()};
  confirmedSaveSync.set(key,receipt);
  await writeReceipt(key,()=>savedSyncReceipts.put(key,receipt));
}
function invalidateSaveSync(key:string) {
  confirmedSaveSync.delete(key);
  return writeReceipt(key,()=>savedSyncReceipts.del(key));
}
async function clearSaveSyncReceipts() {
  confirmedSaveSync.clear();
  await Promise.allSettled([...receiptWrites.values()]);
  await savedSyncReceipts.clear();
}
async function lastSaveSyncReceipt(key:string,identity:string) {
  await receiptWrites.get(key)?.catch(()=>{});
  const receipt=await savedSyncReceipts.get(key).catch(()=>undefined);
  return receipt?.identity===identity && Number.isFinite(Date.parse(receipt.at)) ? receipt : undefined;
}
async function rememberPrivateSyncHead(key: string, identity: string, version: string) {
  await privateSyncHeads.put(privateSyncHeadKey(key,identity),version);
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
  return {folder:await customSaveFolders.get(key)??null,preview:savePreviews.get(key)??await storedSavePreviews.get(key).catch(()=>undefined)??null};
});
ipcMain.handle("krysta:save-folder-scan",async(_e,shop:GameShop,id:string)=>{
  const key=await saveFolderGameKey(shop,id);
  const existing=previewRequests.get(key);
  if(existing)return existing;
  if(hasTrackedGamesRunning())throw Error("Close the game before scanning saves");
  if(savePreviewController || isGameBoostBackgroundSyncPaused() || launchSyncs.size)throw Error("KRYSTA_CLOUD_BUSY");
  const controller=new AbortController();
  savePreviewController=controller;
  const work=(async()=>{
    try {
      // Never interrupt a save upload just to refresh the read-only preview.
      // A busy preview uses its cached paths and retries later.
      const deadline=Date.now()+10000;
      while(backgroundBusy){
        controller.signal.throwIfAborted();
        if(Date.now()>=deadline)throw Error("KRYSTA_CLOUD_BUSY");
        await new Promise<void>(resolve=>setTimeout(resolve,100));
      }
      const context=await gameContext(shop,id).catch(()=>null);
      if(context&&locks.has(context.remoteKey))throw Error("KRYSTA_CLOUD_BUSY");
      return await locked(key,async()=>{
        const folder=await customSaveFolders.get(key)??null;
        const files=await discover(shop,id,controller.signal);
        return {folder,count:files.length,files:files.slice(0,100),details:savePreviews.get(key)?.details,at:savePreviews.get(key)?.at};
      });
    } finally { if(savePreviewController===controller)savePreviewController=undefined; }
  })();
  previewRequests.set(key,work);
  try{return await work;}finally{if(previewRequests.get(key)===work)previewRequests.delete(key);}
});
ipcMain.handle("krysta:save-folder-open",async(_e,shop:GameShop,id:string,folder:unknown)=>{
  const key=await saveFolderGameKey(shop,id);
  if(typeof folder!=="string"||!path.isAbsolute(folder))return false;
  const preview=savePreviews.get(key)??await storedSavePreviews.get(key).catch(()=>undefined);
  if(!preview?.files.some(file=>comparablePath(path.dirname(file))===comparablePath(folder)))return false;
  const info=await fs.lstat(folder).catch(()=>null);
  if(!info?.isDirectory()||info.isSymbolicLink()||comparablePath(await fs.realpath(folder))!==comparablePath(folder))return false;
  return !(await shell.openPath(folder));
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
    await invalidateSaveSync(key);
    savePreviews.delete(key);
    await storedSavePreviews.del(key).catch(()=>{});
    initialScanScope=undefined;
    syncSelectionChanged();
    // Recheck just this game when the private cloud is enabled.
    await enqueueExitedGames([key]).catch(()=>{});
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
  await clearSaveSyncReceipts();
  initialScanScope = undefined;
  metadataDue = 0;
  return save({ provider: p, autoBackup: false });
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
    else { if (existing.location !== e.location) existing.location = "both"; if(e.sizeBytes!==undefined)existing.sizeBytes=e.sizeBytes; }
  };
  for (const local of await relatedSaveContexts(shop, id, true))
    for (const e of await localEntries(local.base, local.root)) merge(e);
  try {
    for (const { base, root, provider, identity, remoteKey } of await relatedSaveContexts(shop, id)) {
      for (const e of await localEntries(base, root)) merge(e);
      if (provider) {
        const remote = await listRemoteCloudSnapshots(provider, identity!, remoteKey);
        for (const m of remote) merge({
          id: m.id, createdAt: m.createdAt, files: m.files.length, sizeBytes:m.files.reduce((sum,file)=>sum+file.size,0),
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
// Only app-owned direct-cloud staging folders are eligible for removal.
// Never follow paths from a save manifest to delete original game data.
const cacheUuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
type DirectCacheContext = {root:string; base:string; provider:"google"|"synology"; identity:string; remoteKey:string};
async function readDirectCacheSnapshot(ctx: DirectCacheContext, version: string): Promise<VerifiedCacheEntry[] | null> {
  if (!cacheUuid.test(version) || !/^[a-f0-9]{64}$/.test(ctx.identity) || !/^[a-f0-9]{64}$/.test(ctx.remoteKey)) return null;
  const userData = await fs.realpath(app.getPath("userData"));
  const expectedRoot = path.join(userData,"krysta-direct-cache",ctx.provider,ctx.identity);
  if (ctx.root !== expectedRoot || ctx.base !== path.join(expectedRoot,"Krysta Cloud",ctx.remoteKey)) return null;
  const dir = path.join(ctx.base,version);
  for (const folder of [ctx.root,ctx.base,dir]) {
    const stat = await fs.lstat(folder);
    if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(folder) !== folder) return null;
  }
  const manifestPath = path.join(dir,"manifest.json");
  const st = await fs.lstat(manifestPath);
  if (!st.isFile() || st.isSymbolicLink() || st.size > 8*1024**2) return null;
  const m = JSON.parse(await fs.readFile(manifestPath,"utf8"));
  if (m.id !== version || !Array.isArray(m.files) || !m.files.length || m.files.length > 5000) return null;
  const names = new Set<string>(["manifest.json"]);
  const entries: VerifiedCacheEntry[] = [];
  for (const f of m.files) {
    if (hasTrackedGamesRunning() || isGameBoostBackgroundSyncPaused()) return null;
    if (!f || typeof f.name !== "string" || !/^\d+$/.test(f.name) || names.has(f.name) ||
        typeof f.original !== "string" || !Number.isSafeInteger(f.size) || f.size < 0 ||
        typeof f.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(f.sha256)) return null;
    const file = path.join(dir,f.name);
    const before = await fs.lstat(file);
    if (!before.isFile() || before.isSymbolicLink() || before.size !== f.size || await fs.realpath(file) !== file ||
        await fileHash(file) !== f.sha256) return null;
    const after = await fs.lstat(file);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino) return null;
    names.add(f.name);
    entries.push({name:f.name,original:f.original,size:f.size,sha256:f.sha256});
  }
  const actual = await fs.readdir(dir);
  if (actual.length !== names.size || actual.some(name=>!names.has(name))) return null;
  return entries;
}
function sameCacheEntries(a: readonly VerifiedCacheEntry[], b: readonly VerifiedCacheEntry[]) {
  const other = new Map(b.map(f=>[f.name,f]));
  return a.length === b.length && other.size === b.length && a.every(f=>{
    const match=other.get(f.name);
    return !!match && match.original===f.original && match.size===f.size && match.sha256===f.sha256;
  });
}
async function removeConfirmedCloudCache(ctx: DirectCacheContext, version:string, expected:readonly VerifiedCacheEntry[]) {
  try {
    if (hasTrackedGamesRunning() || isGameBoostBackgroundSyncPaused()) return;
    for await (const pending of pendingCloudSaves.values()) {
      if (pending.provider===ctx.provider && pending.identity===ctx.identity && pending.version===version) return;
    }
    const entries = await readDirectCacheSnapshot(ctx,version);
    if (!entries || !sameCacheEntries(entries,expected) || hasTrackedGamesRunning() || isGameBoostBackgroundSyncPaused() ||
        await directCloudIdentity(ctx.provider)!==ctx.identity) return;
    const remote = (await listRemoteCloudSnapshots(ctx.provider,ctx.identity,ctx.remoteKey)).find(m=>m.id===version);
    if (!remote || !sameCacheEntries(entries,remote.files.flatMap(f=>f.sha256?[{name:f.name,original:f.original,size:f.size,sha256:f.sha256}]:[])) ||
        hasTrackedGamesRunning() || isGameBoostBackgroundSyncPaused()) return;
    await fs.rm(path.join(ctx.base,version),{recursive:true,force:true});
  } catch (error) {
    console.warn("[Krysta Cloud] Verified cache cleanup deferred",error);
  }
}

// Migrate old direct-cloud caches gradually, never while a game is running.
// Unknown/unique historical backups and pending uploads remain recoverable.
let cleanupScope = "";
let cleanupBusy = false;
const checkedCacheFolders = new Map<string,number>();
async function cleanupHistoricalCloudCache() {
  if (cleanupBusy || !net.isOnline() || hasTrackedGamesRunning() || isGameBoostBackgroundSyncPaused() || launchSyncs.size) return;
  cleanupBusy = true;
  try {
    const c = await config();
    if (c.provider!=="google" && c.provider!=="synology") return;
    const provider = c.provider;
    const identity = await directCloudIdentity(provider);
    if (!/^[a-f0-9]{64}$/.test(identity)) return;
    const scope = provider+":"+identity;
    if (cleanupScope!==scope) {cleanupScope=scope;checkedCacheFolders.clear();}
    const root = path.join(await fs.realpath(app.getPath("userData")),"krysta-direct-cache",provider,identity);
    const parent=path.join(root,"Krysta Cloud");
    if (await fs.realpath(parent).catch(()=>null)!==parent) return;
    const folders = await fs.readdir(parent);
    const remoteKey=folders.find(name=>/^[a-f0-9]{64}$/.test(name)&&(checkedCacheFolders.get(name)??0)<=Date.now()&&!locks.has(name));
    if (!remoteKey) return;
    const base=path.join(parent,remoteKey);
    await locked(remoteKey,async()=>{
      if (await fs.realpath(base).catch(()=>null)!==base) return;
      const ctx:DirectCacheContext={root,base,provider,identity,remoteKey};
      const names=(await fs.readdir(base)).filter(name=>cacheUuid.test(name));
      if (names.length) {
        const remote=await listRemoteCloudSnapshots(provider,identity,remoteKey);
        for (const name of names) {
          if (hasTrackedGamesRunning() || isGameBoostBackgroundSyncPaused() || launchSyncs.size || !net.isOnline()) return;
          if (!remote.some(m=>m.id===name)) continue;
          let pending=false;
          for await (const item of pendingCloudSaves.values()) {
            if (item.provider===provider && item.identity===identity && item.version===name) {pending=true;break;}
          }
          if (pending) continue;
          const entries=await readDirectCacheSnapshot(ctx,name).catch(()=>null);
          if (!entries) continue;
          if (await verifyRemoteCloudSnapshot(provider,identity,remoteKey,name,entries,()=>hasTrackedGamesRunning()||isGameBoostBackgroundSyncPaused()||launchSyncs.size>0))
            await removeConfirmedCloudCache(ctx,name,entries);
        }
      }
      checkedCacheFolders.set(remoteKey,Date.now()+6*60*60_000);
    });
  } catch (error) {
    console.warn("[Krysta Cloud] Historical cache cleanup deferred",error);
  } finally {cleanupBusy=false;}
}
let pendingCloudBusy = false;
async function flushPendingCloudSaves() {
  if (pendingCloudBusy || !net.isOnline() || hasTrackedGamesRunning() || isGameBoostBackgroundSyncPaused()) return;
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
          const cacheCtx:DirectCacheContext={root:ctx.root,base:ctx.base,provider:item.provider,identity:item.identity,remoteKey:ctx.remoteKey};
          if (remote.some(m=>m.id===item.version)) {
            const entries=await readDirectCacheSnapshot(cacheCtx,item.version);
            if (entries && await verifyRemoteCloudSnapshot(item.provider,item.identity,ctx.remoteKey,item.version,entries,()=>hasTrackedGamesRunning()||isGameBoostBackgroundSyncPaused())) {
              if (remote[0]?.id===item.version) {
                await rememberPrivateSyncHead(ctx.key,item.identity,item.version).catch(error=>console.warn("[Krysta Cloud] Cannot store sync head",error));
                await confirmSaveSync(ctx.key,item.identity,item.version);
              }
              await clearCloudIssue(item.identity+":"+ctx.key,"Zapisy gry");
              await pendingCloudSaves.del(queueKey);
              await removeConfirmedCloudCache(cacheCtx,item.version,entries);
              return;
            }
            if (item.provider!=="google") throw Error("KRYSTA_INTEGRITY: Remote snapshot not verified");
          }
          if (item.provider !== "google" && (remote[0]?.id ?? null) !== item.expectedRemote && remote[0]?.id !== item.version) {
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
          // Google conflicts prefer current local files, never a stale offline snapshot.
          if(item.provider==="google"){
            const live=await discover(item.shop,item.id);
            const livePaths=new Map(live.map(file=>[comparablePath(file),file]));
            let currentCopy=livePaths.size===m.files.length;
            for(const entry of m.files){
              const file=typeof entry.original==="string"?livePaths.get(comparablePath(entry.original)):undefined;
              if(!file||typeof entry.sha256!=="string"||await fileHash(file)!==entry.sha256){currentCopy=false;break;}
            }
            if(hasTrackedGamesRunning())return;
            if(!currentCopy){
              // Keep the staged backup on disk; the next job captures current saves.
              await pendingCloudSaves.del(queueKey);
              await enqueueExitedGames([ctx.key]);
              return;
            }
          }
          const latest = await config();
          if (hasTrackedGamesRunning() || latest.provider!==item.provider || (item.automatic && (!latest.autoBackup || !await selected(latest,"backupSaves",ctx.key)))) return;
          await uploadCloudSnapshot(item.provider,item.identity,ctx.remoteKey,item.version,dir,names, () => hasTrackedGamesRunning() || isGameBoostBackgroundSyncPaused(),ctx.game.title);
          await rememberPrivateSyncHead(ctx.key,item.identity,item.version).catch(error=>console.warn("[Krysta Cloud] Cannot store sync head",error));
          await confirmSaveSync(ctx.key,item.identity,item.version);
          await clearCloudIssue(item.identity+":"+ctx.key,"Zapisy gry");
          await pendingCloudSaves.del(queueKey);
          await removeConfirmedCloudCache(cacheCtx,item.version,m.files);
        });
      } catch (error) {
        if (!hasTrackedGamesRunning() && net.isOnline()) await reportCloudIssue(item.identity+":"+levelKeys.game(item.shop,item.id),"Zapisy gry",error,"Krysta Cloud").catch(()=>{});
        const attempts = (item.attempts ?? 0)+1;
        await pendingCloudSaves.put(queueKey,{...item,attempts,nextAttemptAt:Date.now()+Math.min(3600_000,60_000*2**Math.min(attempts,6))}).catch(()=>{});
      }
    }
  } finally { pendingCloudBusy = false; }
}
const pendingCloudTimer = setInterval(() => {
  void flushPendingCloudSaves().then(()=>cleanupHistoricalCloudCache()).catch(()=>{});
},60_000);
pendingCloudTimer.unref();
app.once("before-quit",()=>clearInterval(pendingCloudTimer));

async function backupGame(
  shop: GameShop,
  id: string,
  automatic = false,
  expected?: Config,
  beforeUpdate = false,
  signal?: AbortSignal
) {
  const { key, game, base, root, provider, identity, remoteKey } =
    await gameContext(shop, id, beforeUpdate);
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
    if (automatic && hasTrackedGamesRunning()) throw Error("KRYSTA_CLOUD_PAUSED");
    let nativeSnapshot: LocalGameSnapshotContext | undefined;
    const files = await discover(shop, id, signal, snapshot => { nativeSnapshot = snapshot; });
    if (signal?.aborted || (automatic && hasTrackedGamesRunning())) throw Error("KRYSTA_CLOUD_PAUSED");
    if (!files.length) {
      throw Error(
        "KRYSTA_NO_SAVE_FILES: Hydra Cloud nie wykryła plików zapisów / No save files detected"
      );
    }
    if (files.length > 5000) throw Error("Too many save files");
    if (files.some((p) => within(root, p)))
      throw Error("Save files overlap cloud folder");
    // For online Drive, check the authoritative manifest first. A matching
    // remote snapshot does not need another full read of the staged local copy.
    const deferLocalComparison = !beforeUpdate && provider === "google" && net.isOnline();
    let comparison: Comparison = beforeUpdate || deferLocalComparison
      ? { state: "no-backup", version: undefined, localFiles: files.length, cloudFiles: 0 }
      : await compareSaves(base, root, files);
    // A smaller detected save set can indicate accidental deletion or a failed scan.
    // Never promote it automatically; keep all previous snapshots untouched.
    if (automatic && "cloudFiles" in comparison && typeof comparison.cloudFiles === "number" && comparison.cloudFiles > files.length)
      throw Error("SAVE_CONFLICT: Wykryto mniej plików zapisów niż w poprzedniej kopii. Sprawdź historię w menu Chmura.");
    if (automatic && comparison.state === "same" && !provider) return false;
    if (provider && (automatic || provider==="google") && net.isOnline()) {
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
      const head = remote[0];
      const local = nativeSnapshot as LocalGameSnapshotContext | undefined;
      if (head?.native && local) {
        const { manifest } = readPrivateNativeEnvelope(head.native,head.id,shop,id,head.files);
        const baseId = await privateSyncHeads.get(privateSyncHeadKey(key,identity!));
        const baseRemote = remote.find(item => item.id === baseId);
        let anchor: CloudSaveSyncAnchor | null = null;
        if (baseRemote?.native) {
          const baseManifest = readPrivateNativeEnvelope(baseRemote.native,baseRemote.id,shop,id,baseRemote.files).manifest;
          anchor = {
            schemaVersion: 4, environmentId: local.environmentId, baseSnapshotId: baseRemote.id,
            baseVersion: 1, baseAggregateHash: buildCloudSaveAggregateHash({variants:baseManifest.variants, files:baseManifest.files}),
            entries: baseManifest.files.map(file => ({variantId:file.variantId,rawPath:file.rawPath,relativePath:file.relativePath,hash:file.hash,sizeBytes:file.sizeBytes,...(file.stateMetadata ? {stateMetadata:file.stateMetadata} : {})})),
            unresolvedRemoteEntryIds: [], updatedAt: baseRemote.createdAt,
          };
        }
        const decision = planPrivateNativePreLaunch(local,manifest,anchor);
        if (decision === "same") {
          await rememberPrivateSyncHead(key,identity!,head.id).catch(error=>console.warn("[Krysta Cloud] Cannot store sync head",error));
          await confirmSaveSync(key,identity!,head.id);
          await clearCloudIssue(identity!+":"+key,"Zapisy gry");
          return false;
        }
        if (provider !== "google" && (decision !== "local-ahead" || baseId !== head.id))
          throw Error("SAVE_CONFLICT: Lokalne i zdalne zapisy wymagają uzgodnienia. Poprzednie kopie zachowano.");
        // The verified common head authorizes a new local-only version even
        // when its cached absolute paths originated on another PC.
        comparison = {...comparison, state:"different", version:head.id};
      }
      if (head && head.files.length > files.length)
        throw Error("SAVE_CONFLICT: Brakuje lokalnych plików zapisów. Poprzednia kopia w chmurze została zachowana.");
      // Remote manifests with SHA-256 values avoid a new
      // upload when the verified current files match the remote manifest.
      if (head && await compareManifestHashes(files, head.files, key, signal) === true) {
        await rememberPrivateSyncHead(key,identity!,head.id).catch(()=>{});
        await confirmSaveSync(key,identity!,head.id);
        await clearCloudIssue(identity!+":"+key,"Zapisy gry");
        return false;
      }
      if (comparison.state === "same" && remote[0] && remote[0].id === comparison.version) {
        await rememberPrivateSyncHead(key,identity!,remote[0].id).catch(error=>console.warn("[Krysta Cloud] Cannot store sync head",error));
        await confirmSaveSync(key,identity!,remote[0].id);
        await clearCloudIssue(identity!+":"+key,"Zapisy gry");
        return false;
      }
      // A remote version unknown to this PC must not become superseded
      // by an automatic upload from an older local installation.
      if (provider !== "google" && remote.length && remote[0]?.id !== comparison.version && await privateSyncHeads.get(privateSyncHeadKey(key,identity!)) !== remote[0]?.id)
        throw Error("SAVE_CONFLICT: Wykryto kopię z innego komputera. Wybierz wersję w menu Chmura.");

    }
    if (deferLocalComparison) {
      const localComparison = await compareSaves(base, root, files);
      if (automatic && localComparison.cloudFiles > files.length)
        throw Error("SAVE_CONFLICT: Wykryto mniej plików zapisów niż w poprzedniej kopii. Sprawdź historię w menu Chmura.");
      comparison = { ...localComparison, version: comparison.version ?? localComparison.version };
    }
    if (
      automatic &&
      !provider &&
      (comparison.state === "different" || comparison.state === "unavailable")
    )
      throw Error(
        "SAVE_CONFLICT: Local and cloud saves differ or cannot be verified. Open Cloud saves to choose a version."
      );
    if (!automatic && !beforeUpdate && provider !== "google") {
      const answer = await dialog.showMessageBox({
        type: "question",
        buttons: ["Cancel", "Create backup"],
        defaultId: 0,
        cancelId: 0,
        message:
          comparison.state === "different"
            ? "Local and cloud saves differ. Keep local saves as a new backup without deleting previous versions? / Zapisy różnią się. Zachować lokalne jako nową kopię?"
            : "Create a copy of " +
              files.length +
              " detected save files in your selected cloud folder?",
      });
      if (answer.response !== 1) return false;
    }
    if (provider && identity && net.isOnline()) {
      const head = (await listRemoteCloudSnapshots(provider,identity,remoteKey))[0];
      if (provider !== "google" && automatic && head && comparison.version !== head.id && await privateSyncHeads.get(privateSyncHeadKey(key,identity)) !== head.id)
        throw Error("SAVE_CONFLICT: Remote snapshot changed before backup");
      if(provider==="google" && head && head.files.length>files.length)throw Error("KRYSTA_INTEGRITY: Wykryto mniej lokalnych plików; zachowano kopię w chmurze.");
      comparison = {...comparison,version:head?.id};
    }
    if (isTrackedGameKeyRunning(key)) throw Error("Game started before backup");
    await safeDirectory(root, base);
    const uuid = randomUUID(),
      temp = path.join(base, ".pending-" + uuid);
    await fs.mkdir(temp);
    try {
      const entries: { name: string; original: string; size: number; sha256: string }[] = [];
      let total = 0;
      for (const [i, p] of files.entries()) {
        if (signal?.aborted || isTrackedGameKeyRunning(key) || (automatic && hasTrackedGamesRunning())) throw Error("Backup cancelled: game restarted");
        if (automatic) await waitForGameBoostBackgroundSync(signal);
        if (signal?.aborted || isTrackedGameKeyRunning(key) || (automatic && hasTrackedGamesRunning())) throw Error("Backup cancelled: game restarted");
        const st = await fs.stat(p);
        total += st.size;
        if (total > 5 * 1024 ** 3) throw Error("Backup exceeds 5 GB");
        const name = String(i);
        const dest = path.join(temp, name);
        await copyVerified(p, dest);
        if (beforeUpdate) {
          const copied = await fs.stat(dest);
          if (
            copied.size !== st.size ||
            (await fileHash(p)) !== (await fileHash(dest))
          )
            throw Error("Local save backup verification failed");
          const after = await fs.stat(p);
          if (after.size !== st.size || after.mtimeMs !== st.mtimeMs)
            throw Error("Save changed during backup");
        }
        const sha256 = await fileHash(dest);
        if (sha256 !== await fileHash(p)) throw Error("KRYSTA_INTEGRITY: Save changed during backup");
        entries.push({ name, original: p, size: st.size, sha256 });
      }
      if (signal?.aborted || isTrackedGameKeyRunning(key) || (automatic && hasTrackedGamesRunning()))
        throw Error("Game started during backup");
      const native = nativeSnapshot && (shop === "steam" || shop === "epic" || shop === "launchbox")
        ? buildPrivateNativeEnvelope(nativeSnapshot, shop, id, uuid, entries, comparablePath)
        : undefined;
      // Older versions cap the manifest at 8 MiB; retain compatibility for large manifests.
      const portable = native && Buffer.byteLength(JSON.stringify({files: entries, native})) < 7 * 1024 ** 2 ? native : undefined;
      await fs.writeFile(
        path.join(temp, "manifest.json"),
        JSON.stringify({
          id: uuid,
          ...(portable ? { native: portable } : {}),
          createdAt: new Date().toISOString(),
          deviceId: await cloudDeviceId(),
          kind: beforeUpdate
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
        await invalidateSaveSync(key);
        if (net.isOnline()) {
          try {
            await uploadCloudSnapshot(provider,identity!,remoteKey,uuid,destination,entries.map(e=>e.name), () => !!signal?.aborted || (automatic && (hasTrackedGamesRunning() || isGameBoostBackgroundSyncPaused())),game.title);
            await rememberPrivateSyncHead(key,identity!,uuid).catch(error=>console.warn("[Krysta Cloud] Cannot store sync head",error));
            await confirmSaveSync(key,identity!,uuid);
            await clearCloudIssue(identity!+":"+key,"Zapisy gry");
            await pendingCloudSaves.del(queueKey);
            await removeConfirmedCloudCache({root,base,provider,identity:identity!,remoteKey},uuid,entries);
            return true;
          } catch { /* keep the same snapshot ID for retry */ }
        }
        // Queued offline/paused uploads are not errors and do not generate alerts.
        return true;
      }
      await fs.rename(temp, path.join(base, uuid));
      if (!automatic) await publishKrystaNotification(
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
async function restoreGame(shop: GameShop, id: string, version: unknown, automatic?: { localHash: string; identity: string }) {
  if (
    typeof version !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      version
    )
  )
    throw Error("Invalid backup version");
  const target = await gameContext(shop, id, true);
  let source: Awaited<ReturnType<typeof gameContext>> | undefined;
  for (const ctx of await relatedSaveContexts(shop, id, true)) {
    if (await fs.lstat(path.join(ctx.base, version)).catch(() => null)) { source = ctx; break; }
  }
  if (!source) {
    for (const ctx of await relatedSaveContexts(shop, id)) {
      if (await fs.lstat(path.join(ctx.base, version)).catch(() => null)) { source = ctx; break; }
      if (ctx.provider && (await listRemoteCloudSnapshots(ctx.provider, ctx.identity!, ctx.remoteKey)).some(m => m.id === version)) {
        source = ctx; break;
      }
    }
  }
  if (!source) throw Error("Backup version not found");
  const { base, root, provider, identity, remoteKey } = source;
  const key = target.key;
  return locked(remoteKey, async () => {
    if (isTrackedGameKeyRunning(key))
      throw Error("Close the game before restoring");
    await safeDirectory(root, base);
    let dir = path.join(base, version);
    let temporaryDownload: string | undefined;
    try {
    if (provider && !(await fs.lstat(dir).catch(() => null))) {
      const temp = path.join(base, ".restore-" + randomUUID());
      await fs.mkdir(temp);
      temporaryDownload = temp;
      await downloadCloudSnapshot(provider, identity!, remoteKey, version, temp);
      dir = temp;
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
    let nativeLocal: LocalGameSnapshotContext | undefined;
    const current = await discover(shop, id, undefined, snapshot => { nativeLocal = snapshot; });
    if (automatic) {
      const currentConfig = await config();
      if (!nativeLocal || (nativeLocal as LocalGameSnapshotContext).aggregateHash !== automatic.localHash ||
          !provider || identity !== automatic.identity || await directCloudIdentity(provider) !== identity ||
          currentConfig.provider !== provider || !await selected(currentConfig,"backupSaves",key) ||
          !(currentConfig.syncBeforeLaunch ?? (provider === "google" && currentConfig.autoBackup)))
        throw Error("SAVE_CONFLICT: Local saves or account changed before restore");
      const histories = await relatedSaveContexts(shop,id);
      const heads = (await Promise.all(histories.map(ctx => listRemoteCloudSnapshots(provider, identity, ctx.remoteKey)))).flat()
        .sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt));
      if (heads[0]?.id !== version) throw Error("SAVE_CONFLICT: Remote head changed before restore");
    }
    const originals = m.files.map((entry: {original?: unknown}) => entry?.original);
    if (!originals.every((value: unknown) => typeof value === "string")) throw Error("Invalid backup entry");
    const nativeActions = new Map<string, Awaited<ReturnType<typeof resolveRestoreManifestTargets>>["actions"][number]>();
    const mapping = await resolvePrivateSaveMapping(m, shop, id, current, action => {
      nativeActions.set(comparablePath(action.targetPath), action);
    });
    if (!mapping) throw Error("SAVE_CONFLICT: Nie można jednoznacznie dopasować zapisów do nowego wydania.");
    const seen = new Set<string>();
    const files: { src: string; dst: string; size: number; hash: string }[] = [];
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
      const destination = await fs.lstat(dst).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!destination && !nativeActions.has(comparablePath(dst))) throw Error("Missing legacy save destination");
      if (destination && comparablePath(entry.original) !== comparablePath(dst)) {
        const format = compareSaveFormats(await readSaveHeader(src), await readSaveHeader(dst));
        if (format === "mismatch") throw Error("SAVE_CONFLICT: Niezgodne formaty zapisów między wydaniami. Kopie pozostają bez zmian.");
        if (format === "unknown") relocatedUnknown = true;
      }
      files.push({ src, dst, size: st.size, hash: await fileHash(src) });
    }
    const restoreBaseline = new Map<string, {size:number; mtimeMs:number; hash:string} | null>();
    for (const f of files) {
      const st = await fs.lstat(f.dst).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!st) {
        if (!nativeActions.has(comparablePath(f.dst))) throw Error("Missing legacy save destination");
        restoreBaseline.set(f.dst, null);
        continue;
      }
      if (!st.isFile() || st.isSymbolicLink()) throw Error("Unsafe save destination");
      const hash = await fileHash(f.dst);
      const after = await fs.lstat(f.dst);
      if (st.size !== after.size || st.mtimeMs !== after.mtimeMs) throw Error("Save changed during verification");
      restoreBaseline.set(f.dst,{size:st.size,mtimeMs:st.mtimeMs,hash});
    }
    const backupDate = typeof m.createdAt === "string" ? Date.parse(m.createdAt) : NaN;
    const possiblyNewer = !Number.isFinite(backupDate) || [...restoreBaseline.values()].some(st => st !== null && st.mtimeMs > backupDate);
    const answer = automatic ? {response: 1} : await dialog.showMessageBox({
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
        const baseline = restoreBaseline.get(f.dst);
        if (baseline === null) continue;
        if (!baseline) throw Error("Missing restore baseline");
        const st = await fs.lstat(f.dst);
        if (
          !st.isFile() ||
          st.isSymbolicLink() ||
          (await fs.realpath(f.dst)) !== f.dst
        )
          throw Error("Save destination changed");
        const name = String(i);
        await copyVerified(f.dst, path.join(pending, name));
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
      if (entries.length) await fs.rename(pending, path.join(base, safetyId));
      else await fs.rm(pending, { recursive: true, force: true });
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
        const baseline = restoreBaseline.get(f.dst);
        const st = await fs.lstat(f.dst).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (baseline === undefined || (baseline === null ? st !== null : !st || !st.isFile() || st.isSymbolicLink() || st.size !== baseline.size || st.mtimeMs !== baseline.mtimeMs || await fileHash(f.dst) !== baseline.hash)) throw Error("SAVE_CONFLICT: Lokalny zapis zmienił się przed przywróceniem.");
        const nativeAction = nativeActions.get(comparablePath(f.dst));
        if (nativeAction) {
          // Reuse Hydra's native, root-scoped restore primitive. The verified
          // safety copy above remains available for rollback and history.
          const identity = {
            variantId: nativeAction.variantId,
            rawPath: nativeAction.rawPath,
            relativePath: nativeAction.relativePath,
            targetPath: nativeAction.targetPath,
            restoreRootPath: nativeAction.restoreRootPath,
            lastModifiedAt: nativeAction.lastModifiedAt,
            expectedHash: nativeAction.hash,
          };
          // Never give the native restorer the only copy of a stored backup.
          const staging = await fs.mkdtemp(path.join(app.getPath("temp"), "krysta-restore-"));
          const staged = path.join(staging, "save");
          const result = await (async () => {
            try {
              if (nativeAction.action !== "skip-identical") await copyVerified(f.src, staged);
              return await replaceRestoreTargets([
                nativeAction.action === "skip-identical"
                  ? { ...identity, action: "skip" }
                  : { ...identity, action: "restore", tempPath: staged },
              ]);
            } finally {
              await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
            }
          })();
          if (result.restoredFiles.length + result.skippedFiles.length === 1) changed.push(i);
          if (result.failedFiles.length || result.restoredFiles.length + result.skippedFiles.length !== 1)
            throw Error("Native Hydra restore failed; safety backup retained");
        } else {
          await replace(f.src, f.dst);
          changed.push(i);
        }
      }
      if (provider && identity) {
        const head = await listRemoteCloudSnapshots(provider,identity,remoteKey).then(items=>items[0]).catch(()=>undefined);
        if(head?.id===version){
          await rememberPrivateSyncHead(key,identity,version).catch(error=>console.warn("[Krysta Cloud] Cannot store sync head",error));
          await confirmSaveSync(key,identity,version);
          await clearCloudIssue(identity+":"+key,"Zapisy gry").catch(()=>{});
        }else await invalidateSaveSync(key);
      }
      return true;
    } catch (e) {
      const failures: number[] = [];
      for (const i of changed.reverse()) {
        try {
          const file = files[i];
          if (restoreBaseline.get(file.dst) === null) {
            // Remove only the exact file created by this restore, never a new game save.
            const st = await fs.lstat(file.dst);
            if (!st.isFile() || st.isSymbolicLink() || comparablePath(await fs.realpath(file.dst)) !== comparablePath(file.dst) || await fileHash(file.dst) !== file.hash) throw Error("New restore target changed");
            await fs.unlink(file.dst);
          } else await replace(path.join(safety, String(i)), file.dst);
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
    } finally {
      if (temporaryDownload) await fs.rm(temporaryDownload,{recursive:true,force:true}).catch(error=>console.warn("[Krysta Cloud] Restore staging cleanup deferred",error));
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
type MediaReceipt={size:number;mtimeMs:number;hash:string};
const mediaReceipts=db.sublevel<string,MediaReceipt>("krysta-media-receipts-v1",{valueEncoding:"json"});
const mediaReceiptKey=(identity:string,key:string,category:string,file:string)=>digest(JSON.stringify([identity,key,category,file]));
async function recordMediaReceipt(identity:string,key:string,category:string,file:string,hash:string,before:{size:number;mtimeMs:number}){
  const after=await fs.lstat(file);
  if(after.isFile()&&!after.isSymbolicLink()&&before.size===after.size&&before.mtimeMs===after.mtimeMs)
    await mediaReceipts.put(mediaReceiptKey(identity,key,category,file),{size:after.size,mtimeMs:after.mtimeMs,hash});
}
async function hashMediaFile(file:string,signal:AbortSignal){
  const hash=createHash("sha256");
  for await(const chunk of createReadStream(file,{signal,highWaterMark:1024*1024})){signal.throwIfAborted();hash.update(chunk);}
  return hash.digest("hex");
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
      const hash = await hashMediaFile(file,signal);
      const key = "media-v2:" + identity + ":" + game.key + ":" + category + ":" + hash;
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
    const hash = await hashMediaFile(asset.screenshotPath,signal);
    const remoteKey = digest(game.shop + ":" + game.objectId);
    const stateKey = "souvenir-v1:" + identity + ":" + remoteKey + ":" + hash;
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
  if(kind==="backupSaves") await clearSaveSyncReceipts();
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
type DeferredGameBackup = {provider:Provider; folder?:string; identity?:string; generation:string; attempts:number; nextAttemptAt:number; priority?:number};
const deferredGameBackups = db.sublevel<string,DeferredGameBackup>("krysta-deferred-game-backups-v1",{valueEncoding:"json"});
const initialSaveChecks = db.sublevel<string,boolean>("krysta-auto-initial-save-checks-v2",{valueEncoding:"json"});
let initialScanScope: string | undefined;
let nextLibrarySeedAt = 0;
let previousRunning = getTrackedGameKeys();
let shuttingDown = false;
let backgroundController: AbortController | undefined;
let backgroundBusy = false;
let metadataDue = 0;
let metadataFailures = 0;
let enqueueChain = Promise.resolve();
const retryDelay = (attempts:number) => Math.min(3600_000,15_000 * 2 ** Math.min(attempts,8));
const paused = () => shuttingDown || hasTrackedGamesRunning() || isGameBoostBackgroundSyncPaused();
function wakeBackgroundSync() {
  if (!paused()) void runBackgroundSync().catch(()=>{});
}
async function enqueueExitedGames(keys:string[], priority = 1) {
  if (!keys.length) return;
  const c = await config();
  if (!c.autoBackup || c.provider === "hydra" || (c.provider === "local" && !c.folder)) return;
  const identity = c.provider === "google" || c.provider === "synology" ? await directCloudIdentity(c.provider) : undefined;
  for (const key of keys) {
    await invalidateSaveSync(key);
    if (!await selected(c,"backupSaves",key)) continue;
    await deferredGameBackups.put(key,{provider:c.provider,folder:c.folder,identity,generation:randomUUID(),attempts:0,nextAttemptAt:Date.now()+2000,priority});
    if(priority>=2 && identity) pageSaveChecks.delete(JSON.stringify([c.provider,identity,key]));
  }
  metadataDue = 0;
}
// Seed the existing library once per Google account and game. Do not repeatedly
// scan every game on the 15-second wake timer. A durable job is written before
// marking the game as seeded, so an interrupted setup resumes safely.
async function seedInitialSaveChecks(c:Config, identity:string, signal:AbortSignal) {
  if ((initialScanScope===identity && Date.now()<nextLibrarySeedAt) || c.provider!=="google") return;
  for await (const [key,game] of gamesSublevel.iterator()) {
    if (paused() || signal.aborted) return;
    if (game.isDeleted || (!game.executablePath && !(game.playTimeInMilliseconds>0))) continue;
    if (!await selected(c,"backupSaves",key)) continue;
    const marker=identity+":"+key;
    if (await initialSaveChecks.get(marker)) continue;
    if (await lastSaveSyncReceipt(key,identity)) {
      await initialSaveChecks.put(marker,true);
      continue;
    }
    const existing=await deferredGameBackups.get(key);
    if (!existing || existing.provider!==c.provider || existing.identity!==identity) {
      await deferredGameBackups.put(key,{provider:c.provider,folder:c.folder,identity,generation:randomUUID(),attempts:0,nextAttemptAt:Date.now()});
    }
    await initialSaveChecks.put(marker,true);
  }
  if (!paused() && !signal.aborted) { initialScanScope=identity; nextLibrarySeedAt=Date.now()+5*60_000; }
}
async function runBackgroundSync() {
  if (backgroundBusy || savePreviewController || paused()) return;
  backgroundBusy = true;
  const controller = new AbortController();
  backgroundController = controller;
  const signal = controller.signal;
  try {
    await enqueueChain;
    const c = await config();
    if (paused() || signal.aborted || !c.autoBackup || c.provider === "hydra") return;
    const direct = c.provider === "google" || c.provider === "synology";
    const identity = direct ? await directCloudIdentity(c.provider as "google"|"synology") : undefined;
    // A failed upload already owns a persistent snapshot ID. Flush it before
    // creating another snapshot so an offline retry cannot fork the history.
    await flushPendingCloudSaves();
    // Recent game exits take precedence over library seeding and old jobs.
    const queuedJobs: [string,DeferredGameBackup][] = [];
    for await (const entry of deferredGameBackups.iterator()) queuedJobs.push(entry);
    queuedJobs.sort((a,b)=>(b[1].priority??0)-(a[1].priority??0)||a[1].nextAttemptAt-b[1].nextAttemptAt);
    let processed=0;
    for (const [key,job] of queuedJobs) {
      if (paused() || signal.aborted) return;
      if (job.nextAttemptAt > Date.now() || job.provider !== c.provider || job.folder !== c.folder || job.identity !== identity) continue;
      // Older versions could queue a redundant page/seed check even when a
      // successful receipt was still valid. Drop only these redundant jobs,
      // not launch/exit intents or staged uploads.
      if (identity && ((job.priority??0)===0 || job.priority===3) && await lastSaveSyncReceipt(key,identity)) {
        if ((await deferredGameBackups.get(key))?.generation === job.generation) await deferredGameBackups.del(key);
        continue;
      }
      // Bound work per pass so a large initial queue cannot starve media sync.
      if (processed++>=3) break;
      const game = await gamesSublevel.get(key);
      if (!game || game.isDeleted) {
        if ((await deferredGameBackups.get(key))?.generation === job.generation) await deferredGameBackups.del(key);
        continue;
      }
      try {
        const done = await backupGame(game.shop,game.objectId,true,c,false,signal);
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
            await deferredGameBackups.put(key,{...job,attempts,nextAttemptAt:Date.now()+(job.priority ? Math.min(60_000,5000*attempts) : Math.max(10*60_000,retryDelay(attempts)))});
          autoResults.set(key,{state:"skipped",at:new Date().toISOString(),message});
          continue;
        }
        if ((await deferredGameBackups.get(key))?.generation === job.generation)
          await deferredGameBackups.put(key,{...job,attempts,nextAttemptAt:Date.now()+retryDelay(attempts)});
        autoResults.set(key,{state:"error",at:new Date().toISOString(),message});
        if (identity && net.isOnline()) await reportCloudIssue(identity+":"+key,"Zapisy gry",error,game.title).catch(()=>{});
      }
    }
    if (c.provider==="google" && identity && !paused() && !signal.aborted) await seedInitialSaveChecks(c,identity,signal);
    // Each metadata/media category runs independently even if a save has failed.
    // Content hashes prevent repeated uploads; after restart the scan resumes.
    if (c.provider !== "google" || !net.isOnline() || Date.now() < metadataDue || paused() || signal.aborted) return;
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
  if (enabled) { initialScanScope=undefined; metadataDue = 0; wakeBackgroundSync(); }
  return result;
});
ipcMain.handle("krysta:cloud-auto-status", (_e,shop:GameShop,id:string) => autoResults.get(levelKeys.game(shop,id)) ?? null);
const pageSaveChecks = new Map<string,number>();
async function prioritizePageSaveCheck(c:Config,key:string,identity:string) {
  if (paused() || !c.autoBackup || !await selected(c,"backupSaves",key)) return;
  const game=await gamesSublevel.get(key);
  if(!game || game.isDeleted || (!game.executablePath && !(game.playTimeInMilliseconds>0) && !await customSaveFolders.get(key))) return;
  const scope=JSON.stringify([c.provider,identity,key]);
  const now=Date.now();
  // A verified receipt is durable across restarts. Opening a page is not
  // evidence that saves changed; launch/exit and explicit settings changes
  // invalidate the receipt and schedule real work separately.
  const recent=confirmedSaveSync.get(key);
  if(recent?.identity===identity || await lastSaveSyncReceipt(key,identity)) return;
  if(now-(pageSaveChecks.get(scope)??0)<60_000)return;
  if(pageSaveChecks.size>=1000)pageSaveChecks.delete(pageSaveChecks.keys().next().value!);
  pageSaveChecks.set(scope,now);
  // Serialize against launch/exit job creation. Preserve retry deadlines and
  // existing generations, and never replace an upload already in progress.
  enqueueChain=enqueueChain.then(async()=>{
    const current=await config();
    if(shuttingDown || !current.autoBackup || current.provider!==c.provider || current.folder!==c.folder ||
      (current.provider!=="google" && current.provider!=="synology") ||
      await directCloudIdentity(current.provider)!==identity || !await selected(current,"backupSaves",key))return;
    if(paused() || isTrackedGameKeyRunning(key)){pageSaveChecks.delete(scope);return;}
    if(confirmedSaveSync.get(key)?.identity===identity || await lastSaveSyncReceipt(key,identity)) return;
    const existing=await deferredGameBackups.get(key);
    if(existing?.identity===identity && existing.provider===c.provider && existing.folder===c.folder){
      if((existing.priority??0)<3)await deferredGameBackups.put(key,{...existing,priority:3});
    }else{
      await deferredGameBackups.put(key,{provider:c.provider,folder:c.folder,identity,generation:randomUUID(),attempts:0,nextAttemptAt:now,priority:3});
    }
    // The durable page job also satisfies the initial library seed intent.
    if(c.provider==="google") await initialSaveChecks.put(identity+":"+key,true);
  }).catch(error=>{pageSaveChecks.delete(scope);console.warn("[Krysta Cloud] Cannot enqueue page verification",error);});
  await enqueueChain;
  wakeBackgroundSync();
}
ipcMain.handle("krysta:cloud-indicator", async (_e,shop:GameShop,id:string,prioritize?:unknown) => {
  const c = await config();
  const provider = c.provider ?? "hydra";
  if (provider !== "google" && provider !== "synology")
    return {provider,state:"native" as const};
  const key = levelKeys.game(shop,id);
  if (!await selected(c,"backupSaves",key)) return {provider,state:"disabled" as const,reason:"selection"};
  let identity:string;
  try { identity = await directCloudIdentity(provider); }
  catch { return {provider,state:"unavailable" as const}; }
  const context = await gameContext(shop,id).catch(()=>null);
  if (locks.has(key) || (context && locks.has(context.remoteKey)) || launchSyncs.has(key)) return {provider,state:"syncing" as const};
  const issue = await cloudIssues.get(identity+":"+key+":Zapisy gry").catch(()=>undefined);
  if (isTrackedGameKeyRunning(key)) return {provider,state:"waiting" as const};
  let pendingUpload=false;
  for await (const item of pendingCloudSaves.values()) {
    if (item.shop===shop && item.id===id && item.provider===provider && item.identity===identity) { pendingUpload=true; break; }
  }
  if(prioritize===true && !pendingUpload && context && net.isOnline() && !paused())
    await prioritizePageSaveCheck(c,key,identity);
  const job = await deferredGameBackups.get(key).catch(()=>undefined);
  const queued = !!job && c.autoBackup === true && job.identity === identity && job.provider === provider;
  if (!net.isOnline()) return {provider,state:"unavailable" as const};
  if (issue) return {provider,state:"error" as const,reason:issue.reason};
  if (pendingUpload || (queued && (job?.attempts??0)>0)) return {provider,state:"waiting" as const};
  const confirmed=confirmedSaveSync.get(key);
  if (confirmed?.identity===identity && !queued) return {provider,state:"synced" as const,at:confirmed.at};
  const saved=await lastSaveSyncReceipt(key,identity);
  if (queued) return {provider,state:"waiting" as const};
  if (saved && context) return {provider,state:"synced" as const,at:saved.at};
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
  const [shots,privateAssets,recordings,library]=await Promise.all([getLocalScreenshots(),PrivateAchievementCaptureStore.list(),recordingState(),gamesSublevel.values().all()]);
  const otherAssets=ownerId?[...await LocalSouvenirAssetStore.list(),...await PendingGroupedSouvenirStore.list()].filter(x=>x.ownerId===ownerId):[];
  const uniqueTitle=library.filter(g=>!g.isDeleted&&g.title.slice(0,300)===game.title.slice(0,300)).length===1;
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
  const now = getTrackedGameKeys();
  if (hasTrackedGamesRunning()) { backgroundController?.abort(); savePreviewController?.abort(); }
  for (const key of now) { void invalidateSaveSync(key); }
  const exited = [...previousRunning].filter(key=>!now.has(key));
  const started = [...now].filter(key=>!previousRunning.has(key));
  previousRunning = now;
  // Persist an intent at launch as well as exit; if Krysta is closed before
  // the game exits, the next idle startup can still capture its saves.
  const changed=[...new Set([...started,...exited])];
  if (changed.length && !shuttingDown) {
    enqueueChain = enqueueChain.then(async()=>{ await enqueueExitedGames(started,1); await enqueueExitedGames(exited,4); }).catch(error=>{ console.warn("[Krysta Cloud] Cannot persist game backup job",error); });
  }
  if (!hasTrackedGamesRunning() && !shuttingDown) void enqueueChain.then(()=>{const timer=setTimeout(wakeBackgroundSync,2200);timer.unref();});
});
const automaticCloudTimer = setInterval(wakeBackgroundSync,5000);
automaticCloudTimer.unref();
app.once("before-quit",()=> {
  shuttingDown = true;
  backgroundController?.abort();
  savePreviewController?.abort();
  clearInterval(automaticCloudTimer);
});

type Comparison = {
  state: "same" | "different" | "no-backup" | "unavailable";
  version?: string;
  createdAt?: string;
  localFiles: number;
  cloudFiles: number;
};
async function fileHash(file: string) {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file)) h.update(chunk);
  return h.digest("hex");
}
const comparablePath = (p: string) => nativePathKey(p);
// null means the manifest or file state cannot prove equality; use the full
// existing verification path. Never infer equality from a name or timestamp.
async function compareManifestHashes(
  files: string[],
  entries: readonly {original: string; size: number; sha256?: string}[],
  key: string,
  signal?: AbortSignal
): Promise<boolean | null> {
  if (!files.length || entries.some(entry => !/^[a-f0-9]{64}$/i.test(entry.sha256 ?? ""))) return null;
  if (files.length !== entries.length) return false;
  const local = new Map(files.map(file => [comparablePath(file), file]));
  if (local.size !== files.length) return null;
  const seen = new Set<string>();
  const verified: {file: string; before: Awaited<ReturnType<typeof fs.lstat>>}[] = [];
  const unchanged = (a: Awaited<ReturnType<typeof fs.lstat>>, b: Awaited<ReturnType<typeof fs.lstat>>) =>
    b.isFile() && !b.isSymbolicLink() && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.ino === b.ino;
  try {
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (isTrackedGameKeyRunning(key)) return null;
      const file = local.get(comparablePath(entry.original));
      if (!file) return false;
      if (seen.has(file)) return null;
      seen.add(file);
      const before = await fs.lstat(file);
      if (!before.isFile() || before.isSymbolicLink() || await fs.realpath(file) !== file) return null;
      if (before.size !== entry.size) return false;
      if (await fileHash(file) !== entry.sha256!.toLowerCase()) return false;
      if (!unchanged(before, await fs.lstat(file))) return null;
      verified.push({file,before});
    }
    for (const {file,before} of verified) {
      signal?.throwIfAborted();
      if (isTrackedGameKeyRunning(key) || !unchanged(before,await fs.lstat(file))) return null;
    }
    return !isTrackedGameKeyRunning(key);
  } catch (error) {
    signal?.throwIfAborted();
    return null;
  }
}

// Existing copies retain their old layout. For new native manifests use Hydra's
// original approved-rule resolver. Do not write to paths supplied by Drive.
async function resolvePrivateSaveMapping(
  backup: { id: string; native?: unknown; files: { name: string; original: string; size: number; sha256?: string }[] },
  shop: GameShop,
  id: string,
  current: string[],
  onAction?: (action: Awaited<ReturnType<typeof resolveRestoreManifestTargets>>["actions"][number]) => void
): Promise<Map<string, string> | null> {
  if (backup.native === undefined || await customSaveFolders.get(levelKeys.game(shop,id)))
    return mapRelocatedSaveFiles(backup.files.map(entry => entry.original), current, process.platform === "win32");
  const { manifest, byName } = readPrivateNativeEnvelope(backup.native, backup.id, shop, id, backup.files);
  const context = await getCloudSaveGameContext(id, shop);
  const identity = await assertEmulatorDiscIdentity(context.game);
  const plan = await resolveRestoreManifestTargets(manifest, context.pathContext, { ready: [], unresolved: [] }, identity?.savedataTitleIds);
  if (plan.blocked.length || plan.deferred.length || plan.actions.length !== backup.files.length)
    return null;
  const actions = new Map(plan.actions.map(action => [cloudSaveFileKey(action), action]));
  const knownPaths = new Map(current.map(file => [comparablePath(file), file]));
  const mapping = new Map<string, string>();
  const targets = new Set<string>();
  for (const entry of backup.files) {
    const file = byName.get(entry.name);
    const action = file && actions.get(cloudSaveFileKey(file));
    if (!action) return null;
    // Missing files are allowed only through Hydra’s approved native target plan.
    const existing = await fs.lstat(action.targetPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const targetPath = existing
      ? await canonicalHydraSaveSource(action.targetPath, action.restoreRootPath)
      : normalizeNativePath(action.targetPath);
    const target = comparablePath(targetPath);
    if (targets.has(target) || mapping.has(entry.original)) return null;
    if (existing && !knownPaths.has(target)) return null;
    targets.add(target);
    mapping.set(entry.original, knownPaths.get(target) ?? targetPath);
    const restoreRootPath = existing
      ? normalizeNativePath(await fs.realpath(action.restoreRootPath))
      : normalizeNativePath(action.restoreRootPath);
    onAction?.({...action,targetPath,restoreRootPath});
  }
  return mapping;
}
async function compareSaves(
  base: string,
  root: string,
  files: string[]
): Promise<Comparison> {
  await safeDirectory(root, base);
  const versions: {
    id: string;
    createdAt: string;
    dir: string;
    files: unknown[];
  }[] = [];
  let incomplete = false;
  for (const id of await fs.readdir(base)) {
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
      if (m.kind !== "before-restore")
        versions.push({ id, createdAt: m.createdAt, dir, files: m.files });
    } catch {
      incomplete = true;
    }
  }
  const latest = versions.sort(
    (a, b) =>
      Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
      b.id.localeCompare(a.id)
  )[0];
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
        (await fileHash(local)) !== (await fileHash(src))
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
      let nativeSnapshot: LocalGameSnapshotContext | undefined;
      const files = await discover(shop, id, undefined, snapshot => { nativeSnapshot = snapshot; });
      if (!provider || !identity) return compareSaves(base, root, files);
      try {
        const remote = (await listRemoteCloudSnapshots(provider, identity, remoteKey))[0];
        if (!remote) return {state:"no-backup",localFiles:files.length,cloudFiles:0};
        const result: Comparison = {state:"unavailable",version:remote.id,createdAt:remote.createdAt,localFiles:files.length,cloudFiles:remote.files.length};
        if (isTrackedGameKeyRunning(key)) return result;
        const local = nativeSnapshot as LocalGameSnapshotContext | undefined;
        if (remote.native && local) {
          const {manifest} = readPrivateNativeEnvelope(remote.native,remote.id,shop,id,remote.files);
          const decision = planPrivateNativePreLaunch(local,manifest,null);
          if (decision === "same") {
            await rememberPrivateSyncHead(key,identity,remote.id).catch(error=>console.warn("[Krysta Cloud] Cannot store sync head",error));
            await confirmSaveSync(key,identity,remote.id);
            await clearCloudIssue(identity+":"+key,"Zapisy gry");
          } else await invalidateSaveSync(key);
          return {...result,state:decision === "same" ? "same" : "different"};
        }
        if (!files.length) return result;
        if (provider === "google") {
          const same = await compareManifestHashes(files,remote.files,key);
          if (same !== null && !isTrackedGameKeyRunning(key)) {
            if (same) {
              await rememberPrivateSyncHead(key,identity,remote.id).catch(()=>{});
              await confirmSaveSync(key,identity,remote.id);
              await clearCloudIssue(identity+":"+key,"Zapisy gry");
            } else {
              await invalidateSaveSync(key);
              await reportCloudIssue(identity+":"+key,"Zapisy gry","SAVE_CONFLICT","Krysta Cloud");
            }
            return {...result,state:same ? "same" : "different"};
          }
        }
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
          if (same) { await rememberPrivateSyncHead(key,identity,remote.id).catch(error=>console.warn("[Krysta Cloud] Cannot store sync head",error)); await confirmSaveSync(key,identity,remote.id); await clearCloudIssue(identity+":"+key,"Zapisy gry"); }
          else { await invalidateSaveSync(key); await reportCloudIssue(identity+":"+key,"Zapisy gry","SAVE_CONFLICT","Krysta Cloud"); }
          return {...result,state:same ? "same" : "different"};
        } finally { await fs.rm(temp,{recursive:true,force:true}); }
      } catch {
        return {state:"unavailable",localFiles:files.length,cloudFiles:0};
      }
    });
  }
);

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
    !(c.syncBeforeLaunch ?? (c.provider === "google" && c.autoBackup)) ||
    (c.provider !== "google" && c.provider !== "synology") ||
    shop === "launchbox"
  )
    return true;
  const gameKey = levelKeys.game(shop, id);
  if (launchSyncs.has(gameKey)) return false;
  launchSyncs.add(gameKey);
  try {
    const { key, base, root, provider, identity, remoteKey, game } =
      await gameContext(shop, id);
    if (!provider || !identity) return true;
    if (isTrackedGameKeyRunning(key)) return false;
    // Give pre-launch save synchronization priority over automatic preview and
    // background jobs. Do not start the game while its save lock is held.
    backgroundController?.abort();
    savePreviewController?.abort();
    const deadline=Date.now()+15000;
    while(locks.has(remoteKey)||locks.has(key)){
      if(Date.now()>=deadline)throw Error("KRYSTA_CLOUD_BUSY");
      await new Promise<void>(resolve=>setTimeout(resolve,100));
    }
    // Google Drive: local saves are authoritative; do not restore over them.
    if(provider==="google"){
      if(net.isOnline()){
        try{
          await backupGame(shop,id,c.autoBackup===true,c);
        }catch(error){
          if(!String(error).includes("KRYSTA_NO_SAVE_FILES"))
            await reportCloudIssue(identity+":"+key,"Zapisy gry",error,game.title).catch(()=>{});
        }
      }
      return true;
    }
    let uploadBeforeLaunch=false;
    const latest = await locked(remoteKey, async () => {
      const histories = await relatedSaveContexts(shop, id);
      const versions = (await Promise.all(histories.map(async ctx => (await listRemoteCloudSnapshots(provider, identity, ctx.remoteKey)).map(remote => ({remote, remoteKey:ctx.remoteKey}))))).flat().sort((a,b)=>Date.parse(b.remote.createdAt)-Date.parse(a.remote.createdAt));
      const latestVersion = versions[0];
      const remote = latestVersion?.remote;
      if (!remote) {uploadBeforeLaunch=true;return null;}
      let nativeLocal: LocalGameSnapshotContext | undefined;
      const current = await discover(shop, id, undefined, snapshot => { nativeLocal = snapshot; });
      let nativeDecision: ReturnType<typeof planPrivateNativePreLaunch> | undefined;
      const local = nativeLocal as LocalGameSnapshotContext | undefined;
      if (remote.native && local) {
        const { manifest } = readPrivateNativeEnvelope(remote.native, remote.id, shop,id,remote.files);
        const baseId = await privateSyncHeads.get(privateSyncHeadKey(key,identity));
        const baseRemote = versions.find(item => item.remote.id === baseId)?.remote;
        let anchor: CloudSaveSyncAnchor | null = null;
        if (baseRemote?.native) {
          const baseManifest = readPrivateNativeEnvelope(baseRemote.native,baseRemote.id,shop,id,baseRemote.files).manifest;
          anchor = {
            schemaVersion: 4, environmentId: local.environmentId, baseSnapshotId: baseRemote.id,
            baseVersion: 1, baseAggregateHash: buildCloudSaveAggregateHash({variants:baseManifest.variants, files:baseManifest.files}),
            entries: baseManifest.files.map(file => ({variantId:file.variantId,rawPath:file.rawPath,relativePath:file.relativePath,hash:file.hash,sizeBytes:file.sizeBytes,...(file.stateMetadata ? {stateMetadata:file.stateMetadata} : {})})),
            unresolvedRemoteEntryIds: [], updatedAt: baseRemote.createdAt,
          };
        }
        nativeDecision = planPrivateNativePreLaunch(local,manifest,anchor);
        if (nativeDecision === "same") {
          await rememberPrivateSyncHead(key,identity,remote.id);
          await confirmSaveSync(key,identity,remote.id);
          await clearCloudIssue(identity+":"+key,"Zapisy gry");
          return null;
        }
        // Publish verified local-only progress before launch, without a conflict prompt.
        if (nativeDecision === "local-ahead" && baseRemote?.id === remote.id && latestVersion?.remoteKey===remoteKey) {uploadBeforeLaunch=true;return null;}
      }
      await safeDirectory(root, base);
      let dir = path.join(base, remote.id);
      let temporaryDownload: string | undefined;
      try {
      if (!(await fs.lstat(dir).catch(() => null))) {
        const temp = path.join(base, ".compare-" + randomUUID());
        await fs.mkdir(temp);
        temporaryDownload = temp;
        await downloadCloudSnapshot(provider, identity, latestVersion!.remoteKey, remote.id, temp);
        dir = temp;
      }
      if ((await fs.realpath(dir)) !== dir) throw Error("Unsafe snapshot");
      const mapping = await resolvePrivateSaveMapping(remote, shop, id, current);
      let same = current.length === remote.files.length && !!mapping,
        canRestore = !!mapping;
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
        const targetInfo = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (!targetInfo || !targetInfo.isFile() || targetInfo.isSymbolicLink() || (await fileHash(target)) !== (await fileHash(source))) same = false;
      }
      if (same) { await rememberPrivateSyncHead(key,identity,remote.id); await confirmSaveSync(key,identity,remote.id); await clearCloudIssue(identity+":"+key,"Zapisy gry"); }
      else {
        await invalidateSaveSync(key);
        if(!remote.native && latestVersion?.remoteKey===remoteKey &&
          current.length>=remote.files.length &&
          await privateSyncHeads.get(privateSyncHeadKey(key,identity))===remote.id){
          uploadBeforeLaunch=true;
          return null;
        }
      }
      return same ? null : { remote, canRestore, title: game.title, automatic: nativeDecision === "restore" && canRestore && local ? {localHash:local.aggregateHash,identity} : undefined };
      } finally {
        if (temporaryDownload) await fs.rm(temporaryDownload,{recursive:true,force:true}).catch(error=>console.warn("[Krysta Cloud] Comparison staging cleanup deferred",error));
      }
    });
    if (!latest) {
      if(uploadBeforeLaunch&&c.autoBackup){
        try{
          await backupGame(shop,id,true,c);
        }catch(error){
          if(!String(error).includes("KRYSTA_NO_SAVE_FILES"))throw error;
        }
      }
      return true;
    }
    if (latest.automatic) return await restoreGame(shop,id,latest.remote.id,latest.automatic);
    const options = latest.canRestore
      ? [
          "Cancel / Anuluj",
          "Use local / Użyj lokalnych",
          "Restore cloud / Przywróć z chmury",
        ]
      : ["Cancel / Anuluj", "Use local / Użyj lokalnych"];
    const answer = await dialog.showMessageBox({
      type: "warning",
      buttons: options,
      defaultId: 0,
      cancelId: 0,
      message: "Krysta Cloud — " + latest.title,
      detail:
        "Cloud and local saves differ. / Zapisy w chmurze i lokalne różnią się. " +
        new Date(latest.remote.createdAt).toLocaleString() +
        (latest.canRestore
          ? ""
          : "\nNie wykryto zgodnych lokalnych ścieżek; przywracanie niedostępne."),
    });
    if (answer.response === 1) {
      await rememberPrivateSyncHead(key,identity,latest.remote.id);
      return true;
    }
    if (answer.response !== 2 || !latest.canRestore) return false;
    const now = await config();
    if (
      !await selected(now,"backupSaves",levelKeys.game(shop,id)) ||
      !(now.syncBeforeLaunch ?? (now.provider === "google" && now.autoBackup)) ||
      now.provider !== provider ||
      (await directCloudIdentity(provider)) !== identity
    )
      return false;
    return await restoreGame(shop, id, latest.remote.id);
  } catch (error) {
    if(c.provider==="google"){
      const identity=await directCloudIdentity("google").catch(()=>undefined);
      if(identity)await reportCloudIssue(identity+":"+gameKey,"Zapisy gry",error,"Krysta Cloud").catch(()=>{});
      return true;
    }
    const answer = await dialog.showMessageBox({
      type: "warning",
      buttons: ["Cancel / Anuluj", "Play offline / Graj bez synchronizacji"],
      defaultId: 0,
      cancelId: 0,
      message:
        "Krysta Cloud: nie można zweryfikować zapisów / Unable to verify saves",
    });
    return answer.response === 1;
  } finally {
    launchSyncs.delete(gameKey);
  }
}
