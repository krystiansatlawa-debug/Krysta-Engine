//! Opt-in local snapshots after play, with optional session-only uploads.
//! Remote backups are immutable. Restores always require explicit confirmation.
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};

use hydra_cloud_save::{ctx, krysta_backup, model::GameId};
use hydra_launch::watcher::Lifecycle;
use serde::{Deserialize, Serialize};

const SETTINGS: &str = "krystaAutoBackup";

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct Setting {
    enabled: bool,
    fingerprint: Option<String>,
    backup_id: Option<String>,
}

#[derive(Clone)]
pub enum Destination {
    Google(Arc<Mutex<krysta_backup::google::Session>>),
    WebDav { endpoint: String, user: String, password: String },
}

#[derive(Clone)]
struct Session {
    destination: Destination,
    uploaded: Option<String>,
}

fn sessions() -> &'static Mutex<HashMap<GameId, Session>> {
    static SESSIONS: OnceLock<Mutex<HashMap<GameId, Session>>> = OnceLock::new();
    SESSIONS.get_or_init(Default::default)
}

fn busy() -> &'static Mutex<HashSet<GameId>> {
    static BUSY: OnceLock<Mutex<HashSet<GameId>>> = OnceLock::new();
    BUSY.get_or_init(Default::default)
}

pub fn enabled(game: &GameId) -> bool {
    ctx::try_ctx().and_then(|ctx| ctx.db.get_in::<Setting>(SETTINGS, &game.level_key()))
        .is_some_and(|s| s.enabled)
}

fn settings_lock() -> &'static Mutex<()> {
    static SETTINGS_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    SETTINGS_LOCK.get_or_init(Default::default)
}

pub fn set_enabled(game: &GameId, enabled: bool) -> Result<(), String> {
    let _guard = settings_lock().lock().unwrap_or_else(|e| e.into_inner());
    write_enabled(game, enabled)
}

fn write_enabled(game: &GameId, enabled: bool) -> Result<(), String> {
    let ctx = ctx::try_ctx().ok_or("Cloud save service unavailable")?;
    let key = game.level_key();
    let mut setting: Setting = ctx.db.get_in(SETTINGS, &key).unwrap_or_default();
    setting.enabled = enabled;
    ctx.db.put_in(SETTINGS, &key, &setting).map_err(|e| e.to_string())?;
    if !enabled {
        sessions().lock().unwrap_or_else(|e| e.into_inner()).remove(game);
    }
    Ok(())
}

pub fn has_destination(game: &GameId) -> bool {
    sessions().lock().unwrap_or_else(|e| e.into_inner()).contains_key(game)
}

/// Called only after an explicit user action. Credentials are never persisted.
pub fn set_destination(game: &GameId, destination: Destination) -> Result<(), String> {
    let _guard = settings_lock().lock().unwrap_or_else(|e| e.into_inner());
    write_enabled(game, true)?;
    sessions().lock().unwrap_or_else(|e| e.into_inner()).insert(
        game.clone(), Session { destination, uploaded: None },
    );
    Ok(())
}

/// The preferred provider is stored per game. Google credentials remain
/// session-only and must be reconnected after restarting the launcher.
pub fn google_selected(game: &GameId) -> bool {
    ctx::try_ctx().and_then(|ctx| ctx.db.get_in::<String>("krystaCloudProvider", &game.level_key())
        .or_else(|| ctx.db.get::<String>("krystaDefaultCloudProvider")))
        .as_deref() == Some("google")
}

