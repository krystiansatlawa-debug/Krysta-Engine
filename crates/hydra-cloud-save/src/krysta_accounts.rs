//! Private cloud account migration and explicit read-only connection probes.
//! Never persists plaintext secrets or enables sync automatically.
use hydra_db::Db;
use serde::{Deserialize, Serialize};
use reqwest::{Client, Url};
use std::io::Read;
use std::sync::Mutex;
use std::time::Duration;

const KEY: &str = "krysta-private-cloud-credentials-v1";
const MAX: usize = 256 * 1024;
static IMPORT: Mutex<()> = Mutex::new(());

#[derive(Debug, PartialEq, Eq)]
pub enum AccountError { Missing, Invalid, Encryption, Storage, AlreadyImported, Transport, Http(u16) }

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Google {
    pub client_id: String,
    pub client_secret: String,
    pub refresh_token: String,
}
#[derive(Serialize, Deserialize)]
pub struct Synology {
    pub url: String,
    pub username: String,
    pub password: String,
}
#[derive(Serialize, Deserialize, Default)]
struct Accounts {
    google: Option<Google>,
    synology: Option<Synology>,
}

fn valid_string(s: &str) -> bool {
    !s.is_empty() && s.len() <= 32768 && !s.chars().any(|c| c.is_control())
}

fn nas_url(root: &str) -> Result<Url, AccountError> {
    let url = Url::parse(root).map_err(|_| AccountError::Invalid)?;
    if url.scheme() != "https" || url.host_str().is_none() || !url.username().is_empty()
        || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
        return Err(AccountError::Invalid);
    }
    Ok(url)
}

fn parse(plain: &str) -> Result<Accounts, AccountError> {
    if plain.len() > MAX { return Err(AccountError::Invalid); }
    let a: Accounts = serde_json::from_str(plain).map_err(|_| AccountError::Invalid)?;
    if a.google.is_none() && a.synology.is_none() { return Err(AccountError::Missing); }
    if let Some(g) = &a.google {
        if !valid_string(&g.client_id) || !g.client_id.ends_with(".apps.googleusercontent.com")
            || !valid_string(&g.client_secret) || !valid_string(&g.refresh_token) {
            return Err(AccountError::Invalid);
        }
    }
    if let Some(s) = &a.synology {
        nas_url(&s.url)?;
        if !valid_string(&s.username) || !valid_string(&s.password) {
            return Err(AccountError::Invalid);
        }
    }
    Ok(a)
}

fn encrypted_record(a: &Accounts) -> Result<(String, bool), AccountError> {
    if !hydra_safe_storage::is_encryption_available() { return Err(AccountError::Encryption); }
    let plain = serde_json::to_string(a).map_err(|_| AccountError::Invalid)?;
    let (value, encrypted) = hydra_safe_storage::seal(&plain).map_err(|_| AccountError::Encryption)?;
    if !encrypted { return Err(AccountError::Encryption); }
    Ok((value, true))
}

/// Explicit user action only; original file is untouched. Never overwrite an
/// existing native account. Legacy basic_text on Linux is rejected.
pub fn import_legacy(db: &Db) -> Result<(), AccountError> {
    let _guard = IMPORT.lock().map_err(|_| AccountError::Storage)?;
    if db.get_value(KEY).is_some() { return Err(AccountError::AlreadyImported); }
    let root = hydra_db::paths::electron_user_data().ok_or(AccountError::Missing)?;
    let path = root.join("krysta-cloud-accounts.bin");
    let meta = std::fs::symlink_metadata(&path).map_err(|_| AccountError::Missing)?;
    if !meta.file_type().is_file() || meta.len() > MAX as u64 { return Err(AccountError::Invalid); }
    let mut blob = Vec::new();
    std::fs::File::open(path).map_err(|_| AccountError::Storage)?
        .take(MAX as u64 + 1).read_to_end(&mut blob).map_err(|_| AccountError::Storage)?;
    if blob.len() > MAX || (cfg!(target_os = "linux") && blob.starts_with(b"v10")) {
        return Err(AccountError::Encryption);
    }
    let plain = hydra_safe_storage::decrypt_string(&blob).map_err(|_| AccountError::Encryption)?;
    let accounts = parse(&plain)?;
    let (value, encrypted) = encrypted_record(&accounts)?;
    db.put(KEY, &serde_json::json!({"value":value,"encrypted":encrypted})).map_err(|_| AccountError::Storage)
}

