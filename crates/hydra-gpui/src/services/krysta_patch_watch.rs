//! Opt-in background checks for Steam patch announcements.
//! An announcement is not proof that the local installation needs an update.
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use hydra_core::krysta_patches::{self, Patch};
use hydra_db::Db;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{app, ui_thread};

const WATCHES: &str = "krystaPatchWatches";
const INTERVAL: i64 = 6 * 60 * 60;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Watch {
    pub title: String,
    pub enabled: bool,
    pub checked: i64,
    pub seen: Vec<String>,
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 10 && id.bytes().all(|c| c.is_ascii_digit())
}

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64).unwrap_or_default()
}

fn due(watch: &Watch, time: i64) -> bool {
    watch.enabled && (watch.checked <= 0 || time < watch.checked
        || time.saturating_sub(watch.checked) >= INTERVAL)
}

/// First successful check establishes a baseline without notifying for old news.
fn apply(watch: &mut Watch, patches: &[Patch], time: i64) -> Option<String> {
    let fresh = if watch.checked > 0 {
        patches.iter().find(|p| !watch.seen.contains(&p.id)).map(|p| p.title.clone())
    } else { None };
    for patch in patches {
        if !watch.seen.contains(&patch.id) {
            watch.seen.push(patch.id.clone());
        }
    }
    if watch.seen.len() > 200 {
        watch.seen.drain(..watch.seen.len() - 200);
    }
    watch.checked = time;
    fresh
}

pub fn enabled(db: &Db, id: &str) -> bool {
    valid_id(id) && db.get_in::<Watch>(WATCHES, id).is_some_and(|w| w.enabled)
}

pub fn set_enabled(db: &Db, id: &str, title: &str, enabled: bool) -> Result<(), String> {
    if !valid_id(id) { return Err("Invalid Steam ID".into()); }
    let mut watch: Watch = db.get_in(WATCHES, id).unwrap_or_default();
    watch.title = title.chars().take(500).collect();
    watch.enabled = enabled;
    if enabled { watch.checked = 0; }
    db.put_in(WATCHES, id, &watch).map_err(|e| e.to_string())
}

// Import only explicit, enabled Steam watches from the old installation.
// The old file is read-only and existing native choices take precedence.
fn import_legacy(db: &Db) {
    if db.get::<bool>("krysta-patch-watch-imported") == Some(true) { return; }
    let Some(root) = hydra_db::paths::electron_user_data() else { return };
    let path = root.join("krysta-game-update-watch.json");
    match std::fs::metadata(&path) {
        Ok(meta) if meta.is_file() && meta.len() <= 16 * 1024 * 1024 => {
            let Ok(bytes) = std::fs::read(path) else { return };
            let Ok(Value::Object(entries)) = serde_json::from_slice::<Value>(&bytes) else { return };
            for (_, entry) in entries {
                if entry.get("shop").and_then(Value::as_str) != Some("steam") { continue; }
                let mode = entry.get("override").and_then(Value::as_str);
                let enabled = mode == Some("on") ||
                    (mode != Some("off") && entry.get("enabled").and_then(Value::as_bool) == Some(true));
                let Some(id) = entry.get("id").and_then(Value::as_str) else { continue };
                if !enabled || !valid_id(id) || db.get_in::<Watch>(WATCHES, id).is_some() { continue; }
                let watch = Watch {
                    title: entry.get("gameTitle").and_then(Value::as_str).unwrap_or(id)
                        .chars().take(500).collect(),
                    enabled: true,
                    ..Watch::default()
                };
                if let Err(e) = db.put_in(WATCHES, id, &watch) {
                    log::warn!("Could not import patch watch: {e}");
                    return;
                }
            }
        }
        Ok(_) => return,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return,
    }
    let _ = db.put("krysta-patch-watch-imported", &true);
}

pub fn init() {
    let db = app::db();
    let _ = std::thread::Builder::new().name("krysta-patch-watch".into()).spawn(move || {
        import_legacy(&db);
        loop {
            // Defer network activity while a tracked game is running.
            if crate::services::games::running_keys().is_empty() {
                let watches = db.entries::<Watch>(WATCHES).unwrap_or_default();
                for (id, watch) in watches {
                    if !valid_id(&id) || !due(&watch, now()) { continue; }
                    if !crate::services::games::running_keys().is_empty() { break; }
                    let Ok(feed) = krysta_patches::fetch(&hydra_store::http_client(), &id) else { continue };
                    let time = now();
                    let patches = krysta_patches::merge(Vec::new(), &feed, time);
                    let db = db.clone();
                    ui_thread::invoke(move |cx| {
                        // Re-read the choice after the request so disabling a watch takes effect.
                        let Some(mut current) = db.get_in::<Watch>(WATCHES, &id) else { return };
                        if !current.enabled || !due(&current, time) { return; }
                        let fresh = apply(&mut current, &patches, time);
                        if db.put_in(WATCHES, &id, &current).is_err() { return; }
                        if let Some(title) = fresh {
                            let description = format!("{}: {title}", crate::app::tr("krysta_patches.new_patch"));
                            crate::services::notify::create_local(
                                "KRYSTA_PATCH", &current.title, &description, None,
                                Some(&format!("https://store.steampowered.com/app/{id}/")),
                            );
                            crate::services::notify::show_silent(current.title, description);
                        }
                        let _ = cx;
                    });
                    std::thread::sleep(Duration::from_millis(500));
                }
            }
            std::thread::sleep(Duration::from_secs(60));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn baseline_and_new_announcements() {
        let mut watch = Watch { enabled: true, ..Watch::default() };
        let p = |id: &str| Patch { id: id.into(), title: id.into(), published: 1700000000 };
        assert!(due(&watch, 100));
        assert_eq!(apply(&mut watch, &[p("1")], 100), None);
        assert!(!due(&watch, 101));
        assert!(due(&watch, 100 + INTERVAL));
        assert_eq!(apply(&mut watch, &[p("2"), p("1")], 200), Some("2".into()));
        assert_eq!(apply(&mut watch, &[p("2")], 300), None);
        watch.enabled = false;
        assert!(!due(&watch, 100000));
    }
}
