import assert from "node:assert/strict";
import {test} from "node:test";
import {isLikelySaveFile,chooseSyncAction} from "./krysta-save-policy.js";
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
