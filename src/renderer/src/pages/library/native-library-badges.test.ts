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

test("verified Ubisoft installation retains its badge with a Steam catalogue identity", () => {
  const local = { shop: "steam", objectId: "123", ubisoftInstallPath: "C:/Ubisoft/Game", ubisoftLauncherId: "456" };
  assert.equal(getLibraryPresentationBadgeSource(local), "ubisoft");
  assert.equal(getLibraryNativeBadgeSources({ ...local, ubisoftLauncherId: undefined }).ubisoft, false);
  assert.equal(getLibraryNativeBadgeSources({ ...local, hasActiveSteamImport: true }).ubisoft, false);
});
test("grouped games retain verified Ubisoft membership alongside official Steam imports", () => {
  const steam = { shop: "steam", objectId: "123", hasActiveSteamImport: true };
  const ubisoft = { shop: "custom", objectId: "ubisoft-456" };
  const grouped = { ...steam, members: [steam, ubisoft] };
  assert.equal(getLibraryPresentationBadgeSource(grouped), "steam");
  assert.equal(getLibraryNativeBadgeSources(grouped).ubisoft, true);
  assert.equal(getLibraryNativeBadgeSources({ ...steam, members: [steam, { ...ubisoft, isDeleted: true }] }).ubisoft, false);
});
