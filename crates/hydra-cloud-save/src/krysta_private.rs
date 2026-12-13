//! Read-only compatibility with Krysta 1.x private cloud manifests.
//! No restore, delete, upload, credential persistence or automatic sync here.
use chrono::{DateTime, FixedOffset};
use reqwest::{Client, Response, Url};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::time::Duration;

const MAX_MANIFEST: usize = 8 * 1024 * 1024;
const MAX_FILE: u64 = 64 * 1024 * 1024;
const MAX_TOTAL: u64 = 5 * 1024 * 1024 * 1024;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub id: String,
    pub created_at: String,
    pub files: Vec<Entry>,
    pub native: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub original: String,
    pub size: u64,
    pub sha256: Option<String>,
    pub encoding: Option<String>,
    pub stored_size: Option<u64>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ReadError {
    InvalidId,
    InvalidManifest,
    InvalidEntry,
    TooLarge,
    InvalidEndpoint,
    Transport,
    Http(u16),
    Integrity,
    Unverified,
    Encoded,
}

fn hex(s: &str) -> bool {
    s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn uuid(s: &str) -> bool {
    let parts: Vec<_> = s.split('-').collect();
    parts.len() == 5 && parts.iter().zip([8, 4, 4, 4, 12])
        .all(|(p, n)| p.len() == n && hex(p))
}

pub fn parse_manifest(bytes: &[u8], expected_id: &str) -> Result<Manifest, ReadError> {
    if !uuid(expected_id) { return Err(ReadError::InvalidId); }
    if bytes.len() > MAX_MANIFEST { return Err(ReadError::TooLarge); }
    let manifest: Manifest = serde_json::from_slice(bytes).map_err(|_| ReadError::InvalidManifest)?;
    if manifest.id != expected_id
        || DateTime::<FixedOffset>::parse_from_rfc3339(&manifest.created_at).is_err()
        || manifest.files.is_empty() || manifest.files.len() > 5000
    { return Err(ReadError::InvalidManifest); }
    let mut names = HashSet::new();
    let mut total = 0u64;
    for entry in &manifest.files {
        if entry.name.is_empty() || entry.name.len() > 32
            || !entry.name.bytes().all(|b| b.is_ascii_digit())
            || !names.insert(entry.name.as_str())
            || entry.original.is_empty() || entry.original.len() > 32768
            || entry.original.contains('\0')
            || entry.sha256.as_ref().is_some_and(|s| s.len() != 64 || !hex(s))
        { return Err(ReadError::InvalidEntry); }
        if entry.size > MAX_FILE { return Err(ReadError::TooLarge); }
        match entry.encoding.as_deref() {
            None if entry.stored_size.is_none() => {}
            Some("gzip") if entry.stored_size.is_some_and(|n| n > 0 && n < entry.size) => {}
            _ => return Err(ReadError::InvalidEntry),
        }
        total = total.checked_add(entry.size).ok_or(ReadError::TooLarge)?;
        if total > MAX_TOTAL { return Err(ReadError::TooLarge); }
    }
    Ok(manifest)
}

/// Verify decoded bytes, never use original paths as write destinations.
pub fn verify_decoded(entry: &Entry, bytes: &[u8]) -> Result<(), ReadError> {
    let expected = entry.sha256.as_ref().ok_or(ReadError::Unverified)?;
    if bytes.len() as u64 != entry.size || format!("{:x}", Sha256::digest(bytes)) != *expected {
        return Err(ReadError::Integrity);
    }
    Ok(())
}

fn client() -> Result<Client, ReadError> {
    Client::builder().redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30)).build().map_err(|_| ReadError::Transport)
}

