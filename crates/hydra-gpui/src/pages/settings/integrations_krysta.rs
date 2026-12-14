//! Explicit, local-only import. No account credentials or private APIs.
use gpui::{AnyElement, App, Context, IntoElement, ParentElement, Styled, div, px};
use std::sync::atomic::{AtomicBool, Ordering};
use super::super::SettingsPage;
use crate::app::{self, tr, tr_with};
use crate::components::button::{button, ButtonTheme};
use crate::components::toast;
use crate::theme::{self, hex};

static BUSY: AtomicBool = AtomicBool::new(false);

pub(super) fn panel(cx: &mut Context<SettingsPage>) -> AnyElement {
    let busy = BUSY.load(Ordering::Acquire);
    div().flex().flex_col().gap(px(8.)).p(px(12.)).rounded(px(8.))
        .border_1().border_color(theme::border())
        .child(tr("settings.krysta_local_platforms"))
        .child(div().text_size(px(theme::SMALL_SIZE)).text_color(hex(theme::MUTED))
            .child(tr("settings.krysta_platform_achievements_status")))
        .child(div().text_size(px(theme::SMALL_SIZE)).text_color(hex(theme::MUTED))
            .child(tr("settings.krysta_upstream_achievement_engines")))
        .child(div().text_size(px(theme::SMALL_SIZE)).text_color(hex(theme::MUTED))
            .child(tr(if hydra_core::config::account_services_configured(){
                "settings.krysta_achievement_api_configured"
            }else{
                "settings.krysta_achievement_api_missing"
            })))
        .child(div().text_size(px(theme::SMALL_SIZE)).text_color(hex(theme::MUTED))
            .child(tr(if cfg!(windows) { "settings.krysta_local_platforms_hint" } else { "settings.krysta_local_scan_windows" })))
        .child(button("krysta-platform-scan", ButtonTheme::Outline)
            .disabled(busy || !cfg!(windows))
            .label(tr(if busy { "settings.krysta_local_scan_busy" } else { "settings.krysta_local_scan" }))
            .on_click(cx.listener(|_, _, _, cx| {
                start(cx);
                cx.notify();
            })))
        .child(button("krysta-ubisoft-site", ButtonTheme::Outline)
            .label(tr("settings.krysta_ubisoft_open"))
            .on_click(cx.listener(|_, _, _, _| {
                crate::services::checkout::open_external("https://connect.ubisoft.com/");
            })))
        .child(button("krysta-ubisoft-cache", ButtonTheme::Outline)
            .disabled(busy || !cfg!(windows))
            .label(tr("settings.krysta_ubisoft_cache_import"))
            .on_click(cx.listener(|_, _, _, cx| {
                start_ubisoft_cache(cx);
                cx.notify();
            })))
        .child(div().text_size(px(theme::SMALL_SIZE)).text_color(hex(theme::MUTED))
            .child(tr("settings.krysta_ubisoft_cache_hint")))
        .child(button("krysta-galaxy-cache", ButtonTheme::Outline)
            .disabled(busy || !cfg!(windows))
            .label(tr("settings.krysta_galaxy_cache_import"))
            .on_click(cx.listener(|_, _, _, cx| {
                start_galaxy_cache(cx);
                cx.notify();
            })))
        .child(div().text_size(px(theme::SMALL_SIZE)).text_color(hex(theme::MUTED))
            .child(tr("settings.krysta_galaxy_cache_hint")))
        .child(button("krysta-owned-import", ButtonTheme::Outline)
            .disabled(busy)
            .label(tr("settings.krysta_owned_import"))
            .on_click(cx.listener(|_, _, _, cx| {
                start_owned_import(cx);
                cx.notify();
            })))
        .child(div().text_size(px(theme::SMALL_SIZE)).text_color(hex(theme::MUTED))
            .child(tr("settings.krysta_owned_import_hint")))
        .into_any_element()
}

fn start_ubisoft_cache(cx: &mut App) {
    if !cfg!(windows) || BUSY.swap(true, Ordering::AcqRel) { return; }
    let db = app::db();
    crate::ui_thread::spawn_local(cx, move || {
        let result = hydra_core::ubisoft_cache::read_local().and_then(|games| {
            let entries = games.into_iter().map(|g| owned::Entry {
                platform: "ubisoft".into(), id: g.id.to_string(), title: g.title,
            }).collect();
            owned::import(&db, entries)
        });
        BUSY.store(false, Ordering::Release);
        result
    }, |result, cx| {
        crate::shell::reload_library(cx);
        if let Some(entity) = super::entity(cx) { entity.update(cx, |_, cx| cx.notify()); }
        match result {
            Ok((found, added, skipped)) => toast::success(tr_with("settings.krysta_local_scan_done", &[
                ("found", found.to_string().into()), ("added", added.to_string().into()),
                ("skipped", skipped.to_string().into())
            ]), cx),
            Err(_) => toast::error(tr("settings.krysta_ubisoft_cache_error"), cx),
        }
    });
}

