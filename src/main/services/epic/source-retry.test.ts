import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchEpicWithRetry } from "./source-retry.js";
import { EpicIntegrationError } from "./auth-protocol.js";

test("a successful refresh followed by another 401 does not require account relinking", async () => {
  let calls = 0, refreshes = 0;
  await assert.rejects(fetchEpicWithRetry(async () => { calls++; return new Response(null,{status:401}); }, new AbortController().signal, async () => {refreshes++;}), {code:"source-permission"});
  assert.equal(calls,2);
  assert.equal(refreshes,1);
});
test("revoked refresh credentials still require relinking", async () => {
  await assert.rejects(fetchEpicWithRetry(async () => new Response(null,{status:401}), new AbortController().signal, async () => {throw new EpicIntegrationError("session-expired");}), {code:"session-expired"});
});