async fn bounded(mut response: Response, max: usize) -> Result<Vec<u8>, ReadError> {
    if !response.status().is_success() {
        return Err(ReadError::Http(response.status().as_u16()));
    }
    if response.content_length().is_some_and(|n| n > max as u64) {
        return Err(ReadError::TooLarge);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| ReadError::Transport)? {
        if chunk.len() > max - bytes.len() { return Err(ReadError::TooLarge); }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

/// Google Drive file IDs must come from an authenticated folder lookup.
/// The caller supplies an access token; this code never stores it.
pub async fn read_google_manifest(token: &str, file_id: &str, snapshot_id: &str) -> Result<Manifest, ReadError> {
    if !uuid(snapshot_id) || file_id.is_empty() || file_id.len() > 256
        || !file_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    { return Err(ReadError::InvalidId); }
    let mut url = Url::parse("https://www.googleapis.com/drive/v3/files/").map_err(|_| ReadError::InvalidEndpoint)?;
    url.path_segments_mut().map_err(|_| ReadError::InvalidEndpoint)?.pop_if_empty().push(file_id);
    url.query_pairs_mut().append_pair("alt", "media");
    let response = client()?.get(url).bearer_auth(token).send().await.map_err(|_| ReadError::Transport)?;
    parse_manifest(&bounded(response, MAX_MANIFEST).await?, snapshot_id)
}

fn synology_manifest_url(root: &str, game_key: &str, snapshot_id: &str) -> Result<Url, ReadError> {
    if game_key.len() != 64 || !hex(game_key) || !uuid(snapshot_id) {
        return Err(ReadError::InvalidId);
    }
    let mut url = Url::parse(root).map_err(|_| ReadError::InvalidEndpoint)?;
    if url.scheme() != "https" || url.host_str().is_none() || !url.username().is_empty()
        || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
        return Err(ReadError::InvalidEndpoint);
    }
    url.path_segments_mut().map_err(|_| ReadError::InvalidEndpoint)?.pop_if_empty()
        .push("Krysta Cloud").push(&format!("{game_key}-{snapshot_id}")).push("manifest.json");
    Ok(url)
}

/// Read an existing legacy WebDAV manifest. Caller supplies the configured root
/// and credentials after explicit account connection. Redirects are rejected.
pub async fn read_synology_manifest(root: &str, username: &str, password: &str, game_key: &str, snapshot_id: &str) -> Result<Manifest, ReadError> {
    let url = synology_manifest_url(root, game_key, snapshot_id)?;
    let response = client()?.get(url).basic_auth(username, Some(password)).send().await.map_err(|_| ReadError::Transport)?;
    parse_manifest(&bounded(response, MAX_MANIFEST).await?, snapshot_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    const ID: &str = "12345678-1234-1234-1234-123456789abc";
    fn fixture() -> serde_json::Value {
        json!({"id":ID,"createdAt":"2026-12-06T12:00:00Z","files":[
            {"name":"0","original":"C:/game/save.dat","size":3,"sha256":format!("{:x}", Sha256::digest(b"abc"))}
        ]})
    }
    fn parse(v: serde_json::Value) -> Result<Manifest, ReadError> {
        parse_manifest(&serde_json::to_vec(&v).unwrap(), ID)
    }
    #[test]
    fn legacy_manifest_and_checksum() {
        let m = parse(fixture()).unwrap();
        assert_eq!(verify_decoded(&m.files[0], b"abc"), Ok(()));
        assert_eq!(verify_decoded(&m.files[0], b"abd"), Err(ReadError::Integrity));
    }
    #[test]
    fn rejects_traversal_and_duplicate_names() {
        let mut v = fixture();
        v["files"][0]["name"] = json!("../save");
        assert_eq!(parse(v).unwrap_err(), ReadError::InvalidEntry);
        let mut v = fixture();
        let entry = v["files"][0].clone();
        v["files"].as_array_mut().unwrap().push(entry);
        assert_eq!(parse(v).unwrap_err(), ReadError::InvalidEntry);
    }
    #[test]
    fn rejects_wrong_snapshot_and_excessive_size() {
        let mut v = fixture();
        v["id"] = json!("wrong");
        assert_eq!(parse(v).unwrap_err(), ReadError::InvalidManifest);
        let mut v = fixture();
        v["files"][0]["size"] = json!(MAX_FILE + 1);
        assert_eq!(parse(v).unwrap_err(), ReadError::TooLarge);
    }
    #[test]
    fn missing_hash_is_not_verified() {
        let mut v = fixture();
        v["files"][0].as_object_mut().unwrap().remove("sha256");
        let m = parse(v).unwrap();
        assert_eq!(verify_decoded(&m.files[0], b"abc"), Err(ReadError::Unverified));
    }
    #[test]
    fn webdav_requires_https_and_no_embedded_credentials() {
        let key = "a".repeat(64);
        assert_eq!(synology_manifest_url("http://nas.example/", &key, ID), Err(ReadError::InvalidEndpoint));
        assert_eq!(synology_manifest_url("https://user:pass@nas.example/", &key, ID), Err(ReadError::InvalidEndpoint));
        let url = synology_manifest_url("https://nas.example/dav/", &key, ID).unwrap();
        assert!(url.path().ends_with("/manifest.json"));
        assert!(url.path().contains("/dav/Krysta%20Cloud/"));
    }
}