fn load(db: &Db) -> Result<Accounts, AccountError> {
    let record = db.get_value(KEY).ok_or(AccountError::Missing)?;
    if record.get("encrypted").and_then(serde_json::Value::as_bool) != Some(true) {
        return Err(AccountError::Encryption);
    }
    let value = record.get("value").and_then(serde_json::Value::as_str).ok_or(AccountError::Invalid)?;
    if value.len() > MAX * 2 { return Err(AccountError::Invalid); }
    let plain = hydra_safe_storage::open(value, true).ok_or(AccountError::Encryption)?;
    parse(&plain)
}

fn client() -> Result<Client, AccountError> {
    Client::builder().redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30)).build().map_err(|_| AccountError::Transport)
}

/// Refresh on demand; no tokens in logs, settings, or errors.
pub async fn google_access_token(db: &Db) -> Result<String, AccountError> {
    let g = load(db)?.google.ok_or(AccountError::Missing)?;
    let mut form = Url::parse("https://oauth2.googleapis.com/token").map_err(|_| AccountError::Invalid)?;
    form.query_pairs_mut().append_pair("client_id", &g.client_id)
        .append_pair("client_secret", &g.client_secret)
        .append_pair("refresh_token", &g.refresh_token)
        .append_pair("grant_type", "refresh_token");
    let body = form.query().ok_or(AccountError::Invalid)?.to_string();
    let mut res = client()?.post("https://oauth2.googleapis.com/token")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body).send().await.map_err(|_| AccountError::Transport)?;
    if !res.status().is_success() { return Err(AccountError::Http(res.status().as_u16())); }
    let mut bytes = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| AccountError::Transport)? {
        if chunk.len() > MAX - bytes.len() { return Err(AccountError::Invalid); }
        bytes.extend_from_slice(&chunk);
    }
    let v: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| AccountError::Invalid)?;
    v.get("access_token").and_then(serde_json::Value::as_str)
        .filter(|s| valid_string(s)).map(str::to_owned).ok_or(AccountError::Invalid)
}

