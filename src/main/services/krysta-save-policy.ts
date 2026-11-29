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
