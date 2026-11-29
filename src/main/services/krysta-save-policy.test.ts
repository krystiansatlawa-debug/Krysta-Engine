import assert from "node:assert/strict";
import {test} from "node:test";
import {isLikelySaveFile,chooseSyncAction,portableSaveId,matchDetectedSave} from "./krysta-save-policy.js";
test("known save candidates retain proprietary formats but exclude obvious logs and caches",()=>{
  assert.equal(isLikelySaveFile("C:/Game/saves/slot001"),true);
  assert.equal(isLikelySaveFile("C:/Game/saves/profile.dat"),true);
  assert.equal(isLikelySaveFile("C:/Game/logs/slot.sav"),false);
  assert.equal(isLikelySaveFile("C:/Game/saves/GameUserSettings.ini"),false);
});
test("only an unchanged local anchor permits automatic remote restoration",()=>{
  const anchor={version:"a",fingerprint:"old"};
  assert.equal(chooseSyncAction("new","a",anchor),"upload");
  assert.equal(chooseSyncAction("old","b",anchor),"restore");
  assert.equal(chooseSyncAction("new","b",anchor),"conflict");
  assert.equal(chooseSyncAction("old","b",null),"conflict");
});

test("portable identity maps only independently detected files",()=>{
 const from=portableSaveId("/home/old/Documents/Game/slot.sav",{documents:"/home/old/Documents"});
 const file="/home/new/Documents/Game/slot.sav";
 const to=portableSaveId(file,{documents:"/home/new/Documents"});
 assert.equal(from,to);
 assert.equal(matchDetectedSave({original:"/home/old/Documents/Game/slot.sav",portable:from},[file],new Map([[file,to!]])),file);
 assert.equal(matchDetectedSave({original:"/home/old/Documents/Game/slot.sav",portable:from},[],new Map()),undefined);
});
