//! Local, immutable copies of discovered saves. Originals are never modified.
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::{context, ctx::Ctx, model::GameId, snapshot};

#[derive(Serialize)]
struct Entry {
    original_path: String,
    stored_file: String,
    sha256: String,
    size_bytes: u64,
}

#[derive(Serialize)]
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

#[cfg(test)]
mod tests {
    use super::*;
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
