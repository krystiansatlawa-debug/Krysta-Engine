//! Local Windows store import. Steam/Epic and achievement processing remain
//! upstream. Never authenticate, scan an entire drive or execute registry data.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use hydra_db::{Db, keys};
use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Store { Ubisoft, Rockstar, Gog }
impl Store {
    pub fn id(self) -> &'static str { match self { Self::Ubisoft => "ubisoft", Self::Rockstar => "rockstar", Self::Gog => "gog" } }
}
#[derive(Clone, Debug)]
struct Found { id: String, title: String, folder: PathBuf, exe: PathBuf, steam: Option<&'static str> }
static SCAN: Mutex<()> = Mutex::new(());

fn normalized(s: &str) -> String {
    use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};
    s.nfkd().filter(|c| !is_combining_mark(*c)).flat_map(char::to_lowercase)
        .filter(|c| c.is_alphanumeric()).collect()
}
fn numeric_id(s: &str) -> bool { !s.is_empty() && s.len() <= 20 && s.bytes().all(|b| b.is_ascii_digit()) }
fn path_key(p: &Path) -> String {
    let path = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let text = path.to_string_lossy().replace('\\', "/").to_lowercase();
    text.strip_prefix("//?/").unwrap_or(&text).to_owned()
}

fn find_exe(folder: &Path, title: &str) -> Option<PathBuf> {
    let root = std::fs::canonicalize(folder).ok()?;
    let mut candidates = Vec::new();
    for dir in ["", "bin", "bin64", "Binaries/Win64", "Win64", "game"] {
        let Ok(entries) = std::fs::read_dir(root.join(dir)) else { continue };
        for entry in entries.take(2048).flatten() {
            if !entry.file_type().is_ok_and(|t| t.is_file()) { continue; }
            let p = entry.path();
            if !p.extension().is_some_and(|e| e.eq_ignore_ascii_case("exe")) { continue; }
            let name = p.file_stem()?.to_string_lossy().to_lowercase();
            if ["unins","setup","install","crash","report","redist","benchmark","launcher","updater","anticheat"].iter().any(|bad| name.contains(*bad)) { continue; }
            let Ok(p) = std::fs::canonicalize(p) else { continue };
            if p.starts_with(&root) && !candidates.contains(&p) { candidates.push(p); }
        }
    }
    let norm = normalized(title);
    let exact: Vec<_> = candidates.iter().filter(|p| p.file_stem().is_some_and(|n| normalized(&n.to_string_lossy()) == norm)).collect();
    if exact.len() == 1 { Some(exact[0].clone()) } else if candidates.len() == 1 { candidates.pop() } else { None }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use winreg::{RegKey, enums::*};
    fn roots(path: &str) -> Vec<RegKey> {
        let mut out = Vec::new();
        for hive in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
            for view in [KEY_WOW64_32KEY, KEY_WOW64_64KEY] {
                if let Ok(key) = RegKey::predef(hive).open_subkey_with_flags(path, KEY_READ | view) { out.push(key); }
            }
        }
        out
    }
    fn text(key: &RegKey, fields: &[&str]) -> Option<String> {
        fields.iter().find_map(|f| key.get_value::<String,_>(f).ok().filter(|s| !s.trim().is_empty()))
    }
    fn folder(key: &RegKey, fields: &[&str]) -> Option<PathBuf> {
        let value = text(key, fields)?;
        let p = PathBuf::from(value.trim().trim_matches('"'));
        if !p.is_absolute() || p.parent().is_none() || !p.is_dir() { return None; }
        std::fs::canonicalize(p).ok()
    }
    fn native_folder(p: &Path) -> bool {
        let n = path_key(p);
        !n.contains("/steamapps/common/") && !n.contains("/epic games/")
    }
    fn exact_exe(root: &Path, name: &str) -> Option<PathBuf> {
        let p = std::fs::canonicalize(root.join(name)).ok()?;
        (p.is_file() && p.starts_with(root)).then_some(p)
    }
    pub(super) fn scan(store: Store) -> Vec<Found> {
        let mut found = Vec::new();
        match store {
            Store::Ubisoft | Store::Gog => {
                let key_path = if store == Store::Ubisoft { r"SOFTWARE\Ubisoft\Launcher\Installs" } else { r"SOFTWARE\GOG.com\Games" };
                for root in roots(key_path) {
                    for id in root.enum_keys().take(5000).flatten().filter(|s| numeric_id(s)) {
                        let Ok(key) = root.open_subkey(&id) else { continue };
                        let Some(folder) = folder(&key, &["InstallDir","InstallLocation","path"]) else { continue };
                        if !native_folder(&folder) { continue; }
                        let title = text(&key, &["DisplayName","GameName","Name","gameName"])
                            .or_else(|| folder.file_name().map(|n| n.to_string_lossy().into_owned())).unwrap_or_default();
                        let explicit = if store == Store::Gog {
                            text(&key, &["exe"]).and_then(|p| std::fs::canonicalize(folder.join(p.trim_matches('"'))).ok())
                                .filter(|p| p.is_file() && p.starts_with(&folder) && p.extension().is_some_and(|e| e.eq_ignore_ascii_case("exe")))
                        } else { None };
                        if let Some(exe) = explicit.or_else(|| find_exe(&folder, &title)) {
                            found.push(Found { id, title, folder, exe, steam: None });
                        }
                    }
                }
            }
            Store::Rockstar => {
                let known = [
                    ("gtav-legacy","Grand Theft Auto V","GTA5.exe","271590"),
                    ("gtav-enhanced","Grand Theft Auto V Enhanced","GTA5_Enhanced.exe","3240220"),
                    ("rdr2","Red Dead Redemption 2","RDR2.exe","1174180"),
                    ("rdr","Red Dead Redemption","RDR.exe","2668510"),
                    ("gtaiv","Grand Theft Auto IV: The Complete Edition","GTAIV.exe","12210"),
                    ("maxpayne3","Max Payne 3","MaxPayne3.exe","204100"),
                    ("lanoire","L.A. Noire","LANoire.exe","110800"),
                    ("bully","Bully: Scholarship Edition","Bully.exe","12200"),
                    ("gta3","Grand Theft Auto III","gta3.exe","12100"),
                    ("gtavc","Grand Theft Auto: Vice City","gta-vc.exe","12110"),
                    ("gtasa","Grand Theft Auto: San Andreas","gta_sa.exe","12120"),
                    ("gta3-de","Grand Theft Auto III – The Definitive Edition",r"Gameface\Binaries\Win64\LibertyCity.exe","1546970"),
                    ("gtavc-de","Grand Theft Auto: Vice City – The Definitive Edition",r"Gameface\Binaries\Win64\ViceCity.exe","1546990"),
                    ("gtasa-de","Grand Theft Auto: San Andreas – The Definitive Edition",r"Gameface\Binaries\Win64\SanAndreas.exe","1547000"),
                ];
                for root in roots(r"SOFTWARE\Rockstar Games") {
                    for sub in root.enum_keys().take(500).flatten() {
                        let Ok(key) = root.open_subkey(&sub) else { continue };
                        let Some(folder) = folder(&key, &["InstallFolder","InstallLocation","InstallDir"]) else { continue };
                        if !native_folder(&folder) { continue; }
                        if ["InstallFolderSteam","InstallFolderEpic"].iter().any(|f| text(&key,&[*f]).is_some_and(|p| path_key(Path::new(&p)) == path_key(&folder))) { continue; }
                        for (id,title,exe,steam) in known {
                            if let Some(exe) = exact_exe(&folder, exe) {
                                found.push(Found { id:id.into(), title:title.into(), folder:folder.clone(), exe, steam:Some(steam) });
                            }
                        }
                    }
                }
            }
        }
        found
    }
}

