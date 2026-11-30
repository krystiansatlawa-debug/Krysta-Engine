import assert from "node:assert/strict";
import { test } from "node:test";
import type { LocalGameSnapshotContext, CloudSaveSyncAnchor } from "@types";
import { buildPrivateNativeEnvelope, readPrivateNativeEnvelope, planPrivateNativePreLaunch } from "./krysta-native-snapshot-transport.js";

const variantId = "1".repeat(64);
const file = {
  variantId,
  rawPath: "<winAppData>/Example",
  relativePath: "slot.sav",
  hash: "a".repeat(64),
  sizeBytes: 4,
  lastModifiedAt: "2026-07-22T10:00:00.000Z",
};
const snapshot = {
  files: [file],
  variants: [{ variantId, kind: "default" as const }],
  customPathRawPaths: [],
  sourceFiles: [{ ...file, absolutePath: "C:/Example/slot.sav" }],
};
const entry = { name: "0", original: "C:/Example/slot.sav", size: 4, sha256: file.hash };
const id = "a".repeat(8) + "-aaaa-aaaa-aaaa-" + "a".repeat(12);
const build = () => buildPrivateNativeEnvelope(snapshot, "steam", "42", id, [entry], path => path.toLowerCase())!;

test("round-trips the native identities without changing the existing private snapshot payload", () => {
  const result = readPrivateNativeEnvelope(JSON.parse(JSON.stringify(build())), id, "steam", "42", [entry]);
  assert.deepEqual(result.byName.get("0"), file);
  assert.equal(result.manifest.snapshot.objectId, "42");
});
test("rejects foreign games, modified blobs and unsafe relative paths", () => {
  assert.throws(() => readPrivateNativeEnvelope(build(), id, "steam", "43", [entry]));
  assert.throws(() => readPrivateNativeEnvelope(build(), id, "steam", "42", [{ ...entry, sha256: "b".repeat(64) }]));
  const altered = build();
  altered.manifest.files[0] = { ...file, relativePath: "../slot.sav" };
  assert.throws(() => readPrivateNativeEnvelope(altered, id, "steam", "42", [entry]));
});
test("rejects copying data that changed after native scan", () => {
  assert.throws(() => buildPrivateNativeEnvelope(snapshot, "steam", "42", id, [{ ...entry, size: 5 }], path => path));
});
test("does not create ambiguous portable metadata for duplicate physical sources", () => {
  assert.equal(buildPrivateNativeEnvelope({...snapshot, sourceFiles: [...snapshot.sourceFiles, ...snapshot.sourceFiles]}, "steam", "42", id, [entry], path => path), undefined);
});

const localContext = (files: typeof snapshot.files): LocalGameSnapshotContext =>
  ({...snapshot, files, sourceFiles: [], coverage: []}) as unknown as LocalGameSnapshotContext;
const remoteManifest = build().manifest;
const anchor: CloudSaveSyncAnchor = {
  schemaVersion: 4, environmentId: "test", baseSnapshotId: id, baseVersion: 1,
  baseAggregateHash: "c".repeat(64), entries: [file],
  unresolvedRemoteEntryIds: [], updatedAt: file.lastModifiedAt,
};
test("uses native merge to distinguish identical, absent and divergent saves", () => {
  assert.equal(planPrivateNativePreLaunch(localContext([file]), remoteManifest, null), "same");
  assert.equal(planPrivateNativePreLaunch(localContext([]), remoteManifest, null), "restore");
  const changed = {...file, hash:"b".repeat(64)};
  assert.equal(planPrivateNativePreLaunch(localContext([changed]), remoteManifest, null), "conflict");
  assert.equal(planPrivateNativePreLaunch(localContext([changed]), remoteManifest, anchor), "local-ahead");
  assert.equal(planPrivateNativePreLaunch(localContext([file]), {...remoteManifest, files:[changed]}, anchor), "restore");
});
test("never automatically restores a remote version on top of extra local progress", () => {
  const extra = {...file, relativePath:"extra.sav"};
  assert.equal(planPrivateNativePreLaunch(localContext([extra]), remoteManifest, null), "conflict");
});
