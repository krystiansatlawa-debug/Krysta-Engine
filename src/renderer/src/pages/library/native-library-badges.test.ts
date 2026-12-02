import assert from "node:assert/strict";
import { test } from "node:test";
import { getLibraryNativeBadgeSources, getLibraryPresentationBadgeSource } from "./library-category.js";

test("verified native source wins over the Steam catalogue", () => {
  const rockstar = { shop: "steam", objectId: "1174180", rockstarAchievementTitle: "rdr2" };
  assert.equal(getLibraryPresentationBadgeSource(rockstar), "rockstar");
  const ubisoft = { shop: "steam", objectId: "242050", ubisoftAchievementObjectId: "ubisoft-273" };
  assert.equal(getLibraryPresentationBadgeSource(ubisoft), "ubisoft");
});
test("official imports keep their original platform badge", () => {
  const game = { shop: "steam", objectId: "1174180", rockstarAchievementTitle: "rdr2", hasActiveSteamImport: true };
  assert.equal(getLibraryPresentationBadgeSource(game), "steam");
  assert.deepEqual(getLibraryNativeBadgeSources(game), {ubisoft:false, rockstar:false});
});
test("native icons require native identity and ignore deleted members", () => {
  assert.equal(getLibraryPresentationBadgeSource({ shop: "steam", objectId: "1174180" }), null);
  const game = { shop: "custom", objectId: "rockstar-rdr2" };
  assert.equal(getLibraryPresentationBadgeSource(game), "rockstar");
  assert.equal(getLibraryPresentationBadgeSource({ ...game, isDeleted: true }), null);
  assert.deepEqual(getLibraryNativeBadgeSources({ shop: "steam", members: [
    game, {shop:"custom",objectId:"ubisoft-273"}
  ]}), {ubisoft:true,rockstar:true});
});
