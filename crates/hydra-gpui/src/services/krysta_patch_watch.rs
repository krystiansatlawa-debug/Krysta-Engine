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
    pub update_required: Option<bool>,
    pub build_id: Option<String>,
    pub download_percent: Option<u64>,
    pub builds: Vec<BuildChange>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BuildChange {
    pub from: String,
    pub to: String,
    pub detected_at: i64,
}

/// Record completed local build changes only when Steam no longer reports
/// an update. A missing manifest must not be interpreted as up to date.
fn apply_state(watch: &mut Watch, state: hydra_core::krysta_patches::SteamState, time: i64) -> bool {
    let notify = state.update_required && watch.update_required != Some(true);
    watch.update_required = Some(state.update_required);
    watch.download_percent = state.download_percent;
    if !state.update_required {
        if let Some(build) = state.build_id {
            if let Some(previous) = &watch.build_id {
                if previous != &build {
                    watch.builds.insert(0, BuildChange {
                        from: previous.clone(), to: build.clone(), detected_at: time,
                    });
                    watch.builds.truncate(100);
                }
            }
            watch.build_id = Some(build);
        }
    }
    notify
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

pub fn snapshot(db: &Db, id: &str) -> Option<Watch> {
    if !valid_id(id) { return None; }
    db.get_in(WATCHES, id)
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
                let libraries = hydra_core::steam_apps::steam_location()
                    .map(|p| hydra_core::steam_apps::library_folders(&p)).unwrap_or_default();
                for (id, watch) in watches {
                    if !watch.enabled || !valid_id(&id) { continue; }
                    if !crate::services::games::running_keys().is_empty() { break; }
                    let state = hydra_core::krysta_patches::steam_state(&id, &libraries);
                    let patches = if due(&watch, now()) {
                        let result = krysta_patches::fetch(&hydra_store::http_client(), &id)
                            .ok().map(|feed| krysta_patches::merge(Vec::new(), &feed, now()));
                        std::thread::sleep(Duration::from_millis(500));
                        result
                    } else { None };
                    let time = now();
                    let db = db.clone();
                    ui_thread::invoke(move |_| {
                        let Some(mut current) = db.get_in::<Watch>(WATCHES, &id) else { return };
                        if !current.enabled { return; }
                        let update = match state {
                            Some(s) => apply_state(&mut current, s, time),
                            None => {
                                current.update_required = None;
                                current.download_percent = None;
                                false
                            }
                        };
                        let fresh = patches.and_then(|p| {
                            if due(&current, time) { apply(&mut current, &p, time) } else { None }
                        });
                        if db.put_in(WATCHES, &id, &current).is_err() { return; }
                        let url = format!("https://store.steampowered.com/app/{id}/");
                        if update {
                            let description = crate::app::tr("krysta_patches.update_required").to_string();
                            crate::services::notify::create_local(
                                "KRYSTA_UPDATE", &current.title, &description, None, Some(&url),
                            );
                            crate::services::notify::show_silent(current.title.clone(), description);
                        }
                        if let Some(title) = fresh {
                            let description = format!("{}: {title}", crate::app::tr("krysta_patches.new_patch"));
                            crate::services::notify::create_local(
                                "KRYSTA_PATCH", &current.title, &description, None, Some(&url),
                            );
                            crate::services::notify::show_silent(current.title, description);
                        }
                    });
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
    fn local_builds_only_advance_after_update() {
        let mut watch = Watch::default();
        let state = |build: &str, required| hydra_core::krysta_patches::SteamState {
            build_id: Some(build.into()), update_required: required, download_percent: None,
        };
        assert!(!apply_state(&mut watch, state("10", false), 1));
        assert!(apply_state(&mut watch, state("10", true), 2));
        assert!(!apply_state(&mut watch, state("11", true), 3));
        assert_eq!(watch.build_id.as_deref(), Some("10"));
        assert!(!apply_state(&mut watch, state("11", false), 4));
        assert_eq!(watch.builds[0].from, "10");
        assert_eq!(watch.builds[0].to, "11");
    }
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
