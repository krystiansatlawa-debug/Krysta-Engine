//! Local, immutable copies of discovered saves. Only explicit restores replace originals.
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{context, ctx::Ctx, model::GameId, snapshot};

#[derive(Serialize, Deserialize)]
struct Entry {
    original_path: String,
    stored_file: String,
    sha256: String,
    size_bytes: u64,
}

#[derive(Serialize, Deserialize)]
struct Manifest {
    game: GameId,
    created_at: String,
    files: Vec<Entry>,
}

fn read_verified(
    source: &Path,
    output: &mut impl Write,
    expected_hash: &str,
    expected_size: u64,
) -> Result<(), String> {
    let meta = fs::symlink_metadata(source).map_err(|e| e.to_string())?;
    if !meta.file_type().is_file() || meta.len() != expected_size {
        return Err("Save changed or is not a regular file".into());
    }
    let mut input = File::open(source).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut size = 0u64;
    let mut buf = [0u8; 65536];
    loop {
        let n = input.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        size += n as u64;
        if size > expected_size {
            return Err("Save changed during backup".into());
        }
        hash.update(&buf[..n]);
        output.write_all(&buf[..n]).map_err(|e| e.to_string())?;
    }
    if size != expected_size || format!("{:x}", hash.finalize()) != expected_hash {
        return Err("Save changed during backup".into());
    }
    Ok(())
}

fn copy_verified(
    source: &Path,
    destination: &Path,
    expected_hash: &str,
    expected_size: u64,
) -> Result<(), String> {
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)
        .map_err(|e| e.to_string())?;
    read_verified(source, &mut output, expected_hash, expected_size)?;
    output.sync_all().map_err(|e| e.to_string())
}

fn verify_entry(path: &Path, entry: &Entry) -> Result<(), String> {
    read_verified(path, &mut std::io::sink(), &entry.sha256, entry.size_bytes)
}

/// User-managed locations reuse the existing validated, scoped path store.
/// Removing a location only untracks it; it never deletes the save files.
pub fn custom_locations(ctx: &Ctx, game: &GameId) -> Result<Vec<(String, String)>, String> {
    let context = context::game_context(ctx, game, None).map_err(|e| e.to_string())?;
    let custom_context = crate::custom_path::context_from_path_context(&context.path_context);
    let bindings = crate::custom_path_store::bindings(ctx, game, &custom_context).map_err(|e| e.to_string())?;
    let mut locations: Vec<_> = bindings.ready.into_iter().map(|b| (b.raw_path, b.path)).collect();
    locations.extend(bindings.unresolved.into_iter().map(|b| {
        let label = b.path_hint.unwrap_or_else(|| b.raw_path.clone());
        (b.raw_path, label)
    }));
    Ok(locations)
}

pub fn add_custom_location(ctx: &Ctx, game: &GameId, path: &str) -> Result<(), String> {
    if ctx.game_running(game) { return Err("Game is running".into()); }
    let context = context::game_context(ctx, game, None).map_err(|e| e.to_string())?;
    let custom_context = crate::custom_path::context_from_path_context(&context.path_context);
    let custom = crate::custom_path::encode(path, &custom_context).map_err(|e| e.to_string())?;
    crate::custom_path_store::register_without_overlap(ctx, game, &custom, &context, None, Vec::new(), "pending")
        .map_err(|e| e.to_string())
}

pub fn remove_custom_location(ctx: &Ctx, game: &GameId, raw_path: &str) -> Result<(), String> {
    if ctx.game_running(game) { return Err("Game is running".into()); }
    crate::custom_path_store::remove(ctx, game, raw_path).map_err(|e| e.to_string())
}

