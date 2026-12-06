import assert from "node:assert/strict";
import { test } from "node:test";
import { applySteamNewsLocalization } from "./steam-news-localization.js";

test("uses publisher Polish announcement and preserves identifiers, date and patch category", () => {
  const rows = [{id:"1234567890123456789",title:"Patch",contents:"Fixed bug",url:"https://store.steampowered.com/news/",category:"patch",date:100}];
  const event = {appid:440,published:1,hidden:0,announcement_body:{gid:rows[0].id,language:12,headline:"Aktualizacja",body:"Naprawiono błąd [img]{STEAM_CLAN_LOC_IMAGE}/1/test.png[/img]"}};
  const localized = applySteamNewsLocalization(rows,{events:[event]},"440");
  assert.deepEqual(localized,[{...rows[0],title:event.announcement_body.headline,contents:event.announcement_body.body}]);
  for (const invalid of [{...event,appid:441},{...event,hidden:1},{...event,published:0},{...event,announcement_body:{...event.announcement_body,language:0}},{...event,announcement_body:{...event.announcement_body,gid:"999"}},{...event,announcement_body:{...event.announcement_body,body:""}}]) {
    assert.deepEqual(applySteamNewsLocalization(rows,{events:[invalid]},"440"),rows);
  }
  assert.deepEqual(applySteamNewsLocalization(rows,null,"440"),rows);
});


import { parseSteamPolishText, overlaySteamPolishText } from "./achievements/steam-polish-text.js";

test("official Polish achievements preserve stable identifiers and unlock metadata", () => {
  const hash = "a".repeat(40);
  const icon = "https://shared.fastly.steamstatic.com/community_assets/images/apps/418370/" + hash + ".jpg";
  const html = '<html lang="pl"><div class="achieveRow"><img src="' + icon + '"><h3>Ona żyje</h3><h5>Udaj się do Luizjany &amp; wróć.</h5></div></html>';
  const catalogue = [{name:"ACH_1",displayName:"She's Alive",description:"Travel to Louisiana.",icon,icongray:icon,hidden:false,unlocked:true,unlockTime:123}];
  const text = parseSteamPolishText(html,"418370");
  assert.deepEqual(overlaySteamPolishText(catalogue,text),[{...catalogue[0],displayName:"Ona żyje",description:"Udaj się do Luizjany & wróć."}]);
  assert.equal(parseSteamPolishText(html.replace('lang="pl"','lang="en"'),"418370").size,0);
  assert.equal(parseSteamPolishText(html,"418371").size,0);
  assert.deepEqual(overlaySteamPolishText(catalogue,parseSteamPolishText(html+html,"418370")),catalogue);
  const ambiguous = [catalogue[0],{...catalogue[0],name:"ACH_2"}];
  assert.deepEqual(overlaySteamPolishText(ambiguous,text),ambiguous);
});
