import assert from "node:assert/strict";
import {test} from "node:test";
import {parseCloudAchievementBackup,mergeRestoredUnlocks} from "./cloud-achievement-restore-data.js";
const backup=(key:string,unlocked:unknown[])=>({version:1,games:[{key,unlocked}]});
test("existing version-one backups retain original times",()=>{
  assert.deepEqual(parseCloudAchievementBackup(backup("steam:123",[{name:"FIRST",unlockTime:1700000000000}]),"steam:123"),[{name:"FIRST",unlockTime:1700000000000}]);
});
test("merge never removes a known unlock or moves an earlier date forward",()=>{
  assert.deepEqual(mergeRestoredUnlocks([{name:"FIRST",unlockTime:1700000000000},{name:"SECOND",unlockTime:1700000001000}],[{name:"first",unlockTime:1700000002000}]),[{name:"FIRST",unlockTime:1700000000000},{name:"SECOND",unlockTime:1700000001000}]);
});
test("wrong game and malformed rows are rejected",()=>{
  assert.throws(()=>parseCloudAchievementBackup(backup("steam:999",[]),"steam:123"));
  assert.throws(()=>parseCloudAchievementBackup(backup("steam:123",[{name:"FIRST",unlockTime:-1}]),"steam:123"));
  assert.throws(()=>parseCloudAchievementBackup(backup("steam:123",[{name:"FIRST",unlockTime:"1700000000000"}]),"steam:123"));
});