fn start_galaxy_cache(cx: &mut App) {
    if !cfg!(windows) || BUSY.swap(true, Ordering::AcqRel) { return; }
    let db = app::db();
    crate::ui_thread::spawn_local(cx, move || {
        let result = galaxy::read_local().and_then(|entries| owned::import(&db, entries));
        BUSY.store(false, Ordering::Release);
        result
    }, |result, cx| {
        crate::shell::reload_library(cx);
        if let Some(entity) = super::entity(cx) { entity.update(cx, |_, cx| cx.notify()); }
        match result {
            Ok((found, added, skipped)) => toast::success(tr_with("settings.krysta_local_scan_done", &[
                ("found", found.to_string().into()), ("added", added.to_string().into()),
                ("skipped", skipped.to_string().into())
            ]), cx),
            Err(_) => toast::error(tr("settings.krysta_galaxy_cache_error"), cx),
        }
    });
}

fn start_owned_import(cx: &mut App) {
    if BUSY.swap(true, Ordering::AcqRel) { return; }
    let db = app::db();
    crate::ui_thread::spawn_local(cx, move || {
        let result = (|| {
            let Some(path) = crate::services::file_dialog::FileDialog::new()
                .add_filter("JSON", &["json"]).pick_file() else { return Ok(None); };
            use std::io::Read;
            let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
            let mut text = String::new();
            file.take(2_000_001).read_to_string(&mut text).map_err(|e| e.to_string())?;
            if text.len() > 2_000_000 { return Err("File too large".to_owned()); }
            let entries = owned::parse(&text)?;
            owned::import(&db, entries).map(Some)
        })();
        BUSY.store(false, Ordering::Release);
        result
    }, |result: Result<Option<(usize, usize, usize)>, String>, cx| {
        crate::shell::reload_library(cx);
        if let Some(entity) = super::entity(cx) { entity.update(cx, |_, cx| cx.notify()); }
        match result {
            Ok(Some((found, added, skipped))) => toast::success(tr_with("settings.krysta_local_scan_done", &[
                ("found", found.to_string().into()), ("added", added.to_string().into()),
                ("skipped", skipped.to_string().into())
            ]), cx),
            Ok(None) => {}
            Err(error) => {
                log::warn!("Krysta owned library import failed: {error}");
                toast::error(tr("settings.krysta_owned_import_error"), cx);
            }
        }
    });
}

fn start(cx: &mut App) {
    if !cfg!(windows) || BUSY.swap(true, Ordering::AcqRel) { return; }
    let db = app::db();
    crate::ui_thread::spawn_local(cx, move || {
        let result = import(&db);
        BUSY.store(false, Ordering::Release);
        result
    }, |result, cx| {
        crate::shell::reload_library(cx);
        if let Some(entity) = super::entity(cx) { entity.update(cx, |_, cx| cx.notify()); }
        match result {
            Ok((found, added, skipped)) => toast::success(tr_with("settings.krysta_local_scan_done", &[
                ("found", found.to_string().into()), ("added", added.to_string().into()),
                ("skipped", skipped.to_string().into())
            ]), cx),
            Err(error) => {
                log::error!("Krysta local platform import: {error}");
                toast::error(tr("settings.krysta_local_scan_error"), cx);
            }
        }
    });
}

#[cfg(not(windows))]
fn import(_: &hydra_db::Db) -> Result<(usize, usize, usize), String> {
    Err("Windows only".into())
}

