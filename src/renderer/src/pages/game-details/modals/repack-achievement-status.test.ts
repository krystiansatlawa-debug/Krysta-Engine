import assert from "node:assert/strict";
import test from "node:test";
import { getRepackAchievementHint } from "./repack-achievement-status.js";

test("explicit package declarations are hints, not verified support", () => {
  assert.equal(getRepackAchievementHint({title:"Game", achievementSupport:true}), "likely");
  assert.equal(getRepackAchievementHint({title:"Game", achievementSupport:false}), "reported-unavailable");
  assert.equal(getRepackAchievementHint({title:"Game", description:"Achievements supported"}), "likely");
  assert.equal(getRepackAchievementHint({title:"Game", description:"Brak osiągnięć."}), "reported-unavailable");
  assert.equal(getRepackAchievementHint({title:"Game", description:"Obsługa osiągnięć."}), "likely");
  assert.equal(getRepackAchievementHint({title:"Game", description:"Achievements not supported"}), "reported-unavailable");
});

test("missing, ambiguous and contradictory metadata do not imply support", () => {
  assert.equal(getRepackAchievementHint({title:"Game v1.2"}), "unknown");
  assert.equal(getRepackAchievementHint({title:"Game", description:"100 achievements"}), "unknown");
  assert.equal(getRepackAchievementHint({title:"Game", description:{supported:true}}), "unknown");
  assert.equal(getRepackAchievementHint({title:"Game", achievementSupport:true, description:"No achievements"}), "unknown");
});