pub fn create(ctx: &Ctx, game: &GameId) -> Result<PathBuf, String> {
    if ctx.game_running(game) {
        return Err("Game is running".into());
    }
    let context = context::game_context(ctx, game, None).map_err(|e| e.to_string())?;
    let snap = snapshot::build(ctx, game, &context, None, &[], None).map_err(|e| e.to_string())?;
    if snap.source_files.is_empty() {
        return Err("No saves found".into());
    }
    let root = ctx.user_data.join("KrystaBackups");
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let id = uuid::Uuid::new_v4().to_string();
    let staging = root.join(format!("{id}.partial"));
    let final_dir = root.join(id);
    fs::create_dir(&staging).map_err(|e| e.to_string())?;
    let result = (|| {
        let mut files = Vec::new();
        for (index, source) in snap.source_files.iter().enumerate() {
            let name = format!("{index:08}.save");
            copy_verified(
                Path::new(&source.absolute_path),
                &staging.join(&name),
                &source.hash,
                source.size_bytes,
            )?;
            files.push(Entry {
                original_path: source.absolute_path.clone(),
                stored_file: name,
                sha256: source.hash.clone(),
                size_bytes: source.size_bytes,
            });
        }
        let manifest = Manifest {
            game: game.clone(),
            created_at: chrono::Utc::now().to_rfc3339(),
            files,
        };
        let data = serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?;
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(staging.join("manifest.json"))
            .map_err(|e| e.to_string())?;
        file.write_all(&data)
            .and_then(|_| file.sync_all())
            .map_err(|e| e.to_string())?;
        fs::rename(&staging, &final_dir).map_err(|e| e.to_string())?;
        Ok(final_dir)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&staging);
    }
    result
}

/// Only complete backups inside the application backup directory are accepted.
fn read_manifest(dir: &Path) -> Result<Manifest, String> {
    let path = dir.join("manifest.json");
    let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
    if !meta.file_type().is_file() || meta.len() > 16 * 1024 * 1024 {
        return Err("Invalid backup manifest".into());
    }
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    serde_json::from_slice(&bytes).map_err(|e| e.to_string())
}

#[derive(Clone, Debug)]
pub struct BackupInfo {
    pub id: String,
    pub created_at: String,
    pub files: usize,
}

fn backup_dir(ctx: &Ctx, id: &str) -> Result<PathBuf, String> {
    let parsed = uuid::Uuid::parse_str(id).map_err(|_| "Invalid backup ID")?;
    if parsed.to_string() != id {
        return Err("Invalid backup ID".into());
    }
    let dir = ctx.user_data.join("KrystaBackups").join(id);
    let meta = fs::symlink_metadata(&dir).map_err(|e| e.to_string())?;
    if !meta.file_type().is_dir() {
        return Err("Invalid backup directory".into());
    }
    Ok(dir)
}

pub fn list(ctx: &Ctx, game: &GameId) -> Result<Vec<BackupInfo>, String> {
    let root = ctx.user_data.join("KrystaBackups");
    if !root.exists() {
        return Ok(Vec::new());
    }
    let mut backups = Vec::new();
    for entry in fs::read_dir(root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let id = entry.file_name().to_string_lossy().into_owned();
        let Ok(dir) = backup_dir(ctx, &id) else {
            continue;
        };
        let Ok(manifest) = read_manifest(&dir) else {
            continue;
        };
        if &manifest.game == game {
            backups.push(BackupInfo {
                id,
                created_at: manifest.created_at,
                files: manifest.files.len(),
            });
        }
    }
    backups.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    Ok(backups)
}

fn validate_targets<'a>(
    manifest: &Manifest,
    paths: impl Iterator<Item = &'a str>,
) -> Result<(), String> {
    let allowed: std::collections::HashSet<_> = paths.collect();
    let mut seen = std::collections::HashSet::new();
    for (index, entry) in manifest.files.iter().enumerate() {
        if entry.stored_file != format!("{index:08}.save")
            || !allowed.contains(entry.original_path.as_str())
            || !seen.insert(entry.original_path.as_str())
        {
            return Err("Backup contains an unrecognized save path".into());
        }
    }
    Ok(())
}

struct StagedRestore<'a> {
    target: PathBuf,
    replacement: PathBuf,
    rollback: PathBuf,
    original: &'a Entry,
    desired: &'a Entry,
}