pub fn select_google(
    game: &GameId,
    token: Arc<Mutex<krysta_backup::google::Session>>,
) -> Result<(), String> {
    let ctx = ctx::try_ctx().ok_or("Cloud save service unavailable")?;
    // Managed Epic can have its own independent save sync. Do not silently
    // change that setting or imply that it has been disabled.
    let managed_epic_sync = game.shop == "epic" && ctx.game(game).as_ref()
        .and_then(|g| g.get("epicInstallation"))
        .filter(|v| !v.is_null() && v.as_bool() != Some(false))
        .is_some_and(|v| v.get("automaticSaveSync").and_then(|b| b.as_bool()) != Some(false));
    if managed_epic_sync {
        return Err("Najpierw wyłącz synchronizację zapisów w ustawieniach instalacji Epic.".into());
    }
    let guard = settings_lock().lock().unwrap_or_else(|e| e.into_inner());
    let key = game.level_key();
    let mut setting: Setting = ctx.db.get_in(SETTINGS, &key).unwrap_or_default();
    setting.enabled = true;
    let mut batch = hydra_db::Batch::default();
    batch.put_in(hydra_db::keys::CLOUD_SAVE_AUTOMATIC_SYNC_SETTINGS, &key, &false)
        .map_err(|e| e.to_string())?;
    batch.put_in("krystaCloudProvider", &key, &"google").map_err(|e| e.to_string())?;
    batch.put_in(SETTINGS, &key, &setting).map_err(|e| e.to_string())?;
    ctx.db.write(batch).map_err(|e| e.to_string())?;
    sessions().lock().unwrap_or_else(|e| e.into_inner()).insert(
        game.clone(), Session { destination: Destination::Google(token), uploaded: None },
    );
    drop(guard);
    (ctx.emit)(hydra_cloud_save::ctx::Event::AutomaticSyncModeChanged {
        game_id: game.clone(), mode: "disabled",
    });
    Ok(())
}

pub fn select_hydra(game: &GameId) -> Result<(), String> {
    let ctx = ctx::try_ctx().ok_or("Cloud save service unavailable")?;
    hydra_cloud_save::automatic::validate_enable(&ctx, game).map_err(|e| e.to_string())?;
    let guard = settings_lock().lock().unwrap_or_else(|e| e.into_inner());
    let key = game.level_key();
    let mut batch = hydra_db::Batch::default();
    batch.put_in("krystaCloudProvider", &key, &"hydra").map_err(|e| e.to_string())?;
    batch.put_in(hydra_db::keys::CLOUD_SAVE_AUTOMATIC_SYNC_SETTINGS, &key, &true)
        .map_err(|e| e.to_string())?;
    ctx.db.write(batch).map_err(|e| e.to_string())?;
    sessions().lock().unwrap_or_else(|e| e.into_inner()).remove(game);
    drop(guard);
    (ctx.emit)(hydra_cloud_save::ctx::Event::AutomaticSyncModeChanged {
        game_id: game.clone(), mode: "v2",
    });
    Ok(())
}

pub fn clear_destination(game: &GameId) {
    let _guard = settings_lock().lock().unwrap_or_else(|e| e.into_inner());
    sessions().lock().unwrap_or_else(|e| e.into_inner()).remove(game);
}

