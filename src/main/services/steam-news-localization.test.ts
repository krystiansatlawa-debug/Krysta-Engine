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
