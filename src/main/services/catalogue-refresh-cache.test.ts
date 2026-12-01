import assert from "node:assert/strict";
import { test } from "node:test";
import { createCatalogueRefreshCache } from "./catalogue-refresh-cache.js";

test("concurrent metadata requests share one read and disk hits suppress redundant refresh", async () => {
  let now = 100;
  let reads = 0;
  const cache = createCatalogueRefreshCache<string>(1000, 100, 4, () => now);
  const fetch = async () => { reads++; return "metadata"; };
  assert.deepEqual(await Promise.all([cache.run("steam:1:pl", fetch), cache.run("steam:1:pl", fetch)]), ["metadata", "metadata"]);
  assert.equal(reads, 1);
  assert.equal(await cache.run("steam:1:pl", fetch, true), null);
  assert.equal(await cache.run("steam:1:en", fetch, true), "metadata");
  now += 1000;
  assert.equal(await cache.run("steam:1:pl", fetch, true), "metadata");
  assert.equal(reads, 3);
});

test("no disk cache still fetches; failures retry after a short cooldown", async () => {
  let now = 100;
  const cache = createCatalogueRefreshCache<string>(1000, 100, 4, () => now);
  await assert.rejects(cache.run("epic:1", async () => { throw Error("offline"); }));
  assert.equal(await cache.run("epic:1", async () => "new", true), null);
  assert.equal(await cache.run("epic:1", async () => "new"), "new");
  await assert.rejects(cache.run("epic:2", async () => { throw Error("offline"); }));
  now += 100;
  assert.equal(await cache.run("epic:2", async () => "recovered", true), "recovered");
});

test("refresh timestamp history is bounded", async () => {
  const cache = createCatalogueRefreshCache<number>(1000, 100, 2, () => 1);
  await cache.run("a", async () => 1);
  await cache.run("b", async () => 2);
  await cache.run("c", async () => 3);
  assert.equal(await cache.run("b", async () => 5, true), null);
  assert.equal(await cache.run("a", async () => 4, true), 4);
});
