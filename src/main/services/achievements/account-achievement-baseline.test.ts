import assert from "node:assert/strict";
import { test } from "node:test";
import type { UserAchievement } from "@types";
import { advanceAccountBaseline } from "./account-achievement-baseline.js";

const now = 1760000000000;
const row = (name: string, unlockTime: number | null): UserAchievement => ({
  name, displayName: name, icon: "", icongray: "", hidden: false, unlocked: true, unlockTime,
});
test("silent initial read, exactly one live unlock and no historical duplicates", () => {
  const first = advanceAccountBaseline(undefined, "a", [row("old", now - 1000)], now);
  assert.deepEqual(first.fresh, []);
  const second = advanceAccountBaseline(first.baseline, "a", [row("old", now - 1000), row("new", now + 5000), row("historical", now - 90000)], now + 15000);
  assert.deepEqual(second.fresh.map(x => x.name), ["new"]);
  const third = advanceAccountBaseline(second.baseline, "a", [row("new", now + 5000)], now + 30000);
  assert.deepEqual(third.fresh, []);
});
test("account changes reset the baseline but slow reads preserve recent session unlocks", () => {
  const initial = advanceAccountBaseline(undefined, "a", [], now);
  assert.deepEqual(advanceAccountBaseline(initial.baseline, "b", [row("new", now + 1000)], now + 2000).fresh, []);
  const slow = advanceAccountBaseline(initial.baseline, "a", [row("new", now + 65000), row("stale", now + 1000)], now + 130000);
  assert.deepEqual(slow.fresh.map(x => x.name), ["new"]);
  assert.deepEqual(advanceAccountBaseline(slow.baseline, "a", [row("new", now + 65000)], now + 145000).fresh, []);
});
test("Epic same-name achievements in different sets are distinct", () => {
  const a = { ...row("same", now), externalSetId: "A", externalId: "same" };
  const b = { ...row("same", now + 5000), externalSetId: "B", externalId: "same" };
  const initial = advanceAccountBaseline(undefined, "epic", [a], now);
  assert.deepEqual(advanceAccountBaseline(initial.baseline, "epic", [a,b], now + 15000).fresh, [b]);
});

test("a provider may publish an unlock one polling cycle late", () => {
  const first = advanceAccountBaseline(undefined, "a", [], now);
  const second = advanceAccountBaseline(first.baseline, "a", [], now + 15000);
  const third = advanceAccountBaseline(second.baseline, "a", [row("delayed", now + 1000)], now + 30000);
  assert.deepEqual(third.fresh.map(x => x.name), ["delayed"]);
});
