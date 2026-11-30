import path from "node:path";
import fs from "node:fs/promises";

// Verified factual save locations, not configuration folders.
// Sources: PCGamingWiki contributors, checked 2026-11-30.
// https://www.pcgamingwiki.com/wiki/Star_Wars_Outlaws
// https://www.pcgamingwiki.com/wiki/RoadCraft
// https://www.pcgamingwiki.com/wiki/Red_Dead_Redemption_2
// https://www.pcgamingwiki.com/wiki/Call_of_Duty:_World_at_War
type Root = "local" | "documents" | "ubisoft";
export type SavePathRule = {root: Root; parts: readonly string[]};
const rules: Record<string, readonly SavePathRule[]> = {
  starwarsoutlaws: [
    {root:"ubisoft", parts:["savegames","{profile}","17903"]},
    {root:"ubisoft", parts:["savegames","{profile}","64181"]},
  ],
  roadcraft: [
    {root:"local", parts:["Saber","RoadCraftGame","storage","steam","user","{profile}","Main","save"]},
    {root:"local", parts:["Saber","RoadCraftGame","storage","EOS","user","{profile}","Main","save"]},
  ],
  reddeadredemption2: [
    {root:"documents", parts:["Rockstar Games","Red Dead Redemption 2","Profiles","{profile}"]},
  ],
  callofdutyworldatwar: [
    {root:"local", parts:["Activision","CoDWaW","players","profiles"]},
  ],
};
export function pcgamingwikiSaveRules(title:string): readonly SavePathRule[] {
  const key=title.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g,"");
  return Object.hasOwn(rules,key)?rules[key]:[];
}

type Roots = Partial<Record<Root, readonly string[]>>;
export async function resolvePcgamingwikiSaveFolders(title:string,roots:Roots,signal?:AbortSignal):Promise<string[]> {
  const result=new Set<string>();
  const comparison=(p:string)=>process.platform==="win32"?p.toLowerCase():p;
  const safeDir=async(p:string)=>{
    signal?.throwIfAborted();
    const st=await fs.lstat(p).catch(()=>null);
    if(!st?.isDirectory()||st.isSymbolicLink())return false;
    const real=await fs.realpath(p).catch(()=>null);
    return real!==null&&comparison(path.resolve(p))===comparison(real);
  };
  let checked=0;
  const walk=async(base:string,parts:readonly string[]):Promise<void>=>{
    signal?.throwIfAborted();
    if(++checked>512)throw Error("PCGW save path expansion limit");
    if(!await safeDir(base))return;
    if(!parts.length){result.add(base);return;}
    const [head,...tail]=parts;
    if(head!=="{profile}")return walk(path.join(base,head),tail);
    const dir=await fs.opendir(base);
    let entries=0;
    for await(const entry of dir){
      signal?.throwIfAborted();
      if(++entries>128)throw Error("PCGW profile expansion limit");
      if(entry.isDirectory()&&!entry.isSymbolicLink())await walk(path.join(base,entry.name),tail);
    }
  };
  for(const rule of pcgamingwikiSaveRules(title)){
    for(const root of roots[rule.root]??[]){
      if(path.isAbsolute(root))await walk(path.resolve(root),rule.parts);
    }
  }
  return [...result];
}
