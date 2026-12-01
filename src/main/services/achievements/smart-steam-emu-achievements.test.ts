import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { achievementNameCrc32, parseSmartSteamEmuStats, findSmartSteamEmuStats, readSmartSteamEmuStats } from "./smart-steam-emu-achievements.js";

const stamp = 1700000000;
function fixture(records: { name: string; value: number; time?: number }[]) {
  const bytes = Buffer.alloc(4 + records.length * 24);
  bytes.writeUInt32LE(records.length, 0);
  records.forEach((record, index) => {
    const offset = 4 + index * 24;
    bytes.writeUInt32LE(achievementNameCrc32(record.name), offset);
    bytes.writeUInt32LE(record.time ?? stamp, offset + 8);
    bytes.writeUInt32LE(record.value, offset + 20);
  });
  return bytes;
}

test("CRC32 uses the standard unsigned checksum and original name case", () => {
  assert.equal(achievementNameCrc32("123456789"), 0xcbf43926);
  assert.notEqual(achievementNameCrc32("ACH_TEST"), achievementNameCrc32("ach_test"));
});

test("only catalogued unlocked records are accepted and duplicates keep the earliest timestamp", () => {
  const bytes = fixture([
    { name:"ACH_ONE", value:1 },
    { name:"ACH_ONE", value:1, time:stamp+1 },
    { name:"ACH_LOCKED", value:0 },
    { name:"ACH_INVALID", value:2 },
    { name:"STAT_COUNTER", value:1 },
    { name:"ACH_NO_TIME", value:1, time:0 },
  ]);
  const catalogue = ["ACH_ONE","ACH_LOCKED","ACH_INVALID","ACH_NO_TIME"].map(name => ({name}));
  assert.deepEqual(parseSmartSteamEmuStats(bytes,catalogue,stamp*1000+10000),[
    {name:"ACH_ONE",unlockTime:stamp*1000},
  ]);
  assert.deepEqual(parseSmartSteamEmuStats(bytes,[]),[]);
  assert.deepEqual(parseSmartSteamEmuStats(bytes.subarray(0,-1),catalogue),[]);
});

test("finds game-scoped nested stats and does not read other IDs or change the source", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"krysta-sse-")));
  try {
    const a=path.join(root,"123","User"), b=path.join(root,"1234","User");
    fs.mkdirSync(a,{recursive:true});
    fs.mkdirSync(b,{recursive:true});
    const file=path.join(a,"stats.bin"),other=path.join(b,"stats.bin");
    const bytes=fixture([{name:"ACH_ONE",value:1}]);
    fs.writeFileSync(file,bytes);
    fs.writeFileSync(other,bytes);
    assert.deepEqual(findSmartSteamEmuStats(root,["123","../1234"]),[file]);
    assert.deepEqual(readSmartSteamEmuStats(file,[{name:"ACH_ONE"}]),[{name:"ACH_ONE",unlockTime:stamp*1000}]);
    assert.deepEqual(fs.readFileSync(file),bytes);
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});


import { processExplicitLocalAchievementState } from "./parse-achievement-formats.js";
test("local achievement fallback requires explicit unlock and matching catalogue", () => {
  const stamp=1700000000;
  const catalogue=["ACH_ONE","ACH_TWO","ACH_LOCKED","ACH_COUNTER","ACH_CONFLICT","ACH_NO_TIME"].map(name=>({name}));
  const state={ achievements:{
    ACH_ONE:{Achieved:"1",UnlockTime:stamp},
    ach_two:{earned:true,earned_time:stamp*1000},
    ACH_LOCKED:{unlocked:false,timestamp:stamp},
    ACH_COUNTER:{progress:100,timestamp:stamp},
    ACH_CONFLICT:{earned:true,unlocked:false,timestamp:stamp},
    ACH_NO_TIME:{unlocked:true},
    STAT_COUNTER:{achieved:true,timestamp:stamp}
  }};
  assert.deepEqual(processExplicitLocalAchievementState(state,catalogue),[
    {name:"ACH_ONE",unlockTime:stamp*1000},
    {name:"ACH_TWO",unlockTime:stamp*1000},
    {name:"ACH_NO_TIME",unlockTime:0}
  ]);
  assert.deepEqual(processExplicitLocalAchievementState(state,[]),[]);
  assert.deepEqual(processExplicitLocalAchievementState([{id:"ACH_ONE",achieved:true,timestamp:stamp}],catalogue),[{name:"ACH_ONE",unlockTime:stamp*1000}]);
});

import { processSectionAchievementState } from "./parse-achievement-formats.js";
test("section-based local achievements only accept matching explicit unlocked state", () => {
  const catalogue = ["ACH_ONE","ACH_TWO","ACH_LOCKED","ACH_COUNTER","ACH_CONFLICT"].map(name=>({name}));
  const stamp=1700000000;
  assert.deepEqual(processSectionAchievementState({aChIeVeMeNtS:{
    '"ACH_ONE"': "{unlocked=true, time=1700000000, unlocked_at_iso=2023-11-14}",
    ACH_TWO:"{unlocked=1, time=1700000000}",
    ACH_LOCKED:"{unlocked=false, time=1700000000}",
    ACH_COUNTER:"1",
    ACH_CONFLICT:"{unlocked=true, unlocked=false, time=1700000000}",
    UNKNOWN:"{unlocked=true, time=1700000000}"
  },STATS:{ACH_COUNTER:1}},catalogue),[
    {name:"ACH_ONE",unlockTime:stamp*1000},{name:"ACH_TWO",unlockTime:stamp*1000}
  ]);
  assert.deepEqual(processSectionAchievementState({Achievements:{ACH_ONE:"1",ACH_LOCKED:"0",ACH_COUNTER:"1"},AchievementsUnlockTimes:{ACH_ONE:String(stamp),ACH_LOCKED:String(stamp)}},catalogue),[{name:"ACH_ONE",unlockTime:stamp*1000}]);
  assert.deepEqual(processSectionAchievementState({Achievements:{ACH_ONE:"1@1700000000"}},catalogue),[{name:"ACH_ONE",unlockTime:stamp*1000}]);
  assert.deepEqual(processSectionAchievementState({AchievementsUnlockTimes:{ACH_ONE:String(stamp)}},catalogue),[]);
});