#[cfg(windows)]
fn import(db: &hydra_db::Db) -> Result<(usize, usize, usize), String> {
    use hydra_db::{Batch, keys};
    use serde_json::{Value, json};
    let (games, ambiguous) = windows::scan();
    let found = games.len() + ambiguous;
    hydra_core::library_actions::with_write_lock(|| {
        let records = db.entries::<Value>(keys::GAMES).map_err(|e| e.to_string())?;
        let mut batch = Batch::default();
        let mut added = 0;
        let mut skipped = ambiguous;
        let norm = |s: &str| std::fs::canonicalize(s).ok().map(|p| p.to_string_lossy().to_lowercase()).unwrap_or_else(|| s.to_lowercase());
        // Canonicalize each existing executable once, not once per candidate.
        // Deleted records remain reserved as before.
        let occupied:std::collections::HashSet<String>=records.iter()
            .filter_map(|(_,v)|v.get("executablePath").and_then(Value::as_str))
            .map(norm).collect();
        let mut paths = std::collections::HashSet::new();
        let mut imported_keys=std::collections::HashSet::new();
        for game in games {
            let id = format!("{}-{}", game.platform, game.id);
            let key = format!("custom:{id}");
            let path = game.exe.to_string_lossy().into_owned();
            let normalized = norm(&path);
            if imported_keys.contains(&key){skipped+=1;continue;}
            // Never revive deleted entries, overwrite previous metadata or reassign a Steam/Epic copy.
            let exists = occupied.contains(&normalized) || records.iter().any(|(k, v)| {
                k == &key
                    || (v.get("krystaPlatform").and_then(Value::as_str) == Some(game.platform)
                        && v.get("krystaPlatformId").and_then(Value::as_str) == Some(game.id.as_str()))
                    || (game.platform == "ubisoft" && v.get("ubisoftLauncherId").and_then(Value::as_str) == Some(game.id.as_str()))
                    || (game.platform == "rockstar" && v.get("rockstarAchievementTitle").and_then(Value::as_str) == Some(game.id.as_str()))
            });
            // A manual metadata-only entry can be linked to a verified local
            // executable. Never replace existing executable paths or revive deleted games.
            if let Some((_, previous)) = records.iter().find(|(k, _)| k == &key) {
                if previous.get("krystaManualLibraryImport").and_then(Value::as_bool) == Some(true)
                    && previous.get("isDeleted").and_then(Value::as_bool) != Some(true)
                    && previous.get("executablePath").is_none_or(|v|v.is_null()||v.as_str()==Some(""))
                    && !occupied.contains(&normalized)
                    && !records.iter().any(|(k,v)|k!=&key && (
                        (v.get("krystaPlatform").and_then(Value::as_str)==Some(game.platform)&&v.get("krystaPlatformId").and_then(Value::as_str)==Some(game.id.as_str()))
                        ||(game.platform=="ubisoft"&&v.get("ubisoftLauncherId").and_then(Value::as_str)==Some(game.id.as_str()))
                        ||(game.platform=="rockstar"&&v.get("rockstarAchievementTitle").and_then(Value::as_str)==Some(game.id.as_str()))
                    ))
                    && paths.insert(normalized.clone()) {
                    let mut updated = previous.clone();
                    updated["executablePath"] = json!(path);
                    updated["executablePathUpdatedAt"] = json!(hydra_core::library_actions::now_iso());
                    if game.platform == "ubisoft" { updated["ubisoftLauncherId"] = json!(game.id); }
                    if game.platform == "rockstar" { updated["rockstarAchievementTitle"] = json!(game.id); }
                    batch.put_in(keys::GAMES, &key, &updated).map_err(|e| e.to_string())?;
                    imported_keys.insert(key.clone());
                    added += 1;
                    continue;
                }
            }
            if exists || !paths.insert(normalized) { skipped += 1; continue; }
            let now = hydra_core::library_actions::now_iso();
            let mut record = json!({
                "title": game.title, "objectId": id, "shop": "custom", "remoteId": null,
                "isDeleted": false, "playTimeInMilliseconds": 0, "lastTimePlayed": null,
                "addedToLibraryAt": now, "executablePath": path, "executablePathUpdatedAt": now,
                "launchOptions": null, "favorite": false, "automaticCloudSync": false,
                "hasManuallyUpdatedPlaytime": false, "krystaPlatform": game.platform,
                "krystaPlatformId": game.id, "iconUrl": null
            });
            if game.platform == "ubisoft" { record["ubisoftLauncherId"] = json!(game.id); }
            if game.platform == "rockstar" { record["rockstarAchievementTitle"] = json!(game.id); }
            let assets = json!({"title": game.title, "objectId": id, "shop": "custom",
                "updatedAt": chrono::Utc::now().timestamp_millis(), "iconUrl": null,
                "libraryHeroImageUrl": "", "libraryImageUrl": "", "logoImageUrl": "",
                "coverImageUrl": "", "downloadSources": []});
            batch.put_in(keys::GAME_SHOP_ASSETS, &key, &assets).map_err(|e| e.to_string())?;
            batch.put_in(keys::GAMES, &key, &record).map_err(|e| e.to_string())?;
            imported_keys.insert(key);
            added += 1;
        }
        db.write(batch).map_err(|e| e.to_string())?;
        Ok((found, added, skipped))
    })
}

