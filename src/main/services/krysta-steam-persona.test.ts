import assert from "node:assert/strict";
import { test } from "node:test";
import { parseLocalSteamPersona, replacePersonaOnly } from "./krysta-steam-persona.js";

test("reads only the most recent Steam public persona", () => {
  const vdf = '"users" { "76561198000000001" { "AccountName" "private" "PersonaName" "Old" "MostRecent" "0" } "76561198000000002" { "AccountName" "secret" "PersonaName" "Łowca 42" "MostRecent" "1" } }';
  assert.equal(parseLocalSteamPersona(vdf), "Łowca 42");
  assert.equal(parseLocalSteamPersona(vdf.replace('"MostRecent" "1"', '"MostRecent" "0"')), null);
  assert.equal(parseLocalSteamPersona(vdf.slice(0, -1)), null);
});

test("changes only SmartSteamEmu persona and preserves CRLF and account ID", () => {
  const original = "[SmartSteamEmu]\r\nPersonaName = Old\r\nSteamIdGeneration = Manual\r\nManualSteamId = 76561198000000001\r\nSeparateStorageByName = 0\r\n; keep comment\r\n";
  assert.equal(replacePersonaOnly(original, "New Name", "smartsteamemu"), original.replace("PersonaName = Old", "PersonaName = New Name"));
  assert.equal(replacePersonaOnly(original.replace("ByName = 0", "ByName = 1"), "New Name", "smartsteamemu"), null);
  assert.equal(replacePersonaOnly(original.replace("Generation = Manual", "Generation = PersonaName"), "New Name", "smartsteamemu"), null);
  assert.equal(replacePersonaOnly(original + "RemoteStoragePath = custom\r\n", "New Name", "smartsteamemu"), null);
  assert.equal(replacePersonaOnly(original, "New\nAccountId=0", "smartsteamemu"), null);
  assert.equal(replacePersonaOnly(original, "Old", "smartsteamemu"), null);
});

test("changes only the name in existing steam_emu settings with explicit account ID", () => {
  const original = "[Settings]\nAccountId=12345\nUserName=Old\nLanguage=polish\n[Other]\nUserName=Leave Alone\n";
  assert.equal(replacePersonaOnly(original, "New", "steam-emu"), original.replace("UserName=Old", "UserName=New"));
  assert.equal(replacePersonaOnly(original.replace("AccountId=12345", "#AccountId=0"), "New", "steam-emu"), null);
  assert.equal(replacePersonaOnly(original.replace("AccountId=12345", "AccountId=0"), "New", "steam-emu"), null);
  assert.equal(replacePersonaOnly(original.replace("UserName=Old", "UserName=Old\nUserName=Other"), "New", "steam-emu"), null);
});
