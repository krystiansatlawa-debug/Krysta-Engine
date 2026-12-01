import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fltObservationKey, hasNewFltMarkers, readFltAchievementMarkers } from "./flt-achievement-markers.js";

test("first nonempty observation and newly created markers are changes", () => {
  assert.equal(hasNewFltMarkers(undefined, new Set()), false);
  assert.equal(hasNewFltMarkers(undefined, new Set(["ACH_ONE"])), true);
  assert.equal(hasNewFltMarkers(new Set(["ACH_ONE"]), new Set(["ACH_ONE"])), false);
  assert.equal(hasNewFltMarkers(new Set(["ACH_ONE"]), new Set(["ACH_ONE", "ACH_TWO"])), true);
  assert.equal(hasNewFltMarkers(new Set(["ACH_ONE"]), new Set()), false);
});

test("observation cache is isolated between games sharing a folder", () => {
  assert.notEqual(fltObservationKey("steam:1", "folder"), fltObservationKey("steam:2", "folder"));
});

test("local markers preserve filesystem time and ignore folders and incidental files", () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "krysta-flt-"));
  try {
    const marker = path.join(folder, "ACH_ONE");
    fs.writeFileSync(marker, "");
    const timestamp = new Date("2020-01-02T03:04:05Z");
    fs.utimesSync(marker, timestamp, timestamp);
    fs.mkdirSync(path.join(folder, "not-an-achievement"));
    fs.writeFileSync(path.join(folder, "desktop.ini"), "");
    fs.writeFileSync(path.join(folder, "pending.tmp"), "");
    assert.deepEqual(readFltAchievementMarkers(folder), [{ name: "ACH_ONE", unlockTime: timestamp.getTime() }]);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
