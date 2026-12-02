import assert from "node:assert/strict";
import { test } from "node:test";
import { parseUbisoftSpool, applyVerifiedSpool } from "./ubisoft-spool.js";
import { resolveResyncedProduct } from "./black-flag-resynced.js";

const stamp = 1785000000;
const now = stamp * 1000 + 1000;
function encode(n: number) {
  const bytes: number[] = [];
  do {
    const digit = n % 128;
    n = Math.floor(n / 128);
    bytes.push(digit + (n ? 128 : 0));
  } while (n);
  return Buffer.from(bytes);
}
function message(tag: number, body: Buffer) {
  return Buffer.concat([encode(tag), encode(body.length), body]);
}
const record = (id: number, time: number) => message(10, Buffer.concat([
  message(10, Buffer.concat([encode(8), encode(id)])),
  encode(16), encode(time),
]));
test("Resynced is distinct from the original release", () => {
  assert.equal(resolveResyncedProduct("Assassin’s Creed Black Flag Resynced", "65043"), "65043");
  assert.equal(resolveResyncedProduct("Assassin's Creed Black Flag Resynced", "opaque", "66088"), "66088");
  assert.equal(resolveResyncedProduct("Assassin's Creed IV Black Flag", "273"), null);
});
test("decode exact spool records, deduplicate and reject truncated data", () => {
  const bytes = Buffer.concat([record(7, stamp), record(7, stamp), record(8, stamp * 1000)]);
  assert.deepEqual([...parseUbisoftSpool(bytes, now)], [["7", stamp * 1000], ["8", stamp * 1000]]);
  assert.throws(() => parseUbisoftSpool(bytes.subarray(0, bytes.length - 1), now));
});
test("only unambiguous exact objective IDs may be applied", () => {
  const items = ["7", "8", "8", "9"].map(objectiveId => ({ objectiveId, unlocked: false, completionDate: null as string | null }));
  const mapped = applyVerifiedSpool(items, new Map([["7", stamp * 1000], ["8", stamp * 1000], ["10", stamp * 1000]]));
  assert.deepEqual(mapped.map(x => x.unlocked), [true, false, false, false]);
  assert.equal(items[0].unlocked, false);
});
