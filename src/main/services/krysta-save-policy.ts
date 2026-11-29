import path from "node:path";
export function isLikelySaveFile(file: string): boolean {
  const parts=file.replace(/\\/g,"/").toLowerCase().split("/");
  const name=parts.pop()??"";
  if(parts.some(part=>["cache","shadercache","shader cache","gpucache","logs","crashdumps","crashreports","crashes","temp","tmp"].includes(part)))return false;
  return !/\.(?:log|tmp|dmp|etl)$/i.test(name) &&
    !/^(?:desktop\.ini|thumbs\.db|\.ds_store|settings\.ini|graphics\.ini|graphics\.xml|graphics\.json|video\.cfg|engine\.ini|gameusersettings\.ini|input\.ini|system\.xml)$/i.test(name);
}
export function saveFingerprint(files: {original:string;sha256:string}[]): string {
  return JSON.stringify(files.map(f=>[process.platform==="win32"?path.normalize(f.original).toLowerCase():path.normalize(f.original),f.sha256]).sort((a,b)=>a[0].localeCompare(b[0])));
}
export function chooseSyncAction(local:string,remote:string|null,anchor:{version:string;fingerprint:string}|null):"upload"|"restore"|"conflict"|"none" {
  if(!remote)return anchor?"conflict":"upload";
  if(!anchor)return "conflict";
  if(remote===anchor.version)return local===anchor.fingerprint?"none":"upload";
  return local===anchor.fingerprint?"restore":"conflict";
}

// Match portable identities only against independently detected local files.
export function portableSaveId(file:string,roots:Record<string,string|undefined>):string|undefined {
  const choices=Object.entries(roots).filter((entry):entry is [string,string]=>!!entry[1]&&path.isAbsolute(entry[1])).sort((a,b)=>b[1].length-a[1].length);
  for(const [kind,root] of choices){
    const relative=path.relative(root,file);
    if(relative&&relative!==".."&&!relative.startsWith(".."+path.sep)&&!path.isAbsolute(relative))
      return kind+":"+relative.split(path.sep).join("/");
  }
  return undefined;
}
export function matchDetectedSave(entry:{original:string;portable?:string},files:string[],portable:Map<string,string>):string|undefined {
  const normalize=(value:string)=>process.platform==="win32"?path.normalize(value).toLowerCase():path.normalize(value);
  const direct=files.filter(file=>normalize(file)===normalize(entry.original));
  if(direct.length===1)return direct[0];
  if(!entry.portable)return undefined;
  const candidates=files.filter(file=>portable.get(file)===entry.portable);
  return candidates.length===1?candidates[0]:undefined;
}
