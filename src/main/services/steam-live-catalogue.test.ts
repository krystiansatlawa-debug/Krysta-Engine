import assert from "node:assert/strict";
import { test } from "node:test";
import { makeSteamCatalogueURL, parseSteamCatalogueRows, parseSteamFeatured, parseSteamMostPlayed } from "./steam-live-catalogue.js";

test("search delegates filtering and pagination to Steam", () => {
  const url = makeSteamCatalogueURL("top", "test & demo", 24, 1695, "polish");
  assert.equal(url.origin, "https://store.steampowered.com");
  assert.equal(url.searchParams.get("term"), "test & demo");
  assert.equal(url.searchParams.get("start"), "24");
  assert.equal(url.searchParams.get("tags"), "1695");
  assert.equal(url.searchParams.get("filter"), "topsellers");
  assert.equal(url.searchParams.get("category1"), "998");
});
test("live catalogue includes user-review and alphabetical sorts and localized featured data", () => {
  assert.equal(makeSteamCatalogueURL("rated", "", 0, null, "polish").searchParams.get("sort_by"), "Reviews_DESC");
  assert.equal(makeSteamCatalogueURL("alphabetical", "", 24, 19, "english").searchParams.get("sort_by"), "Name_ASC");
  const featured = makeSteamCatalogueURL("featured", "", 0, null, "polish");
  assert.equal(featured.pathname, "/api/featured/");
  assert.equal(featured.searchParams.get("cc"), "PL");
  assert.equal(featured.searchParams.get("l"), "polish");
  assert.equal(featured.searchParams.has("start"), false);
});
test("parse only valid Steam app rows without prices or promotion fields", async () => {
  const row = '<a class="search_result_row" href="https://store.steampowered.com/app/123/Game/"><span class="title">Game &amp; More</span><div class="search_released">1 Dec 2026</div><div class="search_price">999 zł</div></a>';
  const items = await parseSteamCatalogueRows(row+row+'<a class="search_result_row" href="https://untrusted.example/app/123/"><span class="title">Wrong</span></a>');
  assert.equal(items.length, 1);
  assert.equal(items[0].title, "Game & More");
  assert.equal(items[0].release, "1 Dec 2026");
  assert.ok(!JSON.stringify(items).includes("999"));
});
test("featured feed strips purchases, prices and duplicate apps", () => {
  const items = parseSteamFeatured({featured_win: [{id:123,name:"Game",type:0,final_price:999},{id:123,name:"Duplicate",type:0},{id:456,name:"Package",type:1}]});
  assert.equal(items.length,1);
  assert.equal(items[0].title,"Game");
  assert.ok(!("final_price" in items[0]));
});

test("most played rows retain player counts and omit price", async () => {
  const games = await parseSteamMostPlayed('<table><tr><td>1</td><td><a href="https://store.steampowered.com/app/123/Game/">Game</a></td><td>999 zł</td><td>1234</td><td>2000</td></tr></table>');
  assert.equal(games[0].players,"1234");
  assert.ok(!JSON.stringify(games).includes("999"));
});
