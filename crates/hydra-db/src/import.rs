//! First run: copy the Electron app's data into Hydra's folder.
//!
//! Users who switch keep their library, downloads, preferences, session and
//! UI state without doing anything. The Electron app's database is only read
//! (copied without its `LOCK`), so the Electron app keeps working.

use std::path::{Path, PathBuf};

use crate::local_storage::{self, copy_dir_without_lock};
use crate::{Db, Error, Result, keys};

/// What [`open_or_import`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Origin {
    /// Hydra's database already existed.
    Existing,
    /// Copied from the Electron app's `<userData>/<db name>`.
    Imported {
        from: PathBuf,
        local_storage_entries: usize,
    },
    /// No Electron data found: a fresh install.
    Fresh,
}

/// Opens `<native>/<db name>`, importing from `<electron>/<db name>` first
/// when Hydra has no database yet.
pub fn open_or_import(
    native_dir: &Path,
    electron_dir: Option<&Path>,
    db_name: &str,
) -> Result<(Db, Origin)> {
    let target = native_dir.join(db_name);
    if target.join("CURRENT").exists() {
        return Ok((Db::open(&target)?, Origin::Existing));
    }

    let source = electron_dir.map(|dir| dir.join(db_name));
    let Some(source) = source.filter(|s| s.join("CURRENT").exists()) else {
        return Ok((Db::open(&target)?, Origin::Fresh));
    };

    // Copy into a temporary folder and rename, so a crash mid-copy never
    // leaves a half-imported database that would be taken as "Existing".
    let staging = native_dir.join(format!("{db_name}.importing"));
    let _ = std::fs::remove_dir_all(&staging);
    copy_dir_without_lock(&source, &staging)?;
    let db = Db::open(&staging)?;

    let mut local_storage_entries = 0;
    if let Some(electron_dir) = electron_dir {
        let dir = electron_dir.join("Local Storage").join("leveldb");
        if dir.exists() {
            // The Electron app's packaged builds load `file://`, its development
            // builds `http://localhost:5173`.
            for origin in ["file://", "http://localhost:5173"] {
                match local_storage::read(&dir, origin) {
                    Ok(entries) if !entries.is_empty() => {
                        for (key, value) in &entries {
                            db.put_in(keys::LOCAL_STORAGE, key, value)?;
                        }
                        local_storage_entries = entries.len();
                        break;
                    }
                    Ok(_) => {}
                    Err(err) => log::info!("hydra-db: localStorage import ({origin}): {err}"),
                }
            }
        }
    }

    if let Some(electron_dir) = electron_dir {
        if let Some(config) = legacy_cloud_preferences(electron_dir) {
            db.put(keys::KRYSTA_PENDING_CLOUD_IMPORT, &config)?;
        }
    }

    // Publish only after all imports finish and the staged database is closed.
    drop(db);
    std::fs::rename(&staging, &target).map_err(|e| Error(format!("{}: {e}", target.display())))?;
    let db = Db::open(&target)?;
    Ok((
        db,
        Origin::Imported {
            from: source,
            local_storage_entries,
        },
    ))
}

// Read only non-secret preferences. Credentials, tokens and cloud files are not
// copied. The pending key is intentionally not an active cloud configuration.
fn legacy_cloud_preferences(root: &Path) -> Option<serde_json::Value> {
    use serde_json::Value;
    for name in ["krysta-cloud.json", "krysta-cloud.json.bak"] {
        let file = root.join(name);
        let Ok(meta) = std::fs::symlink_metadata(&file) else { continue };
        if !meta.file_type().is_file() || meta.len() > 256 * 1024 {
            continue;
        }
        let Ok(raw) = std::fs::read(&file) else { continue };
        if raw.len() > 256 * 1024 { continue; }
        let Ok(value) = serde_json::from_slice::<Value>(&raw) else { continue };
        if let Some(pending) = pending_cloud_preferences(&value) {
            return Some(Value::Object(pending));
        }
    }
    None
}

fn pending_cloud_preferences(value: &serde_json::Value) -> Option<serde_json::Map<String, serde_json::Value>> {
    use serde_json::{Map, Value};
    let provider = value.get("provider")?.as_str()?;
    if !matches!(provider, "google" | "synology" | "local" | "hydra") {
        return None;
    }
    let mut pending = Map::new();
    pending.insert("provider".into(), Value::String(provider.into()));
    for key in ["autoBackup", "syncBeforeLaunch", "backupScreenshots", "backupRecordings", "backupSaves", "backupAchievements", "backupSouvenirs", "backupArtwork"] {
        if let Some(flag) = value.get(key).and_then(Value::as_bool) {
            pending.insert(key.into(), Value::Bool(flag));
        }
    }
    if let Some(folder) = value.get("folder").and_then(Value::as_str) {
        if folder.len() <= 32768 && Path::new(folder).is_absolute() {
            pending.insert("folder".into(), Value::String(folder.into()));
        }
    }
    Some(pending)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn cloud_preferences_are_pending_and_allowlisted() {
        let pending = pending_cloud_preferences(&json!({
            "provider": "google", "autoBackup": true, "syncBeforeLaunch": false,
            "refreshToken": "secret", "password": "secret", "folder": "relative"
        })).unwrap();
        assert_eq!(pending, json!({"provider":"google","autoBackup":true,"syncBeforeLaunch":false}).as_object().unwrap().clone());
    }

    #[test]
    fn rejects_unknown_provider() {
        assert!(pending_cloud_preferences(&json!({"provider":"unknown"})).is_none());
    }
}
