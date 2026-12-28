import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";

const output = resolve("out/tauri-smoke");
mkdirSync(output, {recursive:true});
const port = 19227;
const app = spawn(resolve("src-tauri/target/release/krysta-tauri.exe"), [], {
  env: {...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port}`},
  stdio:"ignore", windowsHide:false
});
let ws;
let sequence=0;
const pending=new Map(), browserErrors=[];
function call(method,params={}) {
  const id=++sequence;
  return new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>{pending.delete(id);reject(new Error("CDP timed out: "+method));},15000);
    pending.set(id,{resolve:v=>{clearTimeout(timeout);resolve(v);},reject:e=>{clearTimeout(timeout);reject(e);}});
    ws.send(JSON.stringify({id,method,params}));
  });
}
async function evaluate(expression) {
  const ret=await call("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true});
  if(ret.exceptionDetails)throw new Error(JSON.stringify(ret.exceptionDetails));
  return ret.result.value;
}
try{
  let page;
  for(let i=0;i<60&&!page;i++){
    try {
      const r=await fetch(`http://127.0.0.1:${port}/json/list`);
      page=(await r.json()).find(t=>t.type==="page" && t.webSocketDebuggerUrl);
    }catch{}
    if(!page)await sleep(1000);
  }
  assert.ok(page,"WebView2 DevTools endpoint never opened; native start not verified");
  ws=new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{ws.addEventListener("open",resolve,{once:true});ws.addEventListener("error",reject,{once:true});});
  ws.addEventListener("message",e=>{
    const v=JSON.parse(e.data);
    if(v.id && pending.has(v.id)){
      const p=pending.get(v.id);pending.delete(v.id);
      if(v.error)p.reject(new Error(JSON.stringify(v.error)));else p.resolve(v.result);
    }
    if(v.method==="Runtime.exceptionThrown")browserErrors.push(v.params.exceptionDetails);
  });
  await call("Runtime.enable");
  let status;
  for(let i=0;i<45;i++){
    status=await evaluate("({state:document.documentElement.dataset.krystaBoot, text:document.body?.innerText?.slice(0,2000),title:!!document.querySelector('.title-bar')})");
    if(status.state==="ready"||status.state==="failed")break;
    await sleep(1000);
  }
  writeFileSync(resolve(output,"startup.json"),JSON.stringify({status,browserErrors},null,2));
  assert.equal(status.state,"ready",JSON.stringify(status));
  assert.equal(status.title,true);
  const api=await evaluate("(async()=>({ping:await window.electron.ping(),version:await window.electron.getVersion(),libraryIsArray:Array.isArray(await window.electron.getLibrary(true))}))()");
  assert.deepEqual(api,{ping:"pong",version:"1.0.77",libraryIsArray:true});
  console.log("Windows WebView2 smoke passed",api);
}catch(error){
  if(ws?.readyState===WebSocket.OPEN){
    try{const img=await call("Page.captureScreenshot",{format:"png"});writeFileSync(resolve(output,"failure.png"),Buffer.from(img.data,"base64"));}catch{}
    try{writeFileSync(resolve(output,"failure.json"),JSON.stringify({error:String(error),browserErrors,body:await evaluate("document.body?.innerText")},null,2));}catch{}
  }
  throw error;
}finally{
  ws?.close();
  app.kill();
}
