import assert from "node:assert/strict";
import { test } from "node:test";
import { presentEpicAccountAchievements } from "./account-achievement-presentation.js";
const def = (set: string) => ({ name: "same", displayName: set, externalSetId: set, externalId: "same", icon: "", icongray: "", hidden: false });
const award = { externalSetId: "B", externalId: "same", unlockTime: "2026-01-01T00:00:00.000Z" };
test("Epic unlocks match the exact achievement set and not a shared name", () => {
  const rows = presentEpicAccountAchievements([def("A"), def("B")], [award], "namespace:game");
  assert.equal(rows[0].displayName, "B");
  assert.equal(rows[0].unlocked, true);
  assert.equal(rows[0].source, "epic");
  assert.equal(rows[1].unlocked, false);
});
test("unmatched Epic unlocks cannot become a false zero", () => {
  assert.throws(() => presentEpicAccountAchievements([def("A")], [award], "namespace:game"), /matched/);
});
test("confirmed zero remains zero", () => {
  assert.equal(presentEpicAccountAchievements([def("A")], [], "namespace:game")[0].unlocked, false);
});
