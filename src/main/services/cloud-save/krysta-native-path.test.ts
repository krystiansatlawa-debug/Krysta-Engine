import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { canonicalHydraSaveSource, nativePathKey } from "./krysta-native-path.js";

test("Windows native canonical prefixes identify the same drive and UNC paths", () => {
  assert.equal(nativePathKey("\\\\?\\C:\\Users\\Player\\slot.sav", true), nativePathKey("c:/users/player/slot.sav", true));
  assert.equal(nativePathKey("\\\\?\\UNC\\server\\share\\slot.sav", true), nativePathKey("\\\\server\\share\\slot.sav", true));
  assert.notEqual(nativePathKey("C:\\save\\slot.sav", true), nativePathKey("D:\\save\\slot.sav", true));
});

test("accepts approved directory aliases and rejects nested escapes", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "krysta-path-")));
  try {
    const actual = path.join(temp, "actual");
    const outside = path.join(temp, "outside");
    const alias = path.join(temp, "alias");
    await fs.mkdir(actual);
    await fs.mkdir(outside);
    await fs.writeFile(path.join(actual, "slot.sav"), "save");
    await fs.writeFile(path.join(outside, "slot.sav"), "outside");
    await fs.symlink(actual, alias, process.platform === "win32" ? "junction" : "dir");
    assert.equal(nativePathKey(await canonicalHydraSaveSource(path.join(alias, "slot.sav"), alias)), nativePathKey(path.join(actual, "slot.sav")));
    await fs.symlink(outside, path.join(actual, "escape"), process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(canonicalHydraSaveSource(path.join(alias, "escape", "slot.sav"), alias), /Redirected Hydra save source/);
    await assert.rejects(canonicalHydraSaveSource(path.join(actual, "escape", "slot.sav"), actual), /Redirected Hydra save source/);
  } finally {
    await fs.rm(temp, {recursive:true, force:true});
  }
});
