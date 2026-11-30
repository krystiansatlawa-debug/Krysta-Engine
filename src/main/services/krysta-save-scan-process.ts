import { app, utilityProcess } from "electron";
import path from "node:path";
import type { CloudSavePathContext, GetSaveRulesForGameInput } from "@types";
import { logger } from "./logger";

type Request = { input: GetSaveRulesForGameInput; context: CloudSavePathContext };
type Reply = { ok: true; files: string[]; elapsedMs: number; rssMiB: number; peakRssKiB: number } |
  { ok: false; error: string; elapsedMs: number; rssMiB: number; peakRssKiB: number };

let tail: Promise<unknown> = Promise.resolve();
let queued = 0;
let closing = false;
let stopCurrent: (()=>void) | undefined;
app.once("before-quit",()=>{closing=true;stopCurrent?.();});

function run(request: Request, signal?: AbortSignal): Promise<string[]> {
  signal?.throwIfAborted();
  if (closing) return Promise.reject(Error("KRYSTA_SAVE_WORKER_SHUTDOWN"));
  return new Promise((resolve,reject)=>{
    const base=app.isPackaged?process.resourcesPath:app.getAppPath();
    const workerPath=app.isPackaged?path.join(base,"krysta-save-scan-worker.cjs"):path.join(base,"resources","krysta-save-scan-worker.cjs");
    const addonPath=path.join(base,"hydra-native","hydra-native.node");
    const child=utilityProcess.fork(workerPath,[addonPath],{serviceName:"Krysta Save Scanner",stdio:"ignore"});
    let done=false;
    let reply: Reply | undefined;
    let failure: unknown;
    const finish=()=>{
      if(done)return;
      done=true;
      clearTimeout(timer);
      signal?.removeEventListener("abort",abort);
      stopCurrent=undefined;
      if(failure)reject(failure);
      else if(reply?.ok)resolve(reply.files);
      else reject(Error(reply?.error??"KRYSTA_SAVE_WORKER_EXIT"));
    };
    const stop=(error?:unknown)=>{
      if(done)return;
      if(error)failure=error;
      // Wait for process exit before starting another request.
      child.kill();
    };
    const abort=()=>stop(signal?.reason??Error("KRYSTA_SAVE_WORKER_ABORTED"));
    const timer=setTimeout(()=>stop(Error("KRYSTA_SAVE_WORKER_TIMEOUT")),120_000);
    stopCurrent=()=>stop(Error("KRYSTA_SAVE_WORKER_SHUTDOWN"));
    signal?.addEventListener("abort",abort,{once:true});
    child.once("exit",()=>finish());
    child.once("spawn",()=>{
      if(signal?.aborted||closing){abort();return;}
      try {child.postMessage(request);} catch(error){stop(error);}
    });
    child.on("message",(value:Reply)=>{
      if(done||failure||reply)return;
      if(!value||typeof value.ok!=="boolean"||
        (value.ok&&(!Array.isArray(value.files)||value.files.length>5000||value.files.some(file=>typeof file!=="string")))){
        stop(Error("KRYSTA_SAVE_WORKER_INVALID_REPLY"));return;
      }
      reply=value;
      logger.info("[Krysta Memory] Isolated save scanner",{elapsedMs:value.elapsedMs,rssMiB:value.rssMiB,peakRssKiB:value.peakRssKiB});
      stop();
    });
    if(signal?.aborted)abort();
  });
}

export function scanSavesInUtilityProcess(request:Request,signal?:AbortSignal):Promise<string[]> {
  if(closing||signal?.aborted)return Promise.reject(signal?.reason??Error("KRYSTA_SAVE_WORKER_SHUTDOWN"));
  if(queued>=8)return Promise.reject(Error("KRYSTA_SAVE_WORKER_BUSY"));
  queued++;
  const task=tail.then(()=>run(request,signal));
  tail=task.catch(()=>{});
  return task.finally(()=>{queued--;});
}
