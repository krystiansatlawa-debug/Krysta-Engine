import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyAchievementFilePath, inspectAchievementFilePaths } from "./achievement-file-preview.js";

test("recognizes exact candidate names in both path styles", () => {
  assert.equal(classifyAchievementFilePath("game/achievements.json"), "achievement");
  assert.equal(classifyAchievementFilePath("game\\Profile\\Achievements.Bin"), "achievement");
  assert.equal(classifyAchievementFilePath("game/user_stats.ini"), "statistics");
});
test("does not mistake unrelated assets or a folder for a source", () => {
  for (const path of ["achievement_icon.png", "achievements/readme.txt", "achievement.dll", "achievement.json.bak", "stats/level.dat"])
    assert.equal(classifyAchievementFilePath(path), null);
});
test("counts visible candidates separately from opaque packages", () => {
  const result = inspectAchievementFilePaths([
    {index:0,path:"game/achievements.json"}, {index:1,path:"game/stats.ini"},
    {index:2,path:"game/data.7z"}, {index:3,path:"game/readme.txt"},
  ]);
  assert.deepEqual([...result.matches], [[0,"achievement"],[1,"statistics"]]);
  assert.equal(result.archiveCount,1);
});
