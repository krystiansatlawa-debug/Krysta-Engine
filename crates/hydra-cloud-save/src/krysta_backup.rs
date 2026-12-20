//! Local, immutable copies of discovered saves. Originals are never modified.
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

fn copy_verified(
    source: &Path,
    destination: &Path,
    expected_hash: &str,
    expected_size: u64,
) -> Result<(), String> {
    let meta = fs::symlink_metadata(source).map_err(|e| e.to_string())?;
    if !meta.file_type().is_file() || meta.len() != expected_size {
        return Err("Save changed or is not a regular file".into());
    }
    let mut input = File::open(source).map_err(|e| e.to_string())?;
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)
        .map_err(|e| e.to_string())?;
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
    output.sync_all().map_err(|e| e.to_string())?;
    if size != expected_size || format!("{:x}", hash.finalize()) != expected_hash {
        return Err("Save changed during backup".into());
    }
    Ok(())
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

/// Restore only paths that the current save discovery still identifies for this game.
/// A fresh backup is created before replacing any existing files.
pub fn restore(ctx: &Ctx, game: &GameId, id: &str) -> Result<PathBuf, String> {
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
    let mut staged = Vec::new();
    let result: Result<PathBuf, String> = (|| {
        for entry in &manifest.files {
            let target = PathBuf::from(&entry.original_path);
            let parent = target.parent().ok_or("Invalid save path")?;
            let temp = parent.join(format!(".krysta-{}.tmp", uuid::Uuid::new_v4()));
            staged.push((temp.clone(), target));
            copy_verified(
                &dir.join(&entry.stored_file),
                &temp,
                &entry.sha256,
                entry.size_bytes,
            )?;
        }
        if ctx.game_running(game) {
            return Err("Game started during restore".into());
        }
        for (temp, target) in &staged {
            fs::rename(temp, target).map_err(|e| format!("Restore failed: {e}"))?;
        }
        Ok(safety_backup.clone())
    })();
    for (temp, _) in staged {
        let _ = fs::remove_file(temp);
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

pub fn backup_fingerprint(dir: &Path) -> Result<String, String> {
    let manifest = read_manifest(dir)?;
    Ok(fingerprint(manifest.files.iter().map(|f|
        (f.original_path.as_str(), f.sha256.as_str(), f.size_bytes))))
}

#[cfg(test)]
mod fingerprint_tests {
    use super::*;
    #[test]
    fn fingerprint_ignores_order_but_detects_changes() {
        let a = fingerprint([("a", "1", 2), ("b", "2", 3)].into_iter());
        assert_eq!(a, fingerprint([("b", "2", 3), ("a", "1", 2)].into_iter()));
        assert_ne!(a, fingerprint([("a", "3", 2), ("b", "2", 3)].into_iter()));
    }
}