#[cfg(windows)]
mod windows {
    use std::{collections::{BTreeMap, HashSet}, path::{Path, PathBuf}};
    use winreg::{RegKey, enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_32KEY, KEY_WOW64_64KEY}};
    pub(super) struct Game { pub platform: &'static str, pub id: String, pub title: String, pub exe: PathBuf }
    fn value(key: &RegKey, names: &[&str]) -> Option<String> {
        names.iter().find_map(|name| key.get_value::<String, _>(*name).ok().filter(|s| !s.trim().is_empty()))
    }
    fn norm(s: &str) -> String { s.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect() }
    fn expand(s: &str) -> String {
        let mut out = String::new();
        let mut rest = s.trim().trim_matches('"');
        while let Some((prefix, tail)) = rest.split_once('%') {
            out.push_str(prefix);
            if let Some((name, next)) = tail.split_once('%') {
                out.push_str(&std::env::var(name).unwrap_or_else(|_| format!("%{name}%")));
                rest = next;
            } else { out.push('%'); out.push_str(tail); return out; }
        }
        out.push_str(rest);
        out
    }
    fn folder(key: &RegKey) -> Option<PathBuf> {
        let path = PathBuf::from(expand(&value(key, &["InstallDir", "InstallLocation", "InstallFolder", "Path"])?));
        if !path.is_absolute() || path.parent().is_none() { return None; }
        let real = path.canonicalize().ok()?;
        let p = real.to_string_lossy().to_lowercase();
        if !real.is_dir() || p.contains("\\steamapps\\") || p.contains("\\epic games\\") { return None; }
        Some(real)
    }
    fn file(root: &Path, path: &Path) -> Option<PathBuf> {
        let p = if path.is_absolute() { path.to_path_buf() } else { root.join(path) };
        let p = p.canonicalize().ok()?;
        (p.starts_with(root) && p.is_file() && p.extension().is_some_and(|x| x.eq_ignore_ascii_case("exe"))).then_some(p)
    }
    fn choose(root: &Path, title: &str) -> Option<PathBuf> {
        let mut candidates = HashSet::new();
        for dir in ["", "bin", "bin64", "Binaries\\Win64", "Win64", "game"] {
            let Ok(entries) = std::fs::read_dir(root.join(dir)) else { continue };
            for entry in entries.flatten().take(1000) {
                let name = entry.file_name().to_string_lossy().to_lowercase();
                if ["unins","setup","install","crash","report","redist","benchmark","launcher","updater","anticheat"].iter().any(|s| name.contains(s)) { continue; }
                if let Some(p) = file(root, &entry.path()) { candidates.insert(p); }
            }
        }
        let exact: Vec<_> = candidates.iter().filter(|p| p.file_stem().is_some_and(|s| norm(&s.to_string_lossy()) == norm(title))).collect();
        if exact.len() == 1 { return Some(exact[0].to_path_buf()); }
        if candidates.len() == 1 { candidates.into_iter().next() } else { None }
    }
    const ROCKSTAR: &[(&str, &str, &[&str], &[&str])] = &[
        ("gtav-legacy","Grand Theft Auto V",&["Grand Theft Auto V"],&["PlayGTAV.exe","GTA5.exe"]),
        ("gtav-enhanced","Grand Theft Auto V Enhanced",&["Grand Theft Auto V","Grand Theft Auto V Enhanced","GTAV Enhanced","GTAVEnhanced"],&["GTA5_Enhanced.exe"]),
        ("rdr2","Red Dead Redemption 2",&["Red Dead Redemption 2"],&["PlayRDR2.exe","RDR2.exe"]),
        ("rdr","Red Dead Redemption",&["Red Dead Redemption"],&["RDR.exe"]),
        ("gtaiv","Grand Theft Auto IV: The Complete Edition",&["Grand Theft Auto IV","Grand Theft Auto IV Complete Edition"],&["PlayGTAIV.exe","GTAIV.exe"]),
        ("maxpayne3","Max Payne 3",&["Max Payne 3"],&["PlayMaxPayne3.exe","MaxPayne3.exe"]),
        ("lanoire","L.A. Noire",&["L.A. Noire"],&["LANoire.exe"]),
        ("bully","Bully: Scholarship Edition",&["Bully Scholarship Edition","Bully"],&["Bully.exe"]),
        ("gta3","Grand Theft Auto III",&["Grand Theft Auto III","Grand Theft Auto 3"],&["gta3.exe"]),
        ("gtavc","Grand Theft Auto: Vice City",&["Grand Theft Auto Vice City"],&["gta-vc.exe"]),
        ("gtasa","Grand Theft Auto: San Andreas",&["Grand Theft Auto San Andreas"],&["gta_sa.exe"]),
        ("gta3-de","Grand Theft Auto III – The Definitive Edition",&["Grand Theft Auto III Definitive Edition"],&["Gameface\\Binaries\\Win64\\LibertyCity.exe"]),
        ("gtavc-de","Grand Theft Auto: Vice City – The Definitive Edition",&["Grand Theft Auto Vice City Definitive Edition"],&["Gameface\\Binaries\\Win64\\ViceCity.exe"]),
        ("gtasa-de","Grand Theft Auto: San Andreas – The Definitive Edition",&["Grand Theft Auto San Andreas Definitive Edition"],&["Gameface\\Binaries\\Win64\\SanAndreas.exe"]),
    ];
    pub(super) fn scan() -> (Vec<Game>, usize) {
        let mut hits: BTreeMap<(&'static str, String), BTreeMap<PathBuf, Game>> = BTreeMap::new();
        let mut unresolved = HashSet::new();
        for hive in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
            let base = RegKey::predef(hive);
            for view in [KEY_WOW64_32KEY, KEY_WOW64_64KEY] {
                for (platform, root) in [("ubisoft",r"SOFTWARE\Ubisoft\Launcher\Installs"),("gog",r"SOFTWARE\GOG.com\Games"),("rockstar",r"SOFTWARE\Rockstar Games")] {
                    let Ok(parent) = base.open_subkey_with_flags(root, KEY_READ | view) else { continue };
                    for name in parent.enum_keys().filter_map(Result::ok).take(10000) {
                        let Ok(key) = parent.open_subkey_with_flags(&name, KEY_READ | view) else { continue };
                        let Some(dir) = folder(&key) else { continue };
                        if platform == "rockstar" {
                            let excluded = ["InstallFolderEpic", "InstallFolderSteam"].iter().any(|n| value(&key,&[*n]).and_then(|v| PathBuf::from(expand(&v)).canonicalize().ok()).as_ref() == Some(&dir));
                            if excluded { continue; }
                            for &(id,title,aliases,exes) in ROCKSTAR {
                                if !aliases.iter().any(|alias| norm(alias)==norm(&name)) { continue; }
                                if id=="gtav-legacy" && file(&dir,Path::new("GTA5_Enhanced.exe")).is_some() { continue; }
                                if let Some(exe)=exes.iter().find_map(|p| file(&dir,Path::new(p))) {
                                    hits.entry((platform,id.to_string())).or_default().insert(exe.clone(),Game{platform,id:id.into(),title:title.into(),exe});
                                }
                            }
                        } else {
                            if name.is_empty() || name.len()>16 || !name.bytes().all(|b| b.is_ascii_digit()) { continue; }
                            let title=value(&key,&["DisplayName","GameName","GameName_English","Name"]).or_else(|| dir.file_name().map(|s|s.to_string_lossy().into_owned())).unwrap_or_default();
                            if title.is_empty() { continue; }
                            let exe = if platform=="gog" { value(&key,&["exe"]).and_then(|s| file(&dir,Path::new(&expand(&s)))).or_else(|| choose(&dir,&title)) } else { choose(&dir,&title) };
                            let Some(exe)=exe else { unresolved.insert((platform,name)); continue };
                            hits.entry((platform,name.clone())).or_default().insert(exe.clone(),Game{platform,id:name,title,exe});
                        }
                    }
                }
            }
        }
        let mut games=Vec::new();
        let mut ambiguous=unresolved.iter().filter(|id| !hits.contains_key(*id)).count();
        for (_,mut entries) in hits {
            if entries.len()==1 { if let Some((_,game))=entries.pop_first() { games.push(game); } } else { ambiguous+=1; }
        }
        (games,ambiguous)
    }
}

#[path = "integrations_krysta_owned.rs"]
mod owned;

#[path = "integrations_krysta_galaxy.rs"]
mod galaxy;
