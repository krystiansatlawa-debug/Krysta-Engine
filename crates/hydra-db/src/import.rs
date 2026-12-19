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
    std::fs::rename(&staging, &target).map_err(|e| Error(format!("{}: {e}", target.display())))?;
    let db = Db::open(&target)?;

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

    Ok((
        db,
        Origin::Imported {
            from: source,
            local_storage_entries,
        },
    ))
}

/// Recover a library into an already-created empty native database. The source
/// is copied before opening it, and existing native entries are never replaced.
pub fn recover_library(native: &Db, electron: &Path) -> Result<usize> {
    let source = electron.join("hydra-db");
    if !source.join("CURRENT").is_file() {
        return Err(Error("Nie znaleziono starej bazy Krysty".into()));
    }
    let scratch = native.path().parent().ok_or_else(|| Error("Brak katalogu danych".into()))?
        .join(format!(".krysta-recovery-{}", std::process::id()));
    std::fs::create_dir(&scratch).map_err(|e| Error(format!("{}: {e}", scratch.display())))?;
    let result = (|| {
        let copy = scratch.join("db");
        copy_dir_without_lock(&source, &copy)?;
        let old = Db::open(&copy)?;
        let games: Vec<(String, serde_json::Value)> = old.entries(keys::GAMES)?;
        let mut restored = 0;
        for (key, game) in games {
            if game.get("isDeleted").and_then(|v| v.as_bool()) == Some(true)
                || game.get("shop").and_then(|v| v.as_str()).is_none()
                || game.get("objectId").and_then(|v| v.as_str()).is_none()
                || native.get_in::<serde_json::Value>(keys::GAMES, &key).is_some()
            {
                continue;
            }
            let catalogue_key = game.get("catalogueGame").and_then(|c| {
                Some(keys::game(c.get("shop")?.as_str()?, c.get("objectId")?.as_str()?))
            }).unwrap_or_else(|| key.clone());
            for (table, entry_key) in [
                (keys::GAME_SHOP_ASSETS, catalogue_key.as_str()),
                (keys::DOWNLOADS, key.as_str()),
                (keys::ARTWORK_SELECTION, key.as_str()),
            ] {
                if native.get_in::<serde_json::Value>(table, entry_key).is_none() {
                    if let Some(value) = old.get_in::<serde_json::Value>(table, entry_key) {
                        native.put_in(table, entry_key, &value)?;
                    }
                }
            }
            native.put_in(keys::GAMES, &key, &game)?;
            restored += 1;
        }
        Ok(restored)
    })();
    let _ = std::fs::remove_dir_all(&scratch);
    result
}

#[cfg(test)]
mod recovery_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn recovery_preserves_native_and_source() {
        let root = std::env::temp_dir().join(format!(
            "krysta-recovery-test-{}", std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let source = root.join("old");
        let old = Db::open(source.join("hydra-db")).unwrap();
        let game = json!({"shop":"steam", "objectId":"123"});
        old.put_in(keys::GAMES, "steam:123", &game).unwrap();
        old.put_in(keys::GAME_SHOP_ASSETS, "steam:123", &json!({"title":"Original"})).unwrap();
        old.put_in(keys::DOWNLOADS, "steam:123", &json!({"path":"games"})).unwrap();
        drop(old);
        let native = Db::open(root.join("new").join("hydra-db")).unwrap();
        assert_eq!(recover_library(&native, &source).unwrap(), 1);
        assert!(native.get_in::<serde_json::Value>(keys::DOWNLOADS, "steam:123").is_some());
        native.put_in(keys::GAMES, "steam:123", &json!({"custom":true})).unwrap();
        assert_eq!(recover_library(&native, &source).unwrap(), 0);
        assert_eq!(native.get_in::<serde_json::Value>(keys::GAMES, "steam:123").unwrap(), json!({"custom":true}));
        drop(native);
        let old = Db::open(source.join("hydra-db")).unwrap();
        assert_eq!(old.get_in::<serde_json::Value>(keys::GAMES, "steam:123").unwrap(), game);
        drop(old);
        let _ = std::fs::remove_dir_all(root);
    }
}
