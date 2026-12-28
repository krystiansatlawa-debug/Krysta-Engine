import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
const output = resolve("out/tauri-smoke");
mkdirSync(output,{recursive:true});
const report=resolve(output,"startup.json");
rmSync(report,{force:true});
const app=spawn(resolve("src-tauri/target/release/krysta-tauri.exe"),[],{
  env:{...process.env,KRYSTA_SMOKE_REPORT_PATH:report},
  stdio:["ignore","pipe","pipe"],windowsHide:false
});
let exit=null,spawnError=null,logs="";
app.on("error",e=>spawnError=String(e));
app.on("exit",(code,signal)=>exit={code,signal});
for(const stream of [app.stdout,app.stderr])stream.on("data",b=>{logs=(logs+b.toString()).slice(-16000);});
try{
  let status=null;
  for(let i=0;i<90;i++){
    try {status=JSON.parse(readFileSync(report,"utf8"));}catch{}
    if(status?.stage==="ready")break;
    if(["failed","native-error","native-panic"].includes(status?.stage)||exit||spawnError)break;
    await sleep(1000);
  }
  assert.equal(status?.stage,"ready",JSON.stringify({status,exit,spawnError,logs}));
  assert.deepEqual(status.detail,{version:"1.0.77",ping:"pong",libraryIsArray:true,titleBar:true});
  console.log("Real native EXE and WebView2 rendered the React title bar and returned library data",status);
}finally{
  writeFileSync(resolve(output,"process.json"),JSON.stringify({exit,spawnError,logs},null,2));
  if(!exit)app.kill();
}
