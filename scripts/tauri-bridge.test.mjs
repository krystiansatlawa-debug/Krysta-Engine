import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { adaptPreload } from "./tauri-adapt-preload.mjs";
import { createIpc } from "../src/renderer/src/tauri/ipc.mjs";

test("the full legacy preload is carried through, with only imports adapted", () => {
  const original = readFileSync(new URL("../src/preload/index.ts", import.meta.url), "utf8");
  const next = adaptPreload(original);
  for (const name of ["invoke", "on", "removeListener", "off"]) {
    const count = code => code.split("ipcRenderer." + name + "(").length;
    assert.equal(count(next), count(original));
  }
  assert.ok(!next.includes('from "electron"'));
  assert.ok(!next.includes('from "node:crypto"'));
  assert.throws(() => adaptPreload("changed source"));
});
test("invocation preserves legacy channel, values and optional argument positions", async () => {
  let got;
  const ipc = createIpc({core: {invoke: async (...args) => { got = args; return 42; }}});
  assert.equal(await ipc.invoke("leveldbGet", "userPreferences", undefined, "json"), 42);
  assert.deepEqual(got, ["legacy_invoke", {channel:"leveldbGet", args:["userPreferences",null,"json"]}]);
});
test("unsubscribe before asynchronous registration resolves cleans up and stops delivery", async () => {
  let resolve, emit, stopped = 0, calls = 0;
  const ipc = createIpc({event:{listen: (_name, cb) => { emit=cb; return new Promise(r=>resolve=r); }}});
  const listener = () => calls++;
  ipc.on("event", listener);
  ipc.off("event", listener);
  emit({payload:[1]});
  resolve(() => stopped++);
  await Promise.resolve();
  assert.equal(calls,0);
  assert.equal(stopped,1);
});
test("event arguments and duplicate handler unsubscription match legacy semantics", async () => {
  const entries = [];
  const ipc = createIpc({event:{listen: async (_channel, cb) => { const entry={cb,stopped:false};entries.push(entry);return ()=>entry.stopped=true; }}});
  const seen=[];
  const listener=(...args)=>seen.push(args);
  ipc.on("event",listener);
  ipc.on("event",listener);
  await Promise.resolve();
  ipc.removeListener("event",listener);
  for(const entry of entries) entry.cb({payload:["steam","123",50]});
  assert.deepEqual(seen,[[null,"steam","123",50]]);
  assert.equal(entries[1].stopped,true);
});

test("native error is exposed to legacy UI as an Error with message",async()=>{
  const ipc=createIpc({core:{invoke:async()=>{throw "Hydra API HTTP 503";}}});
  await assert.rejects(ipc.invoke("hydraApiCall",{}),/Hydra API HTTP 503/);
});
