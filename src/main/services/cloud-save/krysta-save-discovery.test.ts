import assert from "node:assert/strict";
import { test } from "node:test";
import type { LudusaviBackup, LudusaviScanChange } from "@types";
import { isKrystaSaveCandidate, selectLudusaviSaveFiles } from "./krysta-save-discovery.js";

const processed: LudusaviScanChange = { decision: "Processed", change: "New", bytes: 100 };
const fixture = (games: LudusaviBackup["games"]): LudusaviBackup => ({
  games,
  overall: { totalGames: Object.keys(games).length, totalBytes: 100, processedGames: 1, processedBytes: 100, changedGames: { new: 1, different: 0, same: 0 } },
});

test("does not adopt a single unrelated game's files", () => {
  const data = fixture({ "Other Game": { ...processed, files: { "/other/save.sav": processed } } });
  assert.deepEqual(selectLudusaviSaveFiles(data, ["123", "Target Game"]), []);
});

test("exact game match respects ignored, cancelled and removed files", () => {
  const data = fixture({ "Target Game": { ...processed, files: {
    "/save/slot.sav": processed,
    "/save/ignored.sav": { ...processed, decision: "Ignore" },
    "/save/cancelled.sav": { ...processed, decision: "Cancelled" },
    "/save/removed.sav": { ...processed, change: "Removed" },
  } } });
  assert.deepEqual(selectLudusaviSaveFiles(data, ["target game"]), ["/save/slot.sav"]);
});

test("precise save rules retain binary and extensionless companions", () => {
  for (const file of ["C:/Users/User/Saved Games/Game/SGTA50000", "/games/title/save.dat", "/games/title/profile", "/games/title/progress.json"]) {
    assert.equal(isKrystaSaveCandidate(file, true), true, file);
  }
});

test("filters known cache, config, log and executable files even under save roots", () => {
  for (const file of ["/game/saves/cache/data.dat", "/game/saves/logs/session.txt", "/game/saves/settings.ini", "/game/saves/game.exe", "/game/saves/shadercache/data.bin", "/game/saves/remotecache.vdf", "/game/saves/screenshot.png"]) {
    assert.equal(isKrystaSaveCandidate(file, true), false, file);
    assert.equal(isKrystaSaveCandidate(file, false), false, file);
  }
});

test("broad manifest fallback requires positive save evidence", () => {
  assert.equal(isKrystaSaveCandidate("/game/assets/data.bin", false), false);
  assert.equal(isKrystaSaveCandidate("/game/saves/slot.dat", false), true);
  assert.equal(isKrystaSaveCandidate("/game/slot.sav", false), true);
  assert.equal(isKrystaSaveCandidate("C:\\Users\\User\\Game\\SRDR30000", false), true);
});
