import fs from "node:fs/promises";
import path from "node:path";
import { isKrystaSaveCandidate, isProfileSaveDirectory, profileGameFolderMatches } from "./krysta-save-discovery.js";
import { nativePathKey } from "./krysta-native-path.js";

type LocationInput = { title: string; executablePath?: string | null; documentsDir?: string; localAppDataDir?: string; localLowAppDataDir?: string; roamingAppDataDir?:string; homeDir?:string; excludedRoots?:readonly string[] };
type Candidate = { root: string; classic?: boolean; vice?: boolean; jsonOnly?: boolean };

const titleKey = (title: string) => title.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "");
const classicVice = (title: string) => /^(?:gta|grandtheftauto)vicecity$/.test(titleKey(title));
const definitiveVice = (title: string) => /^(?:gta|grandtheftauto)vicecity(?:the)?definitiveedition$/.test(titleKey(title));
const isInside = (root: string, file: string) => {
  const relative = path.relative(root,file);
  return relative !== ".." && !relative.startsWith(".."+path.sep) && !path.isAbsolute(relative);
};
async function entries(dir: string) {
  try { return await fs.readdir(dir,{withFileTypes:true}); }
  catch (error) {
    if (["ENOENT","ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
    throw error;
  }
}
async function collect(root: string, candidate: Candidate, signal?: AbortSignal): Promise<string[]> {
  signal?.throwIfAborted();
  const stat = await fs.lstat(root).catch((error: NodeJS.ErrnoException)=>{
    if (["ENOENT","ENOTDIR"].includes(error.code ?? "")) return null;
    throw error;
  });
  if (!stat?.isDirectory() || stat.isSymbolicLink()) return [];
  const canonicalRoot = await fs.realpath(root);
  // Never follow a redirected candidate folder or a symlink inside it.
  if (nativePathKey(canonicalRoot)!==nativePathKey(root)) return [];
  const result:string[]=[];
  let visited=0;
  async function walk(dir:string,depth:number):Promise<void> {
    signal?.throwIfAborted();
    if(depth>6) return;
    if(nativePathKey(await fs.realpath(dir))!==nativePathKey(dir)) return;
    for(const entry of await entries(dir)){
      signal?.throwIfAborted();
      if(++visited>6000) throw Error("KRYSTA_EXTRA_SAVE_FOLDER_TOO_BROAD");
      if(entry.isSymbolicLink()) continue;
      const file=path.join(dir,entry.name);
      if(!isInside(canonicalRoot,file)) continue;
      // Classify only paths within the approved game root. An ancestor named
      // Temp (or Cache) must not hide valid saves inside this explicit location.
      const relative=path.relative(canonicalRoot,file);
      if(entry.isDirectory()){
        if(!candidate.classic && isKrystaSaveCandidate(path.join(relative,"slot.sav"),true)) await walk(file,depth+1);
        continue;
      }
      if(!entry.isFile() || !isKrystaSaveCandidate(relative,true)) continue;
      if(candidate.jsonOnly && !/\.json$/i.test(entry.name)) continue;
      if(candidate.classic && !/^GTAVCsf[0-9]+\.b$/i.test(entry.name)) continue;
      if(candidate.vice && !/^(?:GTAVCsf[0-9]+\.b|SGTA[0-9]+(?:\.[a-z0-9]+)?|[^.]+\.(?:sav|save|savegame|b))$/i.test(entry.name) && !isKrystaSaveCandidate(relative,false)) continue;
      const resolved=await fs.realpath(file);
      if(nativePathKey(resolved)===nativePathKey(file)) result.push(resolved);
    }
  }
  await walk(canonicalRoot,0);
  return result;
}

/** Supplemental local-only discovery. Only explicitly named save folders next
 * to an installed executable, matched game profile directories, and explicit
 * game-specific user locations are considered.
 * No disk-wide or arbitrary user-profile scan. */
export async function discoverExtraSaveLocations(input: LocationInput, signal?: AbortSignal):Promise<string[]> {
  const candidates:Candidate[]=[];
  const add=(root:string, flags:Omit<Candidate,"root">={})=>{ if(path.isAbsolute(root)) candidates.push({root,...flags}); };
  const excluded=new Set((input.excludedRoots??[]).filter(Boolean).map(root=>nativePathKey(root)));
  async function addNamedFolders(folder:string){
    if(!path.isAbsolute(folder)||folder===path.parse(folder).root||excluded.has(nativePathKey(folder)))return;
    const info=await fs.lstat(folder).catch(()=>null);
    if(!info?.isDirectory()||info.isSymbolicLink()||nativePathKey(await fs.realpath(folder))!==nativePathKey(folder))return;
    for(const entry of await entries(folder)){
      signal?.throwIfAborted();
      if(entry.isDirectory()&&!entry.isSymbolicLink()&&isProfileSaveDirectory(entry.name))add(path.join(folder,entry.name));
      if(entry.isDirectory()&&!entry.isSymbolicLink()&&/^saved$/i.test(entry.name)){
        for(const child of await entries(path.join(folder,entry.name))){
          if(child.isDirectory()&&!child.isSymbolicLink()&&isProfileSaveDirectory(child.name))add(path.join(folder,entry.name,child.name));
        }
      }
    }
  }
  if(input.executablePath && path.isAbsolute(input.executablePath)){
    const exe=await fs.lstat(input.executablePath).catch(()=>null);
    if(exe?.isFile()&&!exe.isSymbolicLink()){
      const base=path.dirname(input.executablePath);
      const bases=[base];
      if(/^(?:win64|win32|binaries|bin)$/i.test(path.basename(base))){
        const parent=path.dirname(base);
        if(parent!==base)bases.push(parent);
        if(/^(?:binaries|bin)$/i.test(path.basename(parent)))bases.push(path.dirname(parent));
      }
      for(const folder of new Set(bases))await addNamedFolders(folder);
    }
  }
  // Match exact game-specific profile directories before inspecting named save folders.
  const profileRoots=[input.documentsDir,input.localAppDataDir,input.localLowAppDataDir,input.roamingAppDataDir,input.homeDir?path.join(input.homeDir,"Saved Games"):undefined].filter((p):p is string=>!!p);
  for(const root of profileRoots){
    for(const base of [root,path.join(root,"Rockstar Games")]){
      for(const entry of await entries(base)){
        signal?.throwIfAborted();
        if(!entry.isDirectory()||entry.isSymbolicLink())continue;
        if(profileGameFolderMatches(input.title,entry.name))await addNamedFolders(path.join(base,entry.name));
      }
    }
  }
  // Unity stores saves under LocalLow/<publisher>/<game>, not Local or Roaming.
  // Sledders' Steam Cloud rule is Hanki Games/Sledders/SaveFiles/**/*.json.
  // Older releases used Save instead. Never scan the whole publisher directory.
  if(titleKey(input.title)==="sledders" && input.localLowAppDataDir){
    const gameRoot=path.join(input.localLowAppDataDir,"Hanki Games","Sledders");
    add(path.join(gameRoot,"SaveFiles"),{jsonOnly:true});
    add(path.join(gameRoot,"Save"),{jsonOnly:true});
  }
  if(classicVice(input.title)&&input.documentsDir) add(path.join(input.documentsDir,"GTA Vice City User Files"),{classic:true});
  if(definitiveVice(input.title)){
    if(input.documentsDir){
      for(const prefix of [input.documentsDir,path.join(input.documentsDir,"Rockstar Games")]){
        const base=path.join(prefix,"GTA Vice City Definitive Edition");
        add(path.join(base,"Profiles"),{vice:true});
        add(path.join(base,"SaveGames"),{vice:true});
        add(path.join(base,"Saved","SaveGames"),{vice:true});
      }
    }
    if(input.localAppDataDir){
      for(const name of ["GTA Vice City Definitive Edition","GTAVC","ViceCity"]){
        add(path.join(input.localAppDataDir,name,"Saved","SaveGames"),{vice:true});
      }
    }
  }
  const files=new Map<string,string>();
  for(const candidate of new Map(candidates.map(c=>[nativePathKey(c.root),c])).values()){
    for(const file of await collect(candidate.root,candidate,signal))files.set(nativePathKey(file),file);
    if(files.size>5000)throw Error("Too many detected save files");
  }
  return [...files.values()].sort();
}
