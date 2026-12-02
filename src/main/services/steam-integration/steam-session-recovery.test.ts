import assert from "node:assert/strict";
import { test } from "node:test";
import { recoverSteamSession } from "./steam-session-recovery.ts";
import { parseSteamStoreSessionConfig, SteamSessionRequiredError, SteamSessionUnavailableError } from "./steam-store-session-config.ts";

const noop = async () => {};
test("one explicit login redirect can recover automatically", async () => {
  let attempts = 0;
  assert.equal(await recoverSteamSession(async () => {
    if (++attempts === 1) throw new SteamSessionRequiredError();
    return "renewed";
  }, noop), "renewed");
  assert.equal(attempts, 2);
});
test("two explicit logout observations require reconnect", async () => {
  await assert.rejects(recoverSteamSession(async () => { throw new SteamSessionRequiredError(); }, noop), SteamSessionRequiredError);
});
test("mixed temporary and logout errors are not confirmed logout", async () => {
  let attempts = 0;
  await assert.rejects(recoverSteamSession(async () => {
    if (++attempts === 1) throw new SteamSessionUnavailableError();
    throw new SteamSessionRequiredError();
  }, noop), SteamSessionUnavailableError);
});
test("missing config, refresh redirects and missing tokens are temporary errors", () => {
  for (const input of [
    {currentUrl:"https://store.steampowered.com/explore/",userInfoRaw:null,storeConfigRaw:null},
    {currentUrl:"https://login.steampowered.com/jwt/refresh",userInfoRaw:null,storeConfigRaw:null},
    {currentUrl:"https://store.steampowered.com/explore/",userInfoRaw:JSON.stringify({logged_in:true,steamid:"76561199208012825"}),storeConfigRaw:"{}"}
  ]) assert.throws(() => parseSteamStoreSessionConfig(input), SteamSessionUnavailableError);
});
test("cancelled recovery does not retry", async () => {
  const controller = new AbortController();
  let attempts = 0;
  await assert.rejects(recoverSteamSession(async () => {
    attempts++; controller.abort(); throw new SteamSessionRequiredError();
  }, noop, controller.signal), {name:"AbortError"});
  assert.equal(attempts,1);
});