fn run(game: &GameId) -> Result<(), String> {
    let ctx = ctx::try_ctx().ok_or("Cloud save service unavailable")?;
    let key = game.level_key();
    let mut setting: Setting = ctx.db.get_in(SETTINGS, &key).unwrap_or_default();
    if !setting.enabled || ctx.game_running(game) { return Ok(()); }
    let fingerprint = krysta_backup::current_fingerprint(&ctx, game)?;
    let id = if setting.fingerprint.as_ref() == Some(&fingerprint) {
        setting.backup_id.clone().filter(|id| {
            krysta_backup::verified_backup_fingerprint(&ctx, game, id)
                .is_ok_and(|actual| actual == fingerprint)
        })
    } else { None };
    let id = match id {
        Some(id) => id,
        None => {
            let path = krysta_backup::create(&ctx, game)?;
            let id = path.file_name().and_then(|n| n.to_str()).ok_or("Invalid backup path")?.to_owned();
            let verified_fingerprint = krysta_backup::backup_fingerprint(&path)?;
            // Read/modify/write under the same lock as the UI so a simultaneous
            // enable/disable or provider change cannot be lost.
            let _guard = settings_lock().lock().unwrap_or_else(|e| e.into_inner());
            setting = ctx.db.get_in(SETTINGS, &key).unwrap_or_default();
            setting.fingerprint = Some(verified_fingerprint);
            setting.backup_id = Some(id.clone());
            ctx.db.put_in(SETTINGS, &key, &setting).map_err(|e| e.to_string())?;
            id
        }
    };
    let session = {
        let _guard = settings_lock().lock().unwrap_or_else(|e| e.into_inner());
        if !enabled(game) { return Ok(()); }
        sessions().lock().unwrap_or_else(|e| e.into_inner()).get(game).cloned()
    };
    if let Some(session) = session {
        if session.uploaded.as_ref() == Some(&id) { return Ok(()); }
        match &session.destination {
            Destination::Google(token) => {
                let access = token.lock().map_err(|_| "Google session unavailable")?.access_token()?;
                krysta_backup::google::upload(&ctx, game, &id, &access)?;
            }
            Destination::WebDav { endpoint, user, password } => {
                krysta_backup::webdav::upload(&ctx, game, &id, endpoint, user, password)?;
            }
        }
        // Do not mark a replacement destination as uploaded.
        let mut all = sessions().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(current) = all.get_mut(game) {
            let same = match (&current.destination, &session.destination) {
                (Destination::Google(a), Destination::Google(b)) => Arc::ptr_eq(a, b),
                (Destination::WebDav { endpoint: a, user: b, password: c },
                 Destination::WebDav { endpoint: x, user: y, password: z }) => a == x && b == y && c == z,
                _ => false,
            };
            if same { current.uploaded = Some(id); }
        }
    }
    Ok(())
}

/// Verify the local snapshot and upload it using the configured Google session.
/// This does not download or restore files automatically.
pub fn check_google_now(game: &GameId) -> Result<(), String> {
    let ctx = ctx::try_ctx().ok_or("Cloud save service unavailable")?;
    if ctx.game_running(game) { return Err("Zamknij grę przed synchronizacją.".into()); }
    if !enabled(game) || !google_selected(game) || !sessions().lock().unwrap_or_else(|e| e.into_inner()).get(game)
        .is_some_and(|session| matches!(&session.destination, Destination::Google(_))) {
        return Err("Połącz Google Drive i włącz synchronizację automatyczną.".into());
    }
    if !busy().lock().unwrap_or_else(|e| e.into_inner()).insert(game.clone()) {
        return Err("Synchronizacja już trwa.".into());
    }
    let result = run(game);
    busy().lock().unwrap_or_else(|e| e.into_inner()).remove(game);
    result?;
    if !sessions().lock().unwrap_or_else(|e| e.into_inner()).get(game).is_some_and(|s| s.uploaded.is_some()) {
        return Err("Sesja Google Drive nie jest aktywna.".into());
    }
    Ok(())
}

pub fn init() {
    hydra_launch::watcher::add_lifecycle_hook(|event, key, _| {
        if event != Lifecycle::Closed { return; }
        let Some((shop, id)) = key.split_once(':') else { return };
        let game = GameId::new(shop, id);
        if !enabled(&game) { return; }
        if !busy().lock().unwrap_or_else(|e| e.into_inner()).insert(game.clone()) { return; }
        std::thread::spawn(move || {
            let result = run(&game);
            busy().lock().unwrap_or_else(|e| e.into_inner()).remove(&game);
            if let Err(error) = result {
                log::warn!("Krysta automatic backup failed for {}: {error}", game.level_key());
                crate::ui_thread::invoke(move |_| {
                    let title = crate::app::tr("krysta_backup.auto_failed").to_string();
                    crate::services::notify::create_local("KRYSTA_BACKUP", &title, &game.level_key(), None, None);
                });
            }
        });
    });
}
