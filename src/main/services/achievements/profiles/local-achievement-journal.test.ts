import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveObservedAchievements } from "./local-achievement-journal.js";

test("confirmed unlock survives empty source and a new process read, without mixing accounts", async () => {
  const root = await mkdtemp(join(tmpdir(), "krysta-journal-"));
  try {
    const locked = [{id:"65043-7", unlocked:false, completionDate:null as string|null},{id:"65043-8",unlocked:false,completionDate:null as string|null}];
    const earned = [{ ...locked[0], unlocked:true, completionDate:"2026-07-26T12:00:00Z" }, locked[1]];
    assert.equal((await saveObservedAchievements(root,"account-a",earned,()=>true))[0].unlocked,true);
    const recovered = await saveObservedAchievements(root,"account-a",locked,()=>true);
    assert.deepEqual(recovered.map(x=>x.unlocked),[true,false]);
    assert.deepEqual((await saveObservedAchievements(root,"account-b",locked,()=>true)).map(x=>x.unlocked),[false,false]);
    const dirs = await readdir(join(root,"achievement-profiles","black-flag-resynced"));
    assert.equal(dirs.length,2);
    for (const name of dirs) {
      const data = JSON.parse(await readFile(join(root,"achievement-profiles","black-flag-resynced",name,"achievements.json"),"utf8"));
      assert.equal(data.version,1);
      assert.equal(data.scope,name);
    }
    await assert.rejects(saveObservedAchievements(root,"account-a",locked,()=>false));
  } finally { await rm(root,{recursive:true,force:true}); }
});