/// All new and original bytes must be staged before this function runs.
/// If a later replacement fails, undo earlier ones in reverse order when
/// doing so cannot overwrite a concurrently modified save.
fn apply_staged(
    staged: &[StagedRestore<'_>],
    running: impl Fn() -> bool,
    mut replace: impl FnMut(&Path, &Path) -> std::io::Result<()>,
) -> Result<(), String> {
    let mut applied = Vec::new();
    let result: Result<(), String> = (|| {
        for entry in staged {
            if running() {
                return Err("Game started during restore".into());
            }
            verify_entry(&entry.target, entry.original)
                .map_err(|e| format!("Save changed before restore: {}: {e}", entry.target.display()))?;
            if running() {
                return Err("Game started during restore".into());
            }
            replace(&entry.replacement, &entry.target)
                .map_err(|e| format!("Restore failed: {}: {e}", entry.target.display()))?;
            applied.push(entry);
        }
        Ok(())
    })();
    if let Err(error) = result {
        let mut rollback_errors = Vec::new();
        for entry in applied.into_iter().rev() {
            let result = if running() {
                Err("Game running; automatic rollback skipped".to_string())
            } else {
                verify_entry(&entry.target, entry.desired).and_then(|_| {
                    if running() {
                        return Err("Game running; automatic rollback skipped".into());
                    }
                    replace(&entry.rollback, &entry.target).map_err(|e| e.to_string())
                })
            };
            if let Err(e) = result {
                rollback_errors.push(format!("{}: {e}", entry.target.display()));
            }
        }
        if rollback_errors.is_empty() {
            return Err(error);
        }
        return Err(format!("{error}. Rollback incomplete: {}", rollback_errors.join("; ")));
    }
    Ok(())
}

/// Restore only paths that the current save discovery still identifies for this game.
/// A fresh, immutable backup is created before replacing any existing files.
/// Failed replacements are rolled back when safe; the backup is always retained.
pub fn restore(ctx: &Ctx, game: &GameId, id: &str) -> Result<PathBuf, String> {
    // Prevent two simultaneous explicit restores from interleaving their writes.
    static RESTORE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = RESTORE_LOCK.lock().map_err(|_| "Restore lock unavailable")?;
    if ctx.game_running(game) {
        return Err("Game is running".into());
    }
    let dir = backup_dir(ctx, id)?;
    let manifest = read_manifest(&dir)?;
    if &manifest.game != game || manifest.files.is_empty() {
        return Err("Backup does not match this game".into());
    }
    let context = context::game_context(ctx, game, None).map_err(|e| e.to_string())?;
    let current =
        snapshot::build(ctx, game, &context, None, &[], None).map_err(|e| e.to_string())?;
    validate_targets(
        &manifest,
        current
            .source_files
            .iter()
            .map(|s| s.absolute_path.as_str()),
    )?;
    let safety_backup = create(ctx, game)?;
    let original_manifest = read_manifest(&safety_backup)
        .map_err(|e| format!("{e}. Safety backup: {}", safety_backup.display()))?;
    let mut staged = Vec::new();
    let result: Result<PathBuf, String> = (|| {
        for entry in &manifest.files {
            let original = original_manifest.files.iter()
                .find(|f| f.original_path == entry.original_path)
                .ok_or("Save no longer appears in the safety backup")?;
            let target = PathBuf::from(&entry.original_path);
            let parent = target.parent().ok_or("Invalid save path")?;
            let replacement = parent.join(format!(".krysta-{}.tmp", uuid::Uuid::new_v4()));
            let rollback = parent.join(format!(".krysta-{}.rollback", uuid::Uuid::new_v4()));
            staged.push(StagedRestore {
                target: target.clone(), replacement: replacement.clone(),
                rollback: rollback.clone(), original, desired: entry,
            });
            copy_verified(
                &dir.join(&entry.stored_file), &replacement, &entry.sha256, entry.size_bytes,
            )?;
            copy_verified(
                &safety_backup.join(&original.stored_file), &rollback,
                &original.sha256, original.size_bytes,
            )?;
        }
        apply_staged(&staged, || ctx.game_running(game), |from, to| fs::rename(from, to))?;
        Ok(safety_backup.clone())
    })();
    for entry in staged {
        let _ = fs::remove_file(entry.replacement);
        let _ = fs::remove_file(entry.rollback);
    }
    result.map_err(|error| format!("{error}. Safety backup: {}", safety_backup.display()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_unrecognized_and_duplicate_targets() {
        let make = |paths: &[&str]| Manifest {
            game: GameId::new("steam", "1"),
            created_at: String::new(),
            files: paths
                .iter()
                .enumerate()
                .map(|(i, path)| Entry {
                    original_path: path.to_string(),
                    stored_file: format!("{i:08}.save"),
                    sha256: String::new(),
                    size_bytes: 0,
                })
                .collect(),
        };
        assert!(validate_targets(&make(&["save"]), ["save"].into_iter()).is_ok());
        assert!(validate_targets(&make(&["other"]), ["save"].into_iter()).is_err());
        assert!(validate_targets(&make(&["save", "save"]), ["save"].into_iter()).is_err());
        let mut bad = make(&["save"]);
        bad.files[0].stored_file = "../outside".into();
        assert!(validate_targets(&bad, ["save"].into_iter()).is_err());
    }

    fn test_entry(path: &Path, bytes: &[u8]) -> Entry {
        Entry {
            original_path: path.to_string_lossy().into_owned(),
            stored_file: "00000000.save".into(),
            sha256: format!("{:x}", Sha256::digest(bytes)),
            size_bytes: bytes.len() as u64,
        }
    }

    #[test]
    fn failed_second_replacement_rolls_back_first() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let a = dir.join("a");
        let b = dir.join("b");
        let new_a = dir.join("new-a");
        let new_b = dir.join("new-b");
        let old_a = dir.join("old-a");
        let old_b = dir.join("old-b");
        for (path, data) in [
            (&a, b"old"), (&b, b"old"), (&new_a, b"new"), (&new_b, b"new"),
            (&old_a, b"old"), (&old_b, b"old"),
        ] {
            fs::write(path, data).unwrap();
        }
        let original_a = test_entry(&a, b"old");
        let original_b = test_entry(&b, b"old");
        let desired_a = test_entry(&a, b"new");
        let desired_b = test_entry(&b, b"new");
        let staged = [
            StagedRestore { target: a.clone(), replacement: new_a, rollback: old_a, original: &original_a, desired: &desired_a },
            StagedRestore { target: b.clone(), replacement: new_b.clone(), rollback: old_b, original: &original_b, desired: &desired_b },
        ];
        let result = apply_staged(&staged, || false, |from, to| {
            if from == new_b.as_path() {
                return Err(std::io::Error::other("simulated replacement failure"));
            }
            fs::rename(from, to)
        });
        assert!(result.unwrap_err().contains("simulated replacement failure"));
        assert_eq!(fs::read(&a).unwrap(), b"old");
        assert_eq!(fs::read(&b).unwrap(), b"old");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn changed_target_is_not_overwritten() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let target = dir.join("save");
        let replacement = dir.join("new");
        let rollback = dir.join("old");
        fs::write(&target, b"external").unwrap();
        fs::write(&replacement, b"new").unwrap();
        fs::write(&rollback, b"old").unwrap();
        let original = test_entry(&target, b"old");
        let desired = test_entry(&target, b"new");
        let staged = [StagedRestore {
            target: target.clone(), replacement, rollback, original: &original, desired: &desired,
        }];
        assert!(apply_staged(&staged, || false, |from, to| fs::rename(from, to)).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"external");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn verifies_copies_without_changing_original() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let source = dir.join("source");
        fs::write(&source, b"save").unwrap();
        let hash = format!("{:x}", Sha256::digest(b"save"));
        assert!(copy_verified(&source, &dir.join("copy"), &hash, 4).is_ok());
        assert!(copy_verified(&source, &dir.join("bad"), "wrong", 4).is_err());
        assert_eq!(fs::read(source).unwrap(), b"save");
        fs::remove_dir_all(dir).unwrap();
    }
}

#[path = "krysta_webdav.rs"]
pub mod webdav;

#[path = "krysta_google.rs"]
pub mod google;

/// Stable content identity for an automatic backup, independent of file order
/// and backup creation time.
fn fingerprint<'a>(files: impl Iterator<Item = (&'a str, &'a str, u64)>) -> String {
    let mut files: Vec<_> = files.collect();
    files.sort_unstable();
    let data = serde_json::to_vec(&files).unwrap_or_default();
    format!("{:x}", Sha256::digest(data))
}

pub fn current_fingerprint(ctx: &Ctx, game: &GameId) -> Result<String, String> {
    if ctx.game_running(game) { return Err("Game is running".into()); }
    let context = context::game_context(ctx, game, None).map_err(|e| e.to_string())?;
    let snap = snapshot::build(ctx, game, &context, None, &[], None).map_err(|e| e.to_string())?;
    if snap.source_files.is_empty() { return Err("No saves found".into()); }
    Ok(fingerprint(snap.source_files.iter().map(|f|
        (f.absolute_path.as_str(), f.hash.as_str(), f.size_bytes))))
}

fn manifest_fingerprint(manifest: &Manifest) -> String {
    fingerprint(manifest.files.iter().map(|f|
        (f.original_path.as_str(), f.sha256.as_str(), f.size_bytes)))
}

pub fn backup_fingerprint(dir: &Path) -> Result<String, String> {
    Ok(manifest_fingerprint(&read_manifest(dir)?))
}

/// A cached backup may have been deleted, truncated or edited since creation.
/// Verify every stored file before treating it as a valid reusable snapshot.
pub fn verified_backup_fingerprint(ctx: &Ctx, game: &GameId, id: &str) -> Result<String, String> {
    let dir = backup_dir(ctx, id)?;
    let manifest = read_manifest(&dir)?;
    verify_backup_files(&dir, &manifest, game)?;
    Ok(manifest_fingerprint(&manifest))
}

fn verify_backup_files(dir: &Path, manifest: &Manifest, game: &GameId) -> Result<(), String> {
    if &manifest.game != game || manifest.files.is_empty() {
        return Err("Backup does not match this game".into());
    }
    validate_targets(manifest, manifest.files.iter().map(|entry| entry.original_path.as_str()))?;
    for entry in &manifest.files {
        verify_entry(&dir.join(&entry.stored_file), entry)?;
    }
    Ok(())
}

#[cfg(test)]
mod fingerprint_tests {
    use super::*;
    #[test]
    fn cached_backup_must_contain_verified_bytes() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let game = GameId::new("steam", "1");
        let manifest = Manifest {
            game: game.clone(), created_at: String::new(),
            files: vec![Entry {
                original_path: "save".into(), stored_file: "00000000.save".into(),
                sha256: format!("{:x}", Sha256::digest(b"good")), size_bytes: 4,
            }],
        };
        let path = dir.join("00000000.save");
        assert!(verify_backup_files(&dir, &manifest, &game).is_err());
        fs::write(&path, b"good").unwrap();
        assert!(verify_backup_files(&dir, &manifest, &game).is_ok());
        fs::write(&path, b"evil").unwrap();
        assert!(verify_backup_files(&dir, &manifest, &game).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn fingerprint_ignores_order_but_detects_changes() {
        let a = fingerprint([("a", "1", 2), ("b", "2", 3)].into_iter());
        assert_eq!(a, fingerprint([("b", "2", 3), ("a", "1", 2)].into_iter()));
        assert_ne!(a, fingerprint([("a", "3", 2), ("b", "2", 3)].into_iter()));
    }
}
