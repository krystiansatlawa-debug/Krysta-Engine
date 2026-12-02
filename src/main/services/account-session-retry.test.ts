import assert from "node:assert/strict";
import { test } from "node:test";
import { retryAccountRead } from "./account-session-retry.js";

test("temporary read error retries once", async () => {
  let calls = 0;
  const result = await retryAccountRead(async () => new Response(null, {status: ++calls === 1 ? 503 : 200}), async () => {}, () => true);
  assert.equal(result.status, 200);
  assert.equal(calls, 2);
});
test("401, 403 and 429 are not retried as transport failures", async () => {
  for (const status of [401,403,429]) {
    let calls = 0;
    const result = await retryAccountRead(async () => { calls++; return new Response(null,{status}); }, async () => {}, () => true);
    assert.equal(result.status, status);
    assert.equal(calls,1);
  }
});
test("account change cancels retry", async () => {
  let current = true, calls = 0;
  await assert.rejects(retryAccountRead(async () => { calls++; throw Error("network"); }, async () => { current = false; }, () => current), /Account changed/);
  assert.equal(calls,1);
});