/// Explicit read-only account verification, never creates a folder.
pub async fn probe_synology(db: &Db) -> Result<(), AccountError> {
    let s = load(db)?.synology.ok_or(AccountError::Missing)?;
    let method = reqwest::Method::from_bytes(b"PROPFIND").map_err(|_| AccountError::Invalid)?;
    let res = client()?.request(method, nas_url(&s.url)?)
        .basic_auth(s.username, Some(s.password)).header("Depth", "0")
        .header("Content-Type", "application/xml")
        .body(r#"<?xml version="1.0"?><propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>"#)
        .send().await.map_err(|_| AccountError::Transport)?;
    if res.status().as_u16() != 207 { return Err(AccountError::Http(res.status().as_u16())); }
    Ok(())
}

/// Explicit recovery using imported credentials, with no automatic restore.
pub async fn recover_snapshot(db: &Db, provider: &str, game_key: &str, id: &str, user_data: &std::path::Path) -> Result<std::path::PathBuf, super::krysta_private::ReadError> {
    use super::krysta_private::{self, ReadError};
    match provider {
        "google" => {
            let token = google_access_token(db).await.map_err(|_| ReadError::Transport)?;
            krysta_private::recover_google(&token, game_key, id, user_data).await
        }
        "synology" => {
            let s = load(db).map_err(|_| ReadError::Missing)?.synology.ok_or(ReadError::Missing)?;
            krysta_private::recover_synology(&s.url, &s.username, &s.password, game_key, id, user_data).await
        }
        _ => Err(ReadError::InvalidEndpoint),
    }
}


const ACTIVE: &str = "krysta-private-backup-provider-v1";
const RECEIPTS: &str = "krysta-private-backup-receipts-v1";
const PRELAUNCH:&str="krysta-private-prelaunch-v1";
const STATUS:&str="krysta-private-sync-status-v1";
const RETENTION:&str="krysta-private-replace-owned-v1";
pub fn replace_previous(db:&Db)->bool{db.get::<bool>(RETENTION)==Some(true)}
pub fn set_replace_previous(db:&Db,enabled:bool)->Result<(),AccountError>{
    if enabled&&active_provider(db).is_none(){return Err(AccountError::Missing);}
    db.put(RETENTION,&enabled).map_err(|_|AccountError::Storage)
}
fn owned_receipt(v:Option<&serde_json::Value>)->Option<(&str,&str)>{
    let v=v?;
    Some((v.get("id")?.as_str()?,v.get("ownedManifest")?.as_str()?))
}
fn receipt_value(id:&str,fingerprint:&str,owned:Option<&str>)->serde_json::Value{
    let mut value=serde_json::json!({"id":id,"fingerprint":fingerprint});
    if let Some(digest)=owned{value["ownedManifest"]=serde_json::json!(digest);}
    value
}
pub fn prelaunch_enabled(db:&Db)->bool{db.get::<bool>(PRELAUNCH)==Some(true)}
pub fn set_prelaunch(db:&Db,enabled:bool)->Result<(),AccountError>{
    if enabled&&active_provider(db).is_none(){return Err(AccountError::Missing);}
    db.put(PRELAUNCH,&enabled).map_err(|_|AccountError::Storage)
}
pub fn last_status(db:&Db)->Option<(String,String)>{
    let v=db.get_value(STATUS)?;
    Some((v.get("state")?.as_str()?.to_owned(),v.get("at")?.as_str()?.to_owned()))
}
pub fn status(db:&Db,state:&str){
    let _=db.put(STATUS,&serde_json::json!({"state":state,"at":chrono::Utc::now().format("%Y-%m-%d %H:%M UTC").to_string()}));
}

static BACKUP: Mutex<()> = Mutex::new(());

pub fn active_provider(db: &Db) -> Option<String> {
    db.get::<String>(ACTIVE).filter(|s| s == "google" || s == "synology")
}
pub fn disable_backup(db: &Db) -> Result<(), AccountError> {
    db.delete(PRELAUNCH).map_err(|_|AccountError::Storage)?;
    db.delete(RETENTION).map_err(|_|AccountError::Storage)?;
    db.delete(ACTIVE).map_err(|_| AccountError::Storage)
}
pub fn enable_backup(db: &Db, provider: &str) -> Result<(), AccountError> {
    let a = load(db)?;
    match provider {
        "google" if a.google.is_some() => {},
        "synology" if a.synology.is_some() => {},
        _ => return Err(AccountError::Missing),
    }
    if active_provider(db).as_deref()!=Some(provider){set_prelaunch(db,false)?;set_replace_previous(db,false)?;}
    db.put(ACTIVE, &provider).map_err(|_| AccountError::Storage)
}

/// Run on a worker thread. Explicit opt-in only, sequential across games.
/// Private backups are append-only until automatic restore is validated.
pub fn backup_game(ctx: &super::Ctx, game: &super::model::GameId, any_running: impl Fn() -> bool) -> Result<bool, super::krysta_private::ReadError> {
    use super::krysta_private::{self as private, ReadError};
    use sha2::{Digest, Sha256};
    let Some(provider) = active_provider(&ctx.db) else { return Ok(false); };
    let _guard = BACKUP.lock().map_err(|_| ReadError::Storage)?;
    let stopped = || !any_running() && !ctx.game_running(game) && active_provider(&ctx.db).as_deref() == Some(provider.as_str());
    if !stopped() { return Ok(false); }
    let record = ctx.game(game).ok_or(ReadError::Missing)?;
    if record.get("executablePath").and_then(serde_json::Value::as_str).is_none_or(str::is_empty) { return Ok(false); }
    let files = super::save_files::private_save_files(ctx, game).map_err(|_| ReadError::Missing)?;
    if files.is_empty() { return Ok(false); }
    let paths: Vec<_> = files.into_iter().map(|f| f.absolute_path).collect();
    let snapshot = private::local_snapshot(&paths, &ctx.user_data, &stopped)?;
    let account = load(&ctx.db).map_err(|_| ReadError::Missing)?;
    let account_json = match provider.as_str() {
        "google" => serde_json::to_vec(&account.google),
        "synology" => serde_json::to_vec(&account.synology),
        _ => return Err(ReadError::InvalidEndpoint),
    }.map_err(|_| ReadError::InvalidEntry)?;
    let identity = format!("{:x}", Sha256::digest(account_json));
    // Legacy exact game ID remains readable by Krysta 1.x; no cross-edition merging.
    let key = format!("{:x}", Sha256::digest(game.level_key().as_bytes()));
    let receipt_key = format!("{provider}:{identity}:{key}");
    let prior=ctx.db.get_in::<serde_json::Value>(RECEIPTS,&receipt_key);
    super::block_on(async {
        let reused=if provider=="google"{
            let token=google_access_token(&ctx.db).await.map_err(|_|ReadError::Transport)?;
            let reused=private::reuse_google(&token,&key,&snapshot,&stopped).await?;
            if reused.is_none(){private::upload_google(&token,&key,&snapshot,&stopped).await?;}
            reused
        }else{
            let s=account.synology.as_ref().ok_or(ReadError::Missing)?;
            let reused=private::reuse_synology(&s.url,&s.username,&s.password,&key,&snapshot,&stopped).await?;
            if reused.is_none(){private::upload_synology(&s.url,&s.username,&s.password,&key,&snapshot,&stopped).await?;}
            reused
        };
        let id=reused.as_deref().unwrap_or(snapshot.id());
        let digest=if reused.is_none(){Some(snapshot.manifest_digest()?)}else{owned_receipt(prior.as_ref()).filter(|(old,_)|*old==id).map(|(_,d)|d.to_owned())};
        ctx.db.put_in(RECEIPTS,&receipt_key,&receipt_value(id,&snapshot.fingerprint,digest.as_deref())).map_err(|_|ReadError::Storage)?;
        if reused.is_none()&&replace_previous(&ctx.db){
            if let Some((old,old_digest))=owned_receipt(prior.as_ref()){
                let allowed=||stopped()&&replace_previous(&ctx.db);
                let retired=if provider=="google"{
                    match google_access_token(&ctx.db).await{Ok(token)=>private::retire_google(&token,&key,old,old_digest,&snapshot,&allowed).await,Err(_)=>Err(ReadError::Transport)}
                }else if let Some(s)=account.synology.as_ref(){private::retire_synology(&s.url,&s.username,&s.password,&key,old,old_digest,&snapshot,&allowed).await}else{Ok(false)};
                if !matches!(retired,Ok(true)){log::warn!("Krysta retention skipped: prior save snapshot preserved or retirement not confirmed");}
            }
        }
        Ok(reused.is_none())
    })
}


/// Conservative automatic restore, opt-in and fail-open before touching
/// files. Network discovery is time-bounded; only exact game IDs are used.
pub fn before_launch(ctx:&super::Ctx,game:&super::model::GameId,any_running:impl Fn()->bool)->Result<(),super::krysta_private::ReadError>{
    use super::krysta_private::{self as private,ReadError,PrelaunchChoice};
    use sha2::{Digest,Sha256};
    if !prelaunch_enabled(&ctx.db){return Ok(());}
    let Some(provider)=active_provider(&ctx.db) else{return Ok(());};
    let Ok(_guard)=BACKUP.try_lock() else{status(&ctx.db,"busy");return Ok(());};
    let stopped=||!any_running()&&!ctx.game_running(game)&&active_provider(&ctx.db).as_deref()==Some(provider.as_str())&&prelaunch_enabled(&ctx.db);
    if !stopped(){status(&ctx.db,"busy");return Ok(());}
    let account=load(&ctx.db).map_err(|_|ReadError::Missing)?;
    let account_json=match provider.as_str(){
        "google"=>serde_json::to_vec(&account.google),
        "synology"=>serde_json::to_vec(&account.synology),
        _=>return Err(ReadError::InvalidEndpoint),
    }.map_err(|_|ReadError::InvalidEntry)?;
    let identity=format!("{:x}",Sha256::digest(account_json));
    let key=format!("{:x}",Sha256::digest(game.level_key().as_bytes()));
    let receipt_key=format!("{provider}:{identity}:{key}");
    let Some(receipt)=ctx.db.get_in::<serde_json::Value>(RECEIPTS,&receipt_key) else{status(&ctx.db,"no_baseline");return Ok(());};
    let baseline=receipt.get("fingerprint").and_then(serde_json::Value::as_str).ok_or(ReadError::InvalidManifest)?;
    let id=receipt.get("id").and_then(serde_json::Value::as_str).ok_or(ReadError::InvalidManifest)?;
    let files=super::save_files::private_save_files(ctx,game).map_err(|_|ReadError::Missing)?;
    let paths:Vec<_>=files.into_iter().map(|f|f.absolute_path).collect();
    if paths.is_empty(){status(&ctx.db,"no_local_files");return Ok(());}
    let local=private::local_snapshot(&paths,&ctx.user_data,&stopped)?;
    if local.fingerprint!=baseline{status(&ctx.db,"local_kept");return Ok(());}
    let downloaded:Option<(String,std::path::PathBuf,String)>=super::block_on(async {
        tokio::time::timeout(Duration::from_secs(20),async {
            if provider=="google"{
                let token=google_access_token(&ctx.db).await.map_err(|_|ReadError::Transport)?;
                match private::prelaunch_google(&token,&key,id,baseline,&local.fingerprint).await?{
                    PrelaunchChoice::Restore(k,id,expected)=>{
                        let dir=private::recover_google(&token,&k,&id,&ctx.user_data).await?;
                        Ok::<_,ReadError>(Some((id,dir,expected)))
                    },
                    PrelaunchChoice::Unchanged=>{status(&ctx.db,"unchanged");Ok(None)},
                    PrelaunchChoice::KeepLocal=>{status(&ctx.db,"local_kept");Ok(None)},
                }
            }else{
                let s=account.synology.ok_or(ReadError::Missing)?;
                match private::prelaunch_synology(&s.url,&s.username,&s.password,&key,id,baseline,&local.fingerprint).await?{
                    PrelaunchChoice::Restore(k,id,expected)=>{
                        let dir=private::recover_synology(&s.url,&s.username,&s.password,&k,&id,&ctx.user_data).await?;
                        Ok::<_,ReadError>(Some((id,dir,expected)))
                    },
                    PrelaunchChoice::Unchanged=>{status(&ctx.db,"unchanged");Ok(None)},
                    PrelaunchChoice::KeepLocal=>{status(&ctx.db,"local_kept");Ok(None)},
                }
            }
        }).await.map_err(|_|ReadError::Transport)?
    })?;
    if let Some((id,dir,expected))=downloaded{
        let fingerprint=private::recovered_fingerprint(&dir)?;
        if fingerprint!=expected{return Err(ReadError::Integrity);}
        // Restore rechecks every local byte against the known baseline.
        private::restore_checked(&dir,&paths,&ctx.user_data,Some(baseline),&stopped)?;
        ctx.db.put_in(RECEIPTS,&receipt_key,&serde_json::json!({"id":id,"fingerprint":fingerprint})).map_err(|_|ReadError::Storage)?;
        status(&ctx.db,"restored");
    }
    Ok(())
}

/// Separate cloud namespaces for private media, never mixed with save manifests.
pub fn backup_media(ctx:&super::Ctx,game:&super::model::GameId,any_running:impl Fn()->bool)->Result<usize,super::krysta_private::ReadError>{
    use super::{krysta_media as media,krysta_private as private};
    use private::ReadError;
    use sha2::{Digest,Sha256};
    let Some(provider)=active_provider(&ctx.db) else{return Ok(0);};
    let _guard=BACKUP.lock().map_err(|_|ReadError::Storage)?;
    let stopped=||!any_running()&&!ctx.game_running(game)&&active_provider(&ctx.db).as_deref()==Some(provider.as_str());
    if !stopped(){return Ok(0);}
    let account=load(&ctx.db).map_err(|_|ReadError::Missing)?;
    let account_json=if provider=="google"{serde_json::to_vec(&account.google)}else{serde_json::to_vec(&account.synology)}.map_err(|_|ReadError::InvalidEntry)?;
    let identity=format!("{:x}",Sha256::digest(account_json));
    let mut count=0;
    for category in media::CATEGORIES{
        if !media::enabled(&ctx.db,category)||!stopped(){continue;}
        let Some((paths,metadata))=media::collect(ctx,game,category)? else{continue;};
        let allowed=||stopped()&&media::enabled(&ctx.db,category);
        let snapshot=private::media_snapshot(&paths,&metadata,&ctx.user_data,&allowed)?;
        let key=media::cloud_key(game,category);
        let receipt_key=format!("{provider}:{identity}:{key}");
        let prior=ctx.db.get_in::<serde_json::Value>(RECEIPTS,&receipt_key);
        let uploaded=super::block_on(async {
            let reused=if provider=="google"{
                let token=google_access_token(&ctx.db).await.map_err(|_|ReadError::Transport)?;
                let reused=private::reuse_google(&token,&key,&snapshot,&allowed).await?;
                if reused.is_none(){private::upload_google(&token,&key,&snapshot,&allowed).await?;}
                reused
            }else{
                let s=account.synology.as_ref().ok_or(ReadError::Missing)?;
                let reused=private::reuse_synology(&s.url,&s.username,&s.password,&key,&snapshot,&allowed).await?;
                if reused.is_none(){private::upload_synology(&s.url,&s.username,&s.password,&key,&snapshot,&allowed).await?;}
                reused
            };
            let id=reused.as_deref().unwrap_or(snapshot.id());
            let digest=if reused.is_none(){Some(snapshot.manifest_digest()?)}else{owned_receipt(prior.as_ref()).filter(|(old,_)|*old==id).map(|(_,d)|d.to_owned())};
            ctx.db.put_in(RECEIPTS,&receipt_key,&receipt_value(id,&snapshot.fingerprint,digest.as_deref())).map_err(|_|ReadError::Storage)?;
            if reused.is_none()&&replace_previous(&ctx.db){
                if let Some((old,old_digest))=owned_receipt(prior.as_ref()){
                    let retire_allowed=||allowed()&&replace_previous(&ctx.db);
                    let retired=if provider=="google"{
                        match google_access_token(&ctx.db).await{Ok(token)=>private::retire_google(&token,&key,old,old_digest,&snapshot,&retire_allowed).await,Err(_)=>Err(ReadError::Transport)}
                    }else if let Some(s)=account.synology.as_ref(){private::retire_synology(&s.url,&s.username,&s.password,&key,old,old_digest,&snapshot,&retire_allowed).await}else{Ok(false)};
                    if !matches!(retired,Ok(true)){log::warn!("Krysta retention skipped: prior media snapshot preserved or retirement not confirmed");}
                }
            }
            Ok::<_,ReadError>(reused.is_none())
        })?;
        if uploaded{count+=1;}
    }
    Ok(count)
}

pub fn recover_media(ctx:&super::Ctx,game:&super::model::GameId,category:&str)->Result<std::path::PathBuf,super::krysta_private::ReadError>{
    use super::{krysta_private as private,krysta_media as media};
    use private::ReadError;
    if !media::CATEGORIES.contains(&category){return Err(ReadError::InvalidEntry);}
    let _guard=BACKUP.lock().map_err(|_|ReadError::Storage)?;
    if ctx.game_running(game){return Err(ReadError::Integrity);}
    let provider=active_provider(&ctx.db).ok_or(ReadError::Missing)?;
    let key=media::cloud_key(game,category);
    let account=load(&ctx.db).map_err(|_|ReadError::Missing)?;
    let dir=super::block_on(async {
        if provider=="google"{
            let token=google_access_token(&ctx.db).await.map_err(|_|ReadError::Transport)?;
            let (k,id)=private::latest_google(&token,&[key]).await?;
            private::recover_google(&token,&k,&id,&ctx.user_data).await
        }else{
            let s=account.synology.ok_or(ReadError::Missing)?;
            let (k,id)=private::latest_synology(&s.url,&s.username,&s.password,&[key]).await?;
            private::recover_synology(&s.url,&s.username,&s.password,&k,&id,&ctx.user_data).await
        }
    })?;
    private::export_media(&dir)
}

pub fn recover_last_backup(ctx: &super::Ctx, game: &super::model::GameId) -> Result<std::path::PathBuf, super::krysta_private::ReadError> {
    use super::krysta_private::{self as private, ReadError};
    use sha2::{Digest, Sha256};
    use unicode_normalization::UnicodeNormalization;
    let _guard = BACKUP.lock().map_err(|_| ReadError::Storage)?;
    if ctx.game_running(game) { return Err(ReadError::Integrity); }
    let provider = active_provider(&ctx.db).ok_or(ReadError::Missing)?;
    let account = load(&ctx.db).map_err(|_| ReadError::Missing)?;
    let record = ctx.game(game).ok_or(ReadError::Missing)?;
    let mut keys = vec![format!("{:x}", Sha256::digest(game.level_key().as_bytes()))];
    if game.shop != "launchbox" {
        if let Some(title) = record.get("title").and_then(serde_json::Value::as_str) {
            let normalized = title.nfkc().collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
            if !normalized.is_empty() {
                let key = format!("{:x}", Sha256::digest(format!("krysta-save-title-v1:{normalized}").as_bytes()));
                if !keys.contains(&key) { keys.push(key); }
            }
        }
    }
    super::block_on(async {
        if provider == "google" {
            let token = google_access_token(&ctx.db).await.map_err(|_| ReadError::Transport)?;
            let (key, id) = private::latest_google(&token, &keys).await?;
            private::recover_google(&token, &key, &id, &ctx.user_data).await
        } else {
            let s = account.synology.ok_or(ReadError::Missing)?;
            let (key, id) = private::latest_synology(&s.url, &s.username, &s.password, &keys).await?;
            private::recover_synology(&s.url, &s.username, &s.password, &key, &id, &ctx.user_data).await
        }
    })
}

/// Explicit user-confirmed restore of the newest remote snapshot, restricted
/// to the exact save files currently recognized by the game scanner.
pub fn restore_last_backup(ctx: &super::Ctx, game: &super::model::GameId, any_running: impl Fn() -> bool) -> Result<std::path::PathBuf, super::krysta_private::ReadError> {
    use super::krysta_private::{self, ReadError};
    if any_running() || ctx.game_running(game) { return Err(ReadError::Integrity); }
    let recovered = recover_last_backup(ctx, game)?;
    let _guard = BACKUP.lock().map_err(|_| ReadError::Storage)?;
    let files = super::save_files::private_save_files(ctx, game).map_err(|_| ReadError::Missing)?;
    let paths: Vec<_> = files.into_iter().map(|f| f.absolute_path).collect();
    krysta_private::restore_existing(&recovered, &paths, &ctx.user_data, || !any_running() && !ctx.game_running(game))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_accounts_validate() {
        assert!(parse(r#"{"google":{"clientId":"demo.apps.googleusercontent.com","clientSecret":"demo","refreshToken":"demo"}}"#).is_ok());
        assert!(parse(r#"{"synology":{"url":"https://nas.example/dav/","username":"u","password":"p"}}"#).is_ok());
    }
    #[test]
    fn rejects_invalid_accounts() {
        assert_eq!(parse("{}").err(), Some(AccountError::Missing));
        assert_eq!(parse(r#"{"synology":{"url":"http://nas.example/","username":"u","password":"p"}}"#).err(), Some(AccountError::Invalid));
        assert_eq!(parse(r#"{"synology":{"url":"https://u:p@nas.example/","username":"u","password":"p"}}"#).err(), Some(AccountError::Invalid));
    }
}
