import type { GameShop, LocalGameSnapshotContext, RestoreManifestResponse, SnapshotFile } from "@types";
import { cloudSaveFileKey, validateRestoreManifest } from "./cloud-save-contract.js";
import { mergeUserVariantSnapshots } from "./merge-user-variant-snapshots.js";
import type { CloudSaveSyncAnchor } from "@types";

type BackupEntry = { name: string; original: string; size: number; sha256?: string };
type NativeEnvelope = {
  manifest: RestoreManifestResponse;
  entries: { name: string; key: string }[];
};

export function buildPrivateNativeEnvelope(
  snapshot: Pick<LocalGameSnapshotContext, "files" | "variants" | "customPathRawPaths"> & {
    sourceFiles: Pick<LocalGameSnapshotContext["sourceFiles"][number], "absolutePath" | "variantId" | "rawPath" | "relativePath">[];
  },
  shop: GameShop,
  objectId: string,
  id: string,
  entries: BackupEntry[],
  normalize: (path: string) => string
): NativeEnvelope | undefined {
  // A private legacy snapshot stores one blob per physical path. Do not
  // invent a portable identity when Hydra maps multiple entries to one file.
  const sourceByPath = new Map<string, string>();
  for (const source of snapshot.sourceFiles) {
    const path = normalize(source.absolutePath);
    if (sourceByPath.has(path)) return undefined;
    sourceByPath.set(path, cloudSaveFileKey(source));
  }
  if (sourceByPath.size !== entries.length || snapshot.files.length !== entries.length)
    return undefined;
  const byKey = new Map(snapshot.files.map(file => [cloudSaveFileKey(file), file]));
  const mapped = entries.map(entry => {
    const key = sourceByPath.get(normalize(entry.original));
    const file = key === undefined ? undefined : byKey.get(key);
    if (!key || !file || file.hash !== entry.sha256 || file.sizeBytes !== entry.size)
      throw Error("KRYSTA_INTEGRITY: Native snapshot changed during backup");
    return { name: entry.name, key };
  });
  const manifest = validateRestoreManifest({
    snapshot: { id, version: 1, shop, objectId },
    variants: snapshot.variants,
    files: snapshot.files,
    customPathRawPaths: snapshot.customPathRawPaths,
  });
  return { manifest, entries: mapped };
}

export function readPrivateNativeEnvelope(
  value: unknown,
  id: string,
  shop: GameShop,
  objectId: string,
  entries: BackupEntry[]
): { manifest: RestoreManifestResponse; byName: Map<string, SnapshotFile> } {
  if (!value || typeof value !== "object") throw Error("Invalid native snapshot");
  const envelope = value as NativeEnvelope;
  const manifest = validateRestoreManifest(envelope.manifest);
  if (manifest.snapshot.id !== id || manifest.snapshot.shop !== shop ||
      manifest.snapshot.objectId !== objectId || manifest.files.length !== entries.length ||
      !Array.isArray(envelope.entries) || envelope.entries.length !== entries.length)
    throw Error("Native snapshot game or file count mismatch");
  const files = new Map(manifest.files.map(file => [cloudSaveFileKey(file), file]));
  const byName = new Map<string, SnapshotFile>();
  const used = new Set<string>();
  const backupByName = new Map(entries.map(entry => [entry.name, entry]));
  if (backupByName.size !== entries.length) throw Error("Duplicate backup name");
  for (const item of envelope.entries) {
    const entry = backupByName.get(item.name);
    const file = files.get(item.key);
    if (!entry || !file || used.has(item.key) || byName.has(item.name) ||
        file.hash !== entry.sha256 || file.sizeBytes !== entry.size)
      throw Error("Native snapshot blob mismatch");
    byName.set(item.name, file);
    used.add(item.key);
  }
  return { manifest, byName };
}

/** Use Hydra's three-way merge, but do not delete saves or automatically
 * overwrite divergent local progress in the private history transport. */
export function planPrivateNativePreLaunch(
  local: LocalGameSnapshotContext,
  remote: RestoreManifestResponse,
  base: CloudSaveSyncAnchor | null
): "same" | "local-ahead" | "restore" | "conflict" {
  const merge = mergeUserVariantSnapshots({
    local, remoteVariants: remote.variants, remoteFiles: remote.files,
    base, direction: "restore-only",
  });
  const remoteById = new Map(remote.files.map(file => [cloudSaveFileKey(file), file]));
  const matchesRemote = (file: SnapshotFile) => {
    const other = remoteById.get(cloudSaveFileKey(file));
    return other?.hash === file.hash && other.sizeBytes === file.sizeBytes;
  };
  if (local.files.length === remote.files.length && local.files.every(matchesRemote)) return "same";
  if (merge.conflicts.length || merge.deleteLocalEntryIds.length || merge.deleteRemoteEntryIds.length)
    return "conflict";
  const restoreIds = new Set(merge.restoreEntryIds);
  const localById = new Map(local.files.map(file => [cloudSaveFileKey(file), file]));
  const remoteCovered = remote.files.every(file => {
    const entryId = cloudSaveFileKey(file);
    const existing = localById.get(entryId);
    return (existing?.hash === file.hash && existing.sizeBytes === file.sizeBytes) || restoreIds.has(entryId);
  });
  if (restoreIds.size && remoteCovered && merge.files.length === remote.files.length &&
      merge.files.every(matchesRemote)) return "restore";
  if (!restoreIds.size && local.files.length && !merge.partial) return "local-ahead";
  return "conflict";
}