fn deduplicate(found: Vec<Found>) -> Vec<Found> {
    let mut groups: BTreeMap<String, Vec<Found>> = BTreeMap::new();
    for item in found {
        let group = groups.entry(item.id.clone()).or_default();
        if !group.iter().any(|g| path_key(&g.exe) == path_key(&item.exe)) { group.push(item); }
    }
    groups.into_values().filter_map(|mut g| if g.len() == 1 { g.pop() } else { None }).collect()
}

/// Explicit, sequential local scan. Each store retains its own stable IDs.
pub fn import_all(db:&Db)->Result<usize,String>{
    let mut total=0;
    for store in [Store::Ubisoft,Store::Rockstar,Store::Gog] {
        total+=import(db,store)?;
    }
    Ok(total)
}
pub fn import(db: &Db, store: Store) -> Result<usize, String> {
    let _guard = SCAN.lock().map_err(|_| "scan busy".to_string())?;
    #[cfg(windows)]
    let found = deduplicate(windows::scan(store));
    #[cfg(not(windows))]
    let found: Vec<Found> = Vec::new();
    library_write(db, store, found)
}

fn library_write(db: &Db, store: Store, found: Vec<Found>) -> Result<usize,String> {
    crate::library_actions::with_write_lock(|| {
        let mut existing = db.entries::<Value>(keys::GAMES).map_err(|e| e.to_string())?;
        let mut count = 0;
        for item in found {
            let object_id = format!("{}-{}", store.id(), item.id);
            let key = format!("custom:{object_id}");
            let exe = item.exe.to_string_lossy().into_owned();
            let folder = item.folder.to_string_lossy().into_owned();
            let matches: Vec<_> = existing.iter().enumerate().filter(|(_,(_,g))| {
                g.get("isDeleted").and_then(Value::as_bool) != Some(true)
                    && g.get("executablePath").and_then(Value::as_str).is_some_and(|p| path_key(Path::new(p)) == path_key(&item.exe))
            }).map(|(i,_)| i).collect();
            if matches.len() > 1 { continue; }
            if let Some(&i) = matches.first() {
                let (old_key, game) = &mut existing[i];
                // Never reclassify a native Steam or Epic import.
                if game.get("hasActiveSteamImport").and_then(Value::as_bool)==Some(true)
                    || game.get("hasActiveEpicImport").and_then(Value::as_bool)==Some(true) { continue; }
                if game.get("krystaStore").and_then(Value::as_str)==Some(store.id()) { continue; }
                let Some(obj) = game.as_object_mut() else { continue };
                obj.insert("krystaStore".into(), json!(store.id()));
                obj.insert("krystaStoreId".into(), json!(item.id));
                obj.insert("krystaInstallPath".into(), json!(folder));
                db.put_in(keys::GAMES, old_key, game).map_err(|e| e.to_string())?;
                count += 1;
                continue;
            }
            // A GOG account import creates the same stable identity as a
            // registry import. Fill only a missing executable, never replace
            // the user's manual executable or revive a deleted record.
            if store == Store::Gog {
                let owned:Vec<_>=existing.iter().enumerate().filter(|(_, (k,g))|{
                    k==&key || (g.get("krystaStore").and_then(Value::as_str)==Some("gog")
                        && g.get("krystaStoreId").and_then(Value::as_str)==Some(item.id.as_str()))
                }).map(|(i,_)|i).collect();
                if owned.len()>1 { continue; }
                if let Some(&i)=owned.first(){
                    let (old_key,game)=&mut existing[i];
                    if game.get("isDeleted").and_then(Value::as_bool)==Some(true)
                        || game.get("executablePath").and_then(Value::as_str).is_some_and(|p|!p.is_empty())
                        || game.get("hasActiveSteamImport").and_then(Value::as_bool)==Some(true)
                        || game.get("hasActiveEpicImport").and_then(Value::as_bool)==Some(true) { continue; }
                    let Some(obj)=game.as_object_mut() else {continue};
                    obj.insert("executablePath".into(),json!(exe));
                    obj.insert("executablePathUpdatedAt".into(),json!(crate::library_actions::now_iso()));
                    obj.insert("krystaStore".into(),json!("gog"));
                    obj.insert("krystaStoreId".into(),json!(item.id));
                    obj.insert("krystaInstallPath".into(),json!(folder));
                    db.put_in(keys::GAMES,old_key,game).map_err(|e|e.to_string())?;
                    count+=1;continue;
                }
            }
            // Link a single previously imported owned Ubisoft game when installed.
            if store == Store::Ubisoft {
                let name=normalized(&item.title);
                let owned:Vec<_>=existing.iter().enumerate().filter(|(_,(_,g))|{
                    g.get("krystaStore").and_then(Value::as_str)==Some("ubisoft")
                    && g.get("krystaUbisoftOwnedId").and_then(Value::as_str).is_some()
                    && g.get("isDeleted").and_then(Value::as_bool)!=Some(true)
                    && g.get("executablePath").and_then(Value::as_str).is_none_or(str::is_empty)
                    && g.get("title").and_then(Value::as_str).is_some_and(|s|normalized(s)==name)
                }).map(|(i,_)|i).collect();
                if owned.len()>1 { continue; }
                if let Some(&i)=owned.first(){
                    let (old_key,game)=&mut existing[i];
                    let Some(obj)=game.as_object_mut() else {continue};
                    obj.insert("executablePath".into(),json!(exe));
                    obj.insert("executablePathUpdatedAt".into(),json!(crate::library_actions::now_iso()));
                    obj.insert("krystaStoreId".into(),json!(item.id));
                    obj.insert("krystaInstallPath".into(),json!(folder));
                    db.put_in(keys::GAMES,old_key,game).map_err(|e|e.to_string())?;
                    count+=1;continue;
                }
            }
            // Preserve explicit deletions and any existing identity/manual path.
            if existing.iter().any(|(k,_)| k == &key) { continue; }
            let now = crate::library_actions::now_iso();
            let mut game = json!({"title":item.title,"shop":"custom","objectId":object_id,"remoteId":null,"isDeleted":false,
                "playTimeInMilliseconds":0,"lastTimePlayed":null,"addedToLibraryAt":now,"executablePath":exe,
                "executablePathUpdatedAt":now,"favorite":false,"krystaStore":store.id(),"krystaStoreId":item.id,"krystaInstallPath":folder});
            if let Some(id) = item.steam { game["catalogueGame"] = json!({"shop":"steam","objectId":id}); }
            let assets = json!({"updatedAt":chrono::Utc::now().timestamp_millis(),"shop":"custom","objectId":object_id,"title":item.title,
                "iconUrl":null,"libraryHeroImageUrl":"","libraryImageUrl":"","logoImageUrl":"","coverImageUrl":"","downloadSources":[]});
            db.put_in(keys::GAME_SHOP_ASSETS, &key, &assets).map_err(|e| e.to_string())?;
            db.put_in(keys::GAMES, &key, &game).map_err(|e| e.to_string())?;
            existing.push((key,game)); count += 1;
        }
        Ok(count)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn distinct_editions_and_numeric_ids() {
        assert_ne!(normalized("GTA V"), normalized("GTA V Enhanced"));
        assert!(numeric_id("123")); assert!(!numeric_id("../123"));
    }
    #[test] fn ambiguous_installations_not_guessed() {
        let item = |path:&str| Found {id:"1".into(),title:"Game".into(),folder:PathBuf::from("game"),exe:PathBuf::from(path),steam:None};
        assert_eq!(deduplicate(vec![item("a.exe"),item("a.exe")]).len(),1);
        assert!(deduplicate(vec![item("a.exe"),item("b.exe")]).is_empty());
    }
}
