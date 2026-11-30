import assert from "node:assert/strict";
import { test } from "node:test";
import type { LudusaviBackup, LudusaviScanChange } from "@types";
import { isKrystaSaveCandidate, stripWindowsSavePathPrefix, mapRelocatedSaveFiles, profileGameFolderMatches, isProfileSaveDirectory, isProfileProgressFile, selectLudusaviSaveFiles, selectAlternateGameSaveFiles, identifySaveFormat, compareSaveFormats } from "./krysta-save-discovery.js";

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

test("alternate manifests isolate exact Steam app IDs and ignore metadata", () => {
  const data = fixture({ "Goldberg (Emulator)": { ...processed, files: {
    "C:/Users/User/AppData/Roaming/Goldberg SteamEmu Saves/123/remote/slot.dat": processed,
    "C:/Users/User/AppData/Roaming/Goldberg SteamEmu Saves/1234/remote/slot.dat": processed,
    "C:/Users/User/AppData/Roaming/Goldberg SteamEmu Saves/123/remote/achievements.json": processed,
  } } });
  assert.deepEqual(selectAlternateGameSaveFiles(data, "123"), [
    "C:/Users/User/AppData/Roaming/Goldberg SteamEmu Saves/123/remote/slot.dat"
  ]);
  assert.deepEqual(selectAlternateGameSaveFiles(data, ""), []);
});

test("save format recognition distinguishes known containers", () => {
  assert.equal(identifySaveFormat(Buffer.from("GVAS")), "gvas");
  assert.equal(identifySaveFormat(Buffer.from("SQLite format 3\0")), "sqlite");
  assert.equal(identifySaveFormat(Buffer.from('{"progress":42}')), "json");
  assert.equal(identifySaveFormat(Buffer.from('<?xml version="1.0"?>')), "xml");
  assert.equal(identifySaveFormat(Uint8Array.from([0x1f,0x8b])), "gzip");
  assert.equal(identifySaveFormat(Uint8Array.from([0x50,0x4b,3,4])), "zip");
  assert.equal(compareSaveFormats(Buffer.from("GVAS"), Buffer.from('{"progress":42}')), "mismatch");
  assert.equal(compareSaveFormats(Buffer.from('{"progress":42}'), Buffer.from('{"progress":1}')), "matching-container");
  assert.equal(compareSaveFormats(Buffer.from("GVAS"), Uint8Array.from([1,2,3])), "unknown");
});

test("Windows profile aliases match only the intended game", () => {
  assert.equal(profileGameFolderMatches("RoadCraft", "RoadCraftGame"), true);
  assert.equal(profileGameFolderMatches("Call of Duty: World at War", "CoDWaW"), true);
  assert.equal(profileGameFolderMatches("Red Dead Redemption 2", "Red Dead Redemption 2"), true);
  assert.equal(profileGameFolderMatches("Red Dead Redemption 2", "Red Dead Redemption"), false);
  assert.equal(profileGameFolderMatches("Assassin’s Creed Black Flag Resynced", "Assassin's Creed Black Flag Resynced"), true);
  assert.equal(profileGameFolderMatches("RoadCraft", "RoadCraftGame2"), false);
});

test("profile discovery recognizes progress without accepting graphics settings", () => {
  assert.equal(isProfileSaveDirectory("save"), true);
  assert.equal(isProfileSaveDirectory("Saved Games"), true);
  assert.equal(isProfileSaveDirectory("config"), false);
  assert.equal(isProfileProgressFile("Red Dead Redemption 2", "C:/Documents/Rockstar Games/Red Dead Redemption 2/Profiles/ABC/SRDR30000"), true);
  assert.equal(isProfileProgressFile("Call of Duty: World at War", "C:/AppData/Local/Activision/CoDWaW/players/profiles/player/savegame.svg"), true);
  assert.equal(isProfileProgressFile("Red Dead Redemption 2", "C:/Documents/Rockstar Games/Red Dead Redemption 2/Profiles/ABC/settings.json"), false);
});

test("recognizes portable game save names without treating arbitrary data as progress", () => {
  for (const name of ["autosave.dat","quicksave.bin","ManualSave_2.json","slot 1.dat"]) {
    assert.equal(isKrystaSaveCandidate("/game/"+name,false),true,name);
  }
  for(const name of ["Game Saves","GameSaveData","SaveGame"])assert.equal(isProfileSaveDirectory(name),true,name);
  assert.equal(isKrystaSaveCandidate("/game/data.bin",false),false);
  assert.equal(isKrystaSaveCandidate("/game/saves/.steam-cloud-state.json",true),false);
});

test("Windows canonical native paths match ordinary drive and UNC paths",()=>{
  assert.equal(stripWindowsSavePathPrefix("//?/C:/Users/Test/Saves/slot.sav"),"C:/Users/Test/Saves/slot.sav");
  assert.equal(stripWindowsSavePathPrefix("\\\\?\\UNC\\server\\share\\slot.sav"),"//server/share/slot.sav");
  const original="//?/C:/Users/Test/Saves/slot.sav";
  const local="C:\\Users\\Test\\Saves\\slot.sav";
  assert.equal(mapRelocatedSaveFiles([original],[local],true)?.get(original),local);
});
