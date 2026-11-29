import assert from "node:assert/strict";
import { test } from "node:test";
import type { Game } from "@types";
import {
  getAutomaticStoryProgress,
  queueAutomaticStoryProgress,
  refreshQueuedStoryProgress,
  setStorySaveFolder,
} from "./automatic-story-progress.js";

test("retired story progress remains inactive even when legacy callers request a scan", async () => {
  const game: Game = {
    shop: "steam",
    objectId: "10",
    title: "Example",
    remoteId: null,
    iconUrl: null,
    libraryHeroImageUrl: null,
    logoImageUrl: null,
    lastTimePlayed: null,
    playTimeInMilliseconds: 0,
    isDeleted: false,
  };
  queueAutomaticStoryProgress(game);
  refreshQueuedStoryProgress();
  const view = await getAutomaticStoryProgress(game, true);
  assert.equal(view.automatic, null);
  assert.equal(view.automaticStatus, "not-found");
  assert.equal(view.lastSaveAt, null);
  assert.equal(view.canSelectSaveFolder, false);
  assert.equal(view.shouldRefreshSave, undefined);
  assert.deepEqual(await setStorySaveFolder(game, "unused"), view);
});
