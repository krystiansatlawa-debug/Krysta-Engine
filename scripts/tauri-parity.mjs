import {readFileSync} from "node:fs";
const preload=readFileSync("src/preload/index.ts","utf8");
const manifest=JSON.parse(readFileSync("docs/tauri-release-parity.json","utf8"));
const all=[...preload.matchAll(/ipcRenderer\.invoke\s*\(\s*([^,\n)]+)/g)];
const channels=new Set();
let dynamic=0;
for(const [,arg] of all){
  const literal=arg.trim().match(/^["']([^"']+)["']$/);
  if(literal)channels.add(literal[1]);else dynamic++;
}
if(!channels.size)throw new Error("Preload channel discovery failed");
const pending=[...channels].filter(c=>!manifest.verifiedChannels[c]);
const required=["production-auth-and-persistent-session","library-launch-and-playtime","library-data-migration","catalog-and-daily-import","downloads-and-installation","achievements","multimedia","cloud-sync","emulators-and-game-integrations","settings-and-protocols","upgrade-and-rollback","real-windows-account-end-to-end"];
const gates=required.filter(k=>typeof manifest.requiredChecks[k]!=="string"||!manifest.requiredChecks[k].trim());
console.log(`Verified literal IPC channels: ${channels.size-pending.length}/${channels.size}; dynamic call sites: ${dynamic}; pending manual/integration gates: ${gates.length}`);
console.log("Pending channels:",pending.join(", "));
console.log("Pending gates:",gates.join(", "));
const complete=!pending.length&&!gates.length&&(!dynamic||manifest.dynamicInvocationsVerified===true);
if(process.argv.includes("--require-complete")&&!complete){
  console.error("Full release blocked: migration parity has not been verified.");
  process.exitCode=1;
}
