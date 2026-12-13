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
