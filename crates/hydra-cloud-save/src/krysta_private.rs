//! Compatibility with Krysta 1.x private cloud manifests and append-only backups.
//! Downloads verified copies to a separate recovery directory, never to game paths.
use chrono::{DateTime, FixedOffset};
use reqwest::{Client, Response, Url};
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::time::Duration;

const MAX_MANIFEST: usize = 8 * 1024 * 1024;
const MAX_FILE: u64 = 64 * 1024 * 1024;
const MAX_TOTAL: u64 = 5 * 1024 * 1024 * 1024;

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub id: String,
    pub created_at: String,
    pub files: Vec<Entry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub original: String,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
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
    Storage,
    Ambiguous,
    Missing,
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
    parse_manifest(&google_bytes(&client()?, token, file_id, MAX_MANIFEST).await?, snapshot_id)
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


fn drive_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 256
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

async fn google_bytes(http: &Client, token: &str, id: &str, max: usize) -> Result<Vec<u8>, ReadError> {
    if !drive_id(id) { return Err(ReadError::InvalidId); }
    let mut url = Url::parse("https://www.googleapis.com/drive/v3/files/").map_err(|_| ReadError::InvalidEndpoint)?;
    url.path_segments_mut().map_err(|_| ReadError::InvalidEndpoint)?.pop_if_empty().push(id);
    url.query_pairs_mut().append_pair("alt", "media");
    let response = http.get(url).bearer_auth(token).send().await.map_err(|_| ReadError::Transport)?;
    bounded(response, max).await
}

#[derive(Deserialize)]
struct DriveItem { id: String, name: String }
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DrivePage { files: Vec<DriveItem>, next_page_token: Option<String> }

async fn drive_list(http: &Client, token: &str, query: &str) -> Result<Vec<DriveItem>, ReadError> {
    let mut items = Vec::new();
    let mut page = String::new();
    let mut seen = HashSet::new();
    for _ in 0..100 {
        let mut url = Url::parse("https://www.googleapis.com/drive/v3/files").map_err(|_| ReadError::InvalidEndpoint)?;
        url.query_pairs_mut().append_pair("q", query)
            .append_pair("fields", "nextPageToken,files(id,name)").append_pair("pageSize", "100");
        if !page.is_empty() { url.query_pairs_mut().append_pair("pageToken", &page); }
        let response = http.get(url).bearer_auth(token).send().await.map_err(|_| ReadError::Transport)?;
        let result: DrivePage = serde_json::from_slice(&bounded(response, 2 * 1024 * 1024).await?)
            .map_err(|_| ReadError::InvalidManifest)?;
        for item in result.files {
            if !drive_id(&item.id) { return Err(ReadError::InvalidId); }
            items.push(item);
        }
        if items.len() > 10000 { return Err(ReadError::TooLarge); }
        page = result.next_page_token.unwrap_or_default();
        if page.is_empty() { return Ok(items); }
        if !seen.insert(page.clone()) { return Err(ReadError::InvalidManifest); }
    }
    Err(ReadError::TooLarge)
}

fn unique(items: Vec<DriveItem>) -> Result<Option<DriveItem>, ReadError> {
    if items.len() > 1 { return Err(ReadError::Ambiguous); }
    Ok(items.into_iter().next())
}

const FOLDER: &str = "trashed = false and mimeType = 'application/vnd.google-apps.folder'";

async fn google_snapshot_folder(http: &Client, token: &str, key: &str, id: &str) -> Result<DriveItem, ReadError> {
    if key.len() != 64 || !hex(key) || !uuid(id) { return Err(ReadError::InvalidId); }
    let name = format!("{key}-{id}");
    let mut found = Vec::new();
    if let Some(root) = unique(drive_list(http, token, &format!("{FOLDER} and name = 'Krysta Cloud'")).await?)? {
        found.extend(drive_list(http, token, &format!("{FOLDER} and '{}' in parents and name = '{name}'", root.id)).await?);
    }
    if let Some(root) = unique(drive_list(http, token, &format!("{FOLDER} and 'root' in parents and name = 'Zapisy Krysta'")).await?)? {
        if let Some(game) = unique(drive_list(http, token, &format!("{FOLDER} and '{}' in parents and appProperties has {{ key='krystaGameKey' and value='{key}' }}", root.id)).await?)? {
            if let Some(saves) = unique(drive_list(http, token, &format!("{FOLDER} and '{}' in parents and name = 'Zapisy gry'", game.id)).await?)? {
                found.extend(drive_list(http, token, &format!("{FOLDER} and '{}' in parents and name = '{name}'", saves.id)).await?);
            }
        }
    }
    let folder = unique(found)?.ok_or(ReadError::Missing)?;
    if folder.name != name { return Err(ReadError::InvalidManifest); }
    Ok(folder)
}

async fn google_children(http: &Client, token: &str, folder: &str) -> Result<std::collections::HashMap<String,String>, ReadError> {
    if !drive_id(folder) { return Err(ReadError::InvalidId); }
    let mut out = std::collections::HashMap::new();
    for item in drive_list(http, token, &format!("trashed = false and '{folder}' in parents")).await? {
        if out.insert(item.name, item.id).is_some() { return Err(ReadError::Ambiguous); }
    }
    Ok(out)
}

fn encoded_len(entry: &Entry) -> Result<usize, ReadError> {
    if entry.sha256.is_none() { return Err(ReadError::Unverified); }
    match entry.encoding.as_deref() {
        None => Ok(entry.size as usize),
        Some("gzip") => entry.stored_size.map(|n| n as usize).ok_or(ReadError::InvalidEntry),
        _ => Err(ReadError::Encoded),
    }
}

fn decode_verified(entry: &Entry, stored: Vec<u8>) -> Result<Vec<u8>, ReadError> {
    if stored.len() != encoded_len(entry)? { return Err(ReadError::Integrity); }
    let plain = if entry.encoding.as_deref() == Some("gzip") {
        let mut out = Vec::new();
        flate2::read::MultiGzDecoder::new(stored.as_slice())
            .take(entry.size + 1).read_to_end(&mut out).map_err(|_| ReadError::Integrity)?;
        out
    } else { stored };
    verify_decoded(entry, &plain)?;
    Ok(plain)
}

/// All files must verify before a recovery manifest is published. Only a
/// newly created private directory is used; original paths are metadata.
struct Recovery { dir: PathBuf, committed: bool }
impl Recovery {
    fn new(root: &Path) -> Result<Self, ReadError> {
        let root = root.join("krysta-recovery");
        std::fs::create_dir_all(&root).map_err(|_| ReadError::Storage)?;
        if !std::fs::symlink_metadata(&root).map_err(|_| ReadError::Storage)?.file_type().is_dir() {
            return Err(ReadError::Storage);
        }
        let dir = root.join(uuid::Uuid::new_v4().to_string());
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        { use std::os::unix::fs::DirBuilderExt; builder.mode(0o700); }
        builder.create(&dir).map_err(|_| ReadError::Storage)?;
        Ok(Self { dir, committed: false })
    }
    fn put(&self, name: &str, bytes: &[u8]) -> Result<(), ReadError> {
        if name != "manifest.json" && (name.is_empty() || !name.bytes().all(|b| b.is_ascii_digit())) {
            return Err(ReadError::InvalidEntry);
        }
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
        let mut file = options.open(self.dir.join(name)).map_err(|_| ReadError::Storage)?;
        file.write_all(bytes).and_then(|_| file.sync_all()).map_err(|_| ReadError::Storage)
    }
    fn finish(mut self, manifest: &Manifest) -> Result<PathBuf, ReadError> {
        let mut v = serde_json::to_value(manifest).map_err(|_| ReadError::InvalidManifest)?;
        for file in v["files"].as_array_mut().ok_or(ReadError::InvalidManifest)? {
            let item = file.as_object_mut().ok_or(ReadError::InvalidManifest)?;
            item.remove("encoding"); item.remove("storedSize");
        }
        self.put("manifest.json", &serde_json::to_vec(&v).map_err(|_| ReadError::InvalidManifest)?)?;
        self.committed = true;
        Ok(self.dir.clone())
    }
}
impl Drop for Recovery {
    fn drop(&mut self) {
        if !self.committed { let _ = std::fs::remove_dir_all(&self.dir); }
    }
}

/// Download one explicitly selected snapshot into a new recovery directory.
/// Both legacy Google Drive folder layouts are supported. No remote writes.
pub async fn recover_google(token: &str, key: &str, id: &str, user_data: &Path) -> Result<PathBuf, ReadError> {
    let http = client()?;
    let folder = google_snapshot_folder(&http, token, key, id).await?;
    let children = google_children(&http, token, &folder.id).await?;
    let mid = children.get("manifest.json").ok_or(ReadError::Missing)?;
    let manifest = parse_manifest(&google_bytes(&http, token, mid, MAX_MANIFEST).await?, id)?;
    for entry in &manifest.files { encoded_len(entry)?; }
    let recovery = Recovery::new(user_data)?;
    for entry in &manifest.files {
        let fid = children.get(&entry.name).ok_or(ReadError::Missing)?;
        let stored = google_bytes(&http, token, fid, encoded_len(entry)?).await?;
        recovery.put(&entry.name, &decode_verified(entry, stored)?)?;
    }
    recovery.finish(&manifest)
}

pub async fn recover_synology(root: &str, username: &str, password: &str, key: &str, id: &str, user_data: &Path) -> Result<PathBuf, ReadError> {
    let http = client()?;
    let manifest_url = synology_manifest_url(root, key, id)?;
    let response = http.get(manifest_url.clone()).basic_auth(username, Some(password))
        .send().await.map_err(|_| ReadError::Transport)?;
    let manifest = parse_manifest(&bounded(response, MAX_MANIFEST).await?, id)?;
    for entry in &manifest.files { encoded_len(entry)?; }
    let recovery = Recovery::new(user_data)?;
    for entry in &manifest.files {
        let mut url = manifest_url.clone();
        url.path_segments_mut().map_err(|_| ReadError::InvalidEndpoint)?.pop().push(&entry.name);
        let response = http.get(url).basic_auth(username, Some(password)).send().await.map_err(|_| ReadError::Transport)?;
        let stored = bounded(response, encoded_len(entry)?).await?;
        recovery.put(&entry.name, &decode_verified(entry, stored)?)?;
    }
    recovery.finish(&manifest)
}


pub struct LocalSnapshot {
    manifest: Manifest,
    recovery: Recovery,
    pub fingerprint: String,
}
fn read_source(path: &Path) -> Result<Vec<u8>, ReadError> {
    let before = std::fs::symlink_metadata(path).map_err(|_| ReadError::Storage)?;
    if !before.file_type().is_file() || before.len() > MAX_FILE { return Err(ReadError::InvalidEntry); }
    let mut bytes = Vec::new();
    std::fs::File::open(path).map_err(|_| ReadError::Storage)?.take(MAX_FILE + 1)
        .read_to_end(&mut bytes).map_err(|_| ReadError::Storage)?;
    let after = std::fs::symlink_metadata(path).map_err(|_| ReadError::Storage)?;
    if !after.file_type().is_file() || before.len() != bytes.len() as u64
        || after.len() != before.len() || before.modified().ok() != after.modified().ok() {
        return Err(ReadError::Integrity);
    }
    Ok(bytes)
}

/// Collect only files discovered by the game save scanner. No recursive
/// profile scan; no deletion. Snapshot staging disappears on drop.
pub fn local_snapshot(paths: &[PathBuf], user_data: &Path, stopped: impl Fn() -> bool) -> Result<LocalSnapshot, ReadError> {
    let mut paths = paths.to_vec();
    paths.sort(); paths.dedup();
    if paths.is_empty() || paths.len() > 5000 { return Err(ReadError::InvalidManifest); }
    let recovery = Recovery::new(user_data)?;
    let mut manifest = Manifest { id: uuid::Uuid::new_v4().to_string(), created_at: chrono::Utc::now().to_rfc3339(), files: Vec::new(), native: None };
    let mut total = 0u64;
    let mut fingerprint = Sha256::new();
    for (i, path) in paths.iter().enumerate() {
        if !stopped() || !path.is_absolute() { return Err(ReadError::InvalidEntry); }
        let bytes = read_source(path)?;
        total = total.checked_add(bytes.len() as u64).ok_or(ReadError::TooLarge)?;
        if total > MAX_TOTAL { return Err(ReadError::TooLarge); }
        let hash = format!("{:x}", Sha256::digest(&bytes));
        let original = path.to_str().ok_or(ReadError::InvalidEntry)?.to_string();
        let name = i.to_string();
        recovery.put(&name, &bytes)?;
        fingerprint.update(serde_json::to_vec(&(&original, &hash)).map_err(|_| ReadError::InvalidEntry)?);
        manifest.files.push(Entry { name, original, size: bytes.len() as u64, sha256: Some(hash), encoding: None, stored_size: None });
    }
    // A second pass catches files that changed during the multi-file scan.
    for (path, entry) in paths.iter().zip(&manifest.files) {
        if !stopped() { return Err(ReadError::Integrity); }
        verify_decoded(entry, &read_source(path)?)?;
    }
    let raw = serde_json::to_vec(&manifest).map_err(|_| ReadError::InvalidManifest)?;
    parse_manifest(&raw, &manifest.id)?;
    Ok(LocalSnapshot { manifest, recovery, fingerprint: format!("{:x}", fingerprint.finalize()) })
}

/// Private media archive: bounded chunks, a deterministic content digest,
/// and an explicit file map. Never restore its paths directly into a game.
pub fn media_snapshot(paths:&[PathBuf],metadata:&serde_json::Value,user_data:&Path,stopped:impl Fn()->bool)->Result<LocalSnapshot,ReadError>{
    let recovery=Recovery::new(user_data)?;
    let mut manifest=Manifest{id:uuid::Uuid::new_v4().to_string(),created_at:chrono::Utc::now().to_rfc3339(),files:Vec::new(),native:None};
    let mut digest=Sha256::new();
    let mut total=0u64;
    let mut map=Vec::new();
    let mut paths=paths.to_vec();paths.sort();paths.dedup();
    for path in paths{
        if !stopped()||!path.is_absolute(){return Err(ReadError::Integrity);}
        let before=std::fs::symlink_metadata(&path).map_err(|_|ReadError::Storage)?;
        if !before.file_type().is_file(){return Err(ReadError::InvalidEntry);}
        total=total.checked_add(before.len()).ok_or(ReadError::TooLarge)?;
        if total>MAX_TOTAL{return Err(ReadError::TooLarge);}
        let mut file=std::fs::File::open(&path).map_err(|_|ReadError::Storage)?;
        let mut remaining=before.len();
        let mut names=Vec::new();
        let mut full=Sha256::new();
        loop{
            if !stopped(){return Err(ReadError::Integrity);}
            let size=remaining.min(16*1024*1024) as usize;
            let mut bytes=vec![0u8;size];
            file.read_exact(&mut bytes).map_err(|_|ReadError::Integrity)?;
            full.update(&bytes);
            let name=manifest.files.len().to_string();
            if manifest.files.len()>=5000{return Err(ReadError::TooLarge);}
            let hash=format!("{:x}",Sha256::digest(&bytes));
            recovery.put(&name,&bytes)?;
            manifest.files.push(Entry{name:name.clone(),original:format!("krysta-media/{}/{}",map.len(),names.len()),size:size as u64,sha256:Some(hash),encoding:None,stored_size:None});
            names.push(name);
            remaining-=size as u64;
            if remaining==0{break;}
        }
        let mut extra=[0u8;1];
        if file.read(&mut extra).map_err(|_|ReadError::Storage)?!=0{return Err(ReadError::Integrity);}
        let after=std::fs::symlink_metadata(&path).map_err(|_|ReadError::Storage)?;
        if !after.file_type().is_file()||before.len()!=after.len()||before.modified().ok()!=after.modified().ok(){return Err(ReadError::Integrity);}
        let filename=path.file_name().and_then(|n|n.to_str()).ok_or(ReadError::InvalidEntry)?;
        map.push(serde_json::json!({"filename":filename,"size":before.len(),"sha256":format!("{:x}",full.finalize()),"parts":names}));
    }
    let metadata_bytes=serde_json::to_vec(metadata).map_err(|_|ReadError::InvalidManifest)?;
    if metadata_bytes.len()>MAX_MANIFEST/2{return Err(ReadError::TooLarge);}
    // Metadata-only snapshots (achievements / artwork choices) still have
    // one verified blob; no authentication or entire DB is included.
    total=total.checked_add(metadata_bytes.len() as u64).ok_or(ReadError::TooLarge)?;
    if total>MAX_TOTAL||manifest.files.len()>=5000{return Err(ReadError::TooLarge);}
    let name=manifest.files.len().to_string();
    recovery.put(&name,&metadata_bytes)?;
    manifest.files.push(Entry{name:name.clone(),original:"krysta-media/metadata.json".into(),size:metadata_bytes.len() as u64,sha256:Some(format!("{:x}",Sha256::digest(&metadata_bytes))),encoding:None,stored_size:None});
    let native=serde_json::json!({"kind":"krysta-media-v1","files":map,"metadataBlob":name});
    digest.update(serde_json::to_vec(&native).map_err(|_|ReadError::InvalidManifest)?);
    digest.update(&metadata_bytes);
    manifest.native=Some(native);
    parse_manifest(&serde_json::to_vec(&manifest).map_err(|_|ReadError::InvalidManifest)?,&manifest.id)?;
    Ok(LocalSnapshot{manifest,recovery,fingerprint:format!("{:x}",digest.finalize())})
}

/// Reassemble only verified numeric blobs into a new export directory.
pub fn export_media(recovered:&Path)->Result<PathBuf,ReadError>{
    let manifest=local_manifest(recovered)?;
    let native=manifest.native.as_ref().filter(|v|v.get("kind").and_then(serde_json::Value::as_str)==Some("krysta-media-v1")).ok_or(ReadError::InvalidManifest)?;
    let map=native.get("files").and_then(serde_json::Value::as_array).ok_or(ReadError::InvalidManifest)?;
    let export=recovered.join("export");
    std::fs::create_dir(&export).map_err(|_|ReadError::Storage)?;
    let result=(||{
        let mut used=HashSet::new();
        for (i,item) in map.iter().enumerate(){
            let name=item.get("filename").and_then(serde_json::Value::as_str).ok_or(ReadError::InvalidEntry)?;
            if name.is_empty()||name.len()>240||name=="."||name==".."||name.chars().any(|c|c.is_control()||"<>:\\/\"|?*".contains(c))||name.ends_with(['.',' ']){return Err(ReadError::InvalidEntry);}
            let parts=item.get("parts").and_then(serde_json::Value::as_array).ok_or(ReadError::InvalidEntry)?;
            if parts.is_empty(){return Err(ReadError::InvalidEntry);}
            let mut output=std::fs::OpenOptions::new().create_new(true).write(true).open(export.join(format!("{i:04}-{name}"))).map_err(|_|ReadError::Storage)?;
            let mut hash=Sha256::new();let mut size=0u64;
            for part in parts{
                let id=part.as_str().ok_or(ReadError::InvalidEntry)?;
                if !used.insert(id){return Err(ReadError::InvalidEntry);}
                let entry=manifest.files.iter().find(|e|e.name==id).ok_or(ReadError::InvalidEntry)?;
                let bytes=read_source(&recovered.join(id))?;
                verify_decoded(entry,&bytes)?;
                output.write_all(&bytes).map_err(|_|ReadError::Storage)?;
                hash.update(&bytes);size=size.checked_add(bytes.len() as u64).ok_or(ReadError::TooLarge)?;
            }
            if item.get("size").and_then(serde_json::Value::as_u64)!=Some(size)||item.get("sha256").and_then(serde_json::Value::as_str)!=Some(format!("{:x}",hash.finalize()).as_str()){return Err(ReadError::Integrity);}
            output.sync_all().map_err(|_|ReadError::Storage)?;
        }
        let id=native.get("metadataBlob").and_then(serde_json::Value::as_str).ok_or(ReadError::InvalidEntry)?;
        if !used.insert(id)||used.len()!=manifest.files.len(){return Err(ReadError::InvalidEntry);}
        let entry=manifest.files.iter().find(|e|e.name==id).ok_or(ReadError::InvalidEntry)?;
        let bytes=read_source(&recovered.join(id))?;verify_decoded(entry,&bytes)?;
        std::fs::OpenOptions::new().create_new(true).write(true).open(export.join("metadata.json")).and_then(|mut f|f.write_all(&bytes).and_then(|_|f.sync_all())).map_err(|_|ReadError::Storage)?;
        Ok(export.clone())
    })();
    if result.is_err(){let _=std::fs::remove_dir_all(&export);}
    result
}

fn manifest_digest(m:&Manifest)->Result<String,ReadError>{
    let bytes=serde_json::to_vec(m).map_err(|_|ReadError::InvalidManifest)?;
    Ok(format!("{:x}",Sha256::digest(bytes)))
}
impl LocalSnapshot {
    pub fn id(&self) -> &str { &self.manifest.id }
    pub fn manifest_digest(&self)->Result<String,ReadError>{manifest_digest(&self.manifest)}
    fn payload(&self, entry: &Entry) -> Result<Vec<u8>, ReadError> {
        let bytes = read_source(&self.recovery.dir.join(&entry.name))?;
        verify_decoded(entry, &bytes)?;
        Ok(bytes)
    }
}

async fn drive_create_folder(http: &Client, token: &str, name: &str, parent: &str) -> Result<String, ReadError> {
    if !drive_id(parent) { return Err(ReadError::InvalidId); }
    let body = serde_json::to_vec(&serde_json::json!({"name":name,"mimeType":"application/vnd.google-apps.folder","parents":[parent]})).map_err(|_| ReadError::InvalidManifest)?;
    let res = http.post("https://www.googleapis.com/drive/v3/files?fields=id")
        .bearer_auth(token).header("Content-Type","application/json").body(body)
        .send().await.map_err(|_| ReadError::Transport)?;
    let value: serde_json::Value = serde_json::from_slice(&bounded(res, 65536).await?).map_err(|_| ReadError::InvalidManifest)?;
    value.get("id").and_then(serde_json::Value::as_str).filter(|s| drive_id(s)).map(str::to_owned).ok_or(ReadError::InvalidId)
}

async fn drive_put(http: &Client, token: &str, parent: &str, name: &str, bytes: Vec<u8>) -> Result<String, ReadError> {
    if !drive_id(parent) || (name != "manifest.json" && (name.is_empty() || !name.bytes().all(|b| b.is_ascii_digit()))) {
        return Err(ReadError::InvalidEntry);
    }
    let boundary = format!("krysta-{}", uuid::Uuid::new_v4());
    let meta = serde_json::to_string(&serde_json::json!({"name":name,"parents":[parent]})).map_err(|_| ReadError::InvalidEntry)?;
    let mut body = format!("--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{meta}\r\n--{boundary}\r\nContent-Type: application/octet-stream\r\n\r\n").into_bytes();
    body.extend_from_slice(&bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    let res = http.post("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,sha256Checksum,size")
        .bearer_auth(token).header("Content-Type", format!("multipart/related; boundary={boundary}")).body(body)
        .send().await.map_err(|_| ReadError::Transport)?;
    let value: serde_json::Value = serde_json::from_slice(&bounded(res, 65536).await?).map_err(|_| ReadError::InvalidManifest)?;
    let hash = format!("{:x}", Sha256::digest(&bytes));
    if value.get("sha256Checksum").and_then(serde_json::Value::as_str) != Some(hash.as_str())
        || value.get("size").and_then(serde_json::Value::as_str).and_then(|s| s.parse::<usize>().ok()) != Some(bytes.len()) {
        return Err(ReadError::Integrity);
    }
    value.get("id").and_then(serde_json::Value::as_str).filter(|s| drive_id(s)).map(str::to_owned).ok_or(ReadError::InvalidId)
}

/// Append-only upload using the compatible legacy layout. Manifest is sent
/// last, after all numbered files are verified. No remote deletion.
pub async fn upload_google(token: &str, key: &str, snapshot: &LocalSnapshot, stopped: impl Fn() -> bool) -> Result<(), ReadError> {
    if key.len() != 64 || !hex(key) || !stopped() { return Err(ReadError::InvalidId); }
    let http = client()?;
    let root = match unique(drive_list(&http, token, &format!("{FOLDER} and name = 'Krysta Cloud'")).await?)? {
        Some(item) => item.id,
        None => drive_create_folder(&http, token, "Krysta Cloud", "root").await?,
    };
    let name = format!("{key}-{}", snapshot.id());
    if !drive_list(&http, token, &format!("{FOLDER} and '{root}' in parents and name = '{name}'")).await?.is_empty() {
        return Err(ReadError::Ambiguous);
    }
    let folder = drive_create_folder(&http, token, &name, &root).await?;
    for entry in &snapshot.manifest.files {
        if !stopped() { return Err(ReadError::Integrity); }
        drive_put(&http, token, &folder, &entry.name, snapshot.payload(entry)?).await?;
    }
    if !stopped() { return Err(ReadError::Integrity); }
    let manifest = serde_json::to_vec(&snapshot.manifest).map_err(|_| ReadError::InvalidManifest)?;
    let id = drive_put(&http, token, &folder, "manifest.json", manifest.clone()).await?;
    if google_bytes(&http, token, &id, MAX_MANIFEST).await? != manifest { return Err(ReadError::Integrity); }
    Ok(())
}

pub async fn upload_synology(root: &str, username: &str, password: &str, key: &str, snapshot: &LocalSnapshot, stopped: impl Fn() -> bool) -> Result<(), ReadError> {
    let http = client()?;
    let manifest_url = synology_manifest_url(root, key, snapshot.id())?;
    let mut folder = manifest_url.clone();
    folder.path_segments_mut().map_err(|_| ReadError::InvalidEndpoint)?.pop().push("");
    let mut cloud = manifest_url.clone();
    cloud.path_segments_mut().map_err(|_| ReadError::InvalidEndpoint)?.pop().pop().push("");
    let mkcol = reqwest::Method::from_bytes(b"MKCOL").map_err(|_| ReadError::InvalidEndpoint)?;
    for (url, existing_ok) in [(cloud, true), (folder, false)] {
        if !stopped() { return Err(ReadError::Integrity); }
        let res = http.request(mkcol.clone(), url).basic_auth(username, Some(password)).send().await.map_err(|_| ReadError::Transport)?;
        let status = res.status().as_u16();
        if status != 201 && !(existing_ok && status == 405) { return Err(ReadError::Http(status)); }
    }
    for entry in &snapshot.manifest.files {
        if !stopped() { return Err(ReadError::Integrity); }
        let mut url = manifest_url.clone();
        url.path_segments_mut().map_err(|_| ReadError::InvalidEndpoint)?.pop().push(&entry.name);
        let bytes = snapshot.payload(entry)?;
        let res = http.put(url.clone()).basic_auth(username, Some(password)).header("If-None-Match","*").body(bytes)
            .send().await.map_err(|_| ReadError::Transport)?;
        if !res.status().is_success() { return Err(ReadError::Http(res.status().as_u16())); }
        let res = http.get(url).basic_auth(username, Some(password)).send().await.map_err(|_| ReadError::Transport)?;
        verify_decoded(entry, &bounded(res, entry.size as usize).await?)?;
    }
    if !stopped() { return Err(ReadError::Integrity); }
    let manifest = serde_json::to_vec(&snapshot.manifest).map_err(|_| ReadError::InvalidManifest)?;
    let res = http.put(manifest_url.clone()).basic_auth(username, Some(password)).header("If-None-Match","*").body(manifest.clone())
        .send().await.map_err(|_| ReadError::Transport)?;
    if !res.status().is_success() { return Err(ReadError::Http(res.status().as_u16())); }
    let res = http.get(manifest_url).basic_auth(username, Some(password)).send().await.map_err(|_| ReadError::Transport)?;
    if bounded(res, MAX_MANIFEST).await? != manifest { return Err(ReadError::Integrity); }
    Ok(())
}

pub async fn google_has_snapshot(token: &str, key: &str, id: &str) -> Result<bool, ReadError> {
    let http = client()?;
    let folder = match google_snapshot_folder(&http, token, key, id).await {
        Ok(f) => f, Err(ReadError::Missing) => return Ok(false), Err(e) => return Err(e),
    };
    let children = google_children(&http, token, &folder.id).await?;
    let mid = children.get("manifest.json").ok_or(ReadError::Missing)?;
    let m = parse_manifest(&google_bytes(&http, token, mid, MAX_MANIFEST).await?, id)?;
    Ok(m.files.iter().all(|e| children.contains_key(&e.name) && e.sha256.is_some()))
}


fn snapshot_id(name: &str, key: &str) -> Option<String> {
    let id = name.strip_prefix(key)?.strip_prefix('-')?;
    uuid(id).then(|| id.to_owned())
}

/// Read histories in both Drive layouts. Never guess a folder when duplicates exist.
async fn google_history(http: &Client, token: &str, key: &str) -> Result<Vec<(String, Manifest)>, ReadError> {
    if key.len() != 64 || !hex(key) { return Err(ReadError::InvalidId); }
    let mut folders = Vec::new();
    if let Some(root) = unique(drive_list(http, token, &format!("{FOLDER} and name = 'Krysta Cloud'")).await?)? {
        folders.extend(drive_list(http, token, &format!("{FOLDER} and '{}' in parents and name contains '{key}-'", root.id)).await?);
    }
    if let Some(root) = unique(drive_list(http, token, &format!("{FOLDER} and 'root' in parents and name = 'Zapisy Krysta'")).await?)? {
        if let Some(game) = unique(drive_list(http, token, &format!("{FOLDER} and '{}' in parents and appProperties has {{ key='krystaGameKey' and value='{key}' }}", root.id)).await?)? {
            if let Some(saves) = unique(drive_list(http, token, &format!("{FOLDER} and '{}' in parents and name = 'Zapisy gry'", game.id)).await?)? {
                folders.extend(drive_list(http, token, &format!("{FOLDER} and '{}' in parents", saves.id)).await?);
            }
        }
    }
    if folders.len() > 200 { return Err(ReadError::TooLarge); }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for folder in folders {
        let Some(id) = snapshot_id(&folder.name, key) else { continue };
        if !seen.insert(id.clone()) { return Err(ReadError::Ambiguous); }
        let children = google_children(http, token, &folder.id).await?;
        // An interrupted upload has no manifest and is not a committed copy.
        let Some(mid) = children.get("manifest.json") else { continue };
        let manifest = parse_manifest(&google_bytes(http, token, mid, MAX_MANIFEST).await?, &id)?;
        out.push((key.to_owned(), manifest));
    }
    Ok(out)
}

fn dav_cloud_url(root: &str, key: &str) -> Result<Url, ReadError> {
    let mut url = synology_manifest_url(root, key, "12345678-1234-1234-1234-123456789abc")?;
    url.path_segments_mut().map_err(|_| ReadError::InvalidEndpoint)?.pop().pop().push("");
    Ok(url)
}

fn dav_history_ids(body: &str, cloud: &Url, key: &str) -> Result<Vec<String>, ReadError> {
    let doc = roxmltree::Document::parse(body).map_err(|_| ReadError::InvalidManifest)?;
    let mut ids = HashSet::new();
    for node in doc.descendants().filter(|n| n.has_tag_name(("DAV:", "href"))) {
        let Some(href) = node.text() else { continue };
        let Ok(url) = cloud.join(href) else { continue };
        if url.origin() != cloud.origin() || url.query().is_some() || url.fragment().is_some() { continue; }
        let Some(suffix) = url.path().strip_prefix(cloud.path()) else { continue };
        let name = suffix.trim_end_matches('/');
        if name.contains('/') { continue; }
        if let Some(id) = snapshot_id(name, key) { ids.insert(id); }
    }
    if ids.len() > 200 { return Err(ReadError::TooLarge); }
    Ok(ids.into_iter().collect())
}

async fn synology_history(root: &str, username: &str, password: &str, key: &str) -> Result<Vec<(String, Manifest)>, ReadError> {
    let cloud = dav_cloud_url(root, key)?;
    let http = client()?;
    let method = reqwest::Method::from_bytes(b"PROPFIND").map_err(|_| ReadError::InvalidEndpoint)?;
    let res = http.request(method, cloud.clone()).basic_auth(username, Some(password)).header("Depth", "1")
        .send().await.map_err(|_| ReadError::Transport)?;
    if res.status().as_u16() == 404 { return Ok(Vec::new()); }
    if res.status().as_u16() != 207 { return Err(ReadError::Http(res.status().as_u16())); }
    let body = bounded(res, MAX_MANIFEST).await?;
    let ids = dav_history_ids(std::str::from_utf8(&body).map_err(|_| ReadError::InvalidManifest)?, &cloud, key)?;
    let mut out = Vec::new();
    for id in ids {
        match read_synology_manifest(root, username, password, key, &id).await {
            Ok(m) => out.push((key.to_owned(), m)),
            Err(ReadError::Http(404)) => {},
            Err(e) => return Err(e),
        }
    }
    Ok(out)
}

/// Compare the complete logical manifest, not its timestamp or snapshot ID.
/// Legacy gzip blobs and native uncompressed blobs may carry identical bytes.
fn equivalent(a:&Manifest,b:&Manifest)->bool{
    if a.native!=b.native||a.files.len()!=b.files.len(){return false;}
    let content=|m:&Manifest|{
        let mut files=m.files.iter().map(|e|(e.original.clone(),e.size,e.sha256.clone())).collect::<Vec<_>>();
        files.sort();
        files
    };
    if a.files.iter().chain(&b.files).any(|e|e.sha256.is_none()){return false;}
    content(a)==content(b)
}
fn latest_matching(history:Vec<(String,Manifest)>,local:&LocalSnapshot)->Result<Option<(String,Manifest)>,ReadError>{
    if history.is_empty(){return Ok(None);}
    let mut history=history;
    history.sort_by(|a,b| {
        let a=DateTime::parse_from_rfc3339(&a.1.created_at).ok();
        let b=DateTime::parse_from_rfc3339(&b.1.created_at).ok();
        b.cmp(&a)
    });
    let (key,manifest)=history.remove(0);
    let date=DateTime::parse_from_rfc3339(&manifest.created_at).map_err(|_|ReadError::InvalidManifest)?;
    if history.iter().any(|(_,m)|DateTime::parse_from_rfc3339(&m.created_at).ok()==Some(date)){
        return Err(ReadError::Ambiguous);
    }
    Ok(equivalent(&manifest,&local.manifest).then_some((key,manifest)))
}
/// Reuse the newest copy only after checking every remote blob. A missing
/// or damaged blob must never become the new shared baseline.
pub async fn reuse_google(token:&str,key:&str,local:&LocalSnapshot,stopped:impl Fn()->bool)->Result<Option<String>,ReadError>{
    let http=client()?;
    let Some((key,m))=latest_matching(google_history(&http,token,key).await?,local)? else{return Ok(None);};
    let folder=google_snapshot_folder(&http,token,&key,&m.id).await?;
    let children=google_children(&http,token,&folder.id).await?;
    for entry in &m.files{
        if !stopped(){return Err(ReadError::Integrity);}
        let Some(id)=children.get(&entry.name)else{return Ok(None);};
        let stored=google_bytes(&http,token,id,encoded_len(entry)?).await?;
        decode_verified(entry,stored)?;
    }
    let id=children.get("manifest.json").ok_or(ReadError::Missing)?;
    let checked=parse_manifest(&google_bytes(&http,token,id,MAX_MANIFEST).await?,&m.id)?;
    if !equivalent(&m,&checked){return Err(ReadError::Integrity);}
    Ok(Some(m.id))
}
pub async fn reuse_synology(root:&str,user:&str,password:&str,key:&str,local:&LocalSnapshot,stopped:impl Fn()->bool)->Result<Option<String>,ReadError>{
    let Some((key,m))=latest_matching(synology_history(root,user,password,key).await?,local)? else{return Ok(None);};
    let http=client()?;
    let manifest_url=synology_manifest_url(root,&key,&m.id)?;
    for entry in &m.files{
        if !stopped(){return Err(ReadError::Integrity);}
        let mut url=manifest_url.clone();
        url.path_segments_mut().map_err(|_|ReadError::InvalidEndpoint)?.pop().push(&entry.name);
        let response=http.get(url).basic_auth(user,Some(password)).send().await.map_err(|_|ReadError::Transport)?;
        if response.status().as_u16()==404{return Ok(None);}
        decode_verified(entry,bounded(response,encoded_len(entry)?).await?)?;
    }
    let checked=read_synology_manifest(root,user,password,&key,&m.id).await?;
    if !equivalent(&m,&checked){return Err(ReadError::Integrity);}
    Ok(Some(m.id))
}

/// Retention is only for a prior locally-created, receipt-bound snapshot.
fn retirement_allowed(old:&Manifest,expected_digest:&str,new:&Manifest)->Result<bool,ReadError>{
    if old.id==new.id||expected_digest.len()!=64||!hex(expected_digest){return Ok(false);}
    let old_date=DateTime::parse_from_rfc3339(&old.created_at).map_err(|_|ReadError::InvalidManifest)?;
    let new_date=DateTime::parse_from_rfc3339(&new.created_at).map_err(|_|ReadError::InvalidManifest)?;
    Ok(old_date<new_date&&manifest_digest(old)?==expected_digest)
}
/// Trash only an exact prior folder in our legacy root, never the root,
/// unrelated folders or old copies without an upload receipt.
pub async fn retire_google(token:&str,key:&str,old_id:&str,old_digest:&str,new:&LocalSnapshot,allowed:impl Fn()->bool)->Result<bool,ReadError>{
    if !allowed()||!uuid(old_id)||old_id==new.id(){return Ok(false);}
    let http=client()?;
    if latest_google(token,&[key.to_owned()]).await?.1!=new.id(){return Ok(false);}
    if reuse_google(token,key,new,&allowed).await?.as_deref()!=Some(new.id()){return Ok(false);}
    let Some(root)=unique(drive_list(&http,token,&format!("{FOLDER} and name = 'Krysta Cloud'")).await?)? else{return Ok(false);};
    let name=format!("{key}-{old_id}");
    let Some(folder)=unique(drive_list(&http,token,&format!("{FOLDER} and '{}' in parents and name = '{name}'",root.id)).await?)? else{return Ok(false);};
    if folder.name!=name{return Ok(false);}
    let children=google_children(&http,token,&folder.id).await?;
    let Some(mid)=children.get("manifest.json")else{return Ok(false);};
    let old=parse_manifest(&google_bytes(&http,token,mid,MAX_MANIFEST).await?,old_id)?;
    if !retirement_allowed(&old,old_digest,&new.manifest)?||children.len()!=old.files.len()+1||old.files.iter().any(|e|!children.contains_key(&e.name)){return Ok(false);}
    if !allowed(){return Ok(false);}
    // Use Drive's recoverable trash, not permanent deletion.
    let mut url=Url::parse("https://www.googleapis.com/drive/v3/files/").map_err(|_|ReadError::InvalidEndpoint)?;
    url.path_segments_mut().map_err(|_|ReadError::InvalidEndpoint)?.pop_if_empty().push(&folder.id);
    url.query_pairs_mut().append_pair("fields","id,trashed");
    let response=http.patch(url).bearer_auth(token).json(&serde_json::json!({"trashed":true})).send().await.map_err(|_|ReadError::Transport)?;
    let result:serde_json::Value=serde_json::from_slice(&bounded(response,65536).await?).map_err(|_|ReadError::InvalidManifest)?;
    Ok(result.get("id").and_then(serde_json::Value::as_str)==Some(folder.id.as_str())&&result.get("trashed").and_then(serde_json::Value::as_bool)==Some(true))
}
/// Require exact known children and a strong collection ETag; servers without
/// those guards retain the previous snapshot. No recursive unguarded DELETE.
pub async fn retire_synology(root:&str,user:&str,password:&str,key:&str,old_id:&str,old_digest:&str,new:&LocalSnapshot,allowed:impl Fn()->bool)->Result<bool,ReadError>{
    if !allowed()||!uuid(old_id)||old_id==new.id(){return Ok(false);}
    if latest_synology(root,user,password,&[key.to_owned()]).await?.1!=new.id(){return Ok(false);}
    if reuse_synology(root,user,password,key,new,&allowed).await?.as_deref()!=Some(new.id()){return Ok(false);}
    let http=client()?;
    let manifest_url=synology_manifest_url(root,key,old_id)?;
    let mut folder=manifest_url.clone();
    folder.path_segments_mut().map_err(|_|ReadError::InvalidEndpoint)?.pop().push("");
    let old=match read_synology_manifest(root,user,password,key,old_id).await{
        Ok(m)=>m,Err(ReadError::Http(404))=>return Ok(false),Err(e)=>return Err(e),
    };
    if !retirement_allowed(&old,old_digest,&new.manifest)?{return Ok(false);}
    let head=http.head(folder.clone()).basic_auth(user,Some(password)).send().await.map_err(|_|ReadError::Transport)?;
    if !head.status().is_success(){return Ok(false);}
    let Some(etag)=head.headers().get(reqwest::header::ETAG).and_then(|v|v.to_str().ok()).filter(|s|s.starts_with('"')&&s.ends_with('"')&&s.len()>2).map(str::to_owned)else{return Ok(false);};
    let method=reqwest::Method::from_bytes(b"PROPFIND").map_err(|_|ReadError::InvalidEndpoint)?;
    let response=http.request(method,folder.clone()).basic_auth(user,Some(password)).header("Depth","1").send().await.map_err(|_|ReadError::Transport)?;
    if response.status().as_u16()!=207{return Ok(false);}
    let bytes=bounded(response,MAX_MANIFEST).await?;
    let doc=roxmltree::Document::parse(std::str::from_utf8(&bytes).map_err(|_|ReadError::InvalidManifest)?).map_err(|_|ReadError::InvalidManifest)?;
    let expected:HashSet<_>=old.files.iter().map(|e|e.name.as_str()).chain(std::iter::once("manifest.json")).collect();
    let mut seen=HashSet::new();
    for node in doc.descendants().filter(|n|n.has_tag_name(("DAV:","href"))){
        let Some(href)=node.text()else{return Ok(false);};
        let Ok(url)=folder.join(href)else{return Ok(false);};
        if url.origin()!=folder.origin()||url.query().is_some()||url.fragment().is_some(){return Ok(false);}
        if url.path().trim_end_matches('/')==folder.path().trim_end_matches('/'){continue;}
        let Some(name)=url.path().strip_prefix(folder.path())else{return Ok(false);};
        if !expected.contains(name)||!seen.insert(name.to_owned()){return Ok(false);}
    }
    if seen.len()!=expected.len(){return Ok(false);}
    // Drop the borrowed XML before awaiting another request.
    drop(doc);
    if !allowed(){return Ok(false);}
    let checked=read_synology_manifest(root,user,password,key,old_id).await?;
    if !retirement_allowed(&checked,old_digest,&new.manifest)?{return Ok(false);}
    if !allowed(){return Ok(false);}
    let response=http.delete(folder).basic_auth(user,Some(password)).header(reqwest::header::IF_MATCH,etag).send().await.map_err(|_|ReadError::Transport)?;
    Ok(matches!(response.status().as_u16(),200|204))
}

fn newest(mut candidates: Vec<(String, Manifest)>) -> Result<(String, String), ReadError> {
    let mut dated = Vec::new();
    for (key, m) in candidates.drain(..) {
        let date = DateTime::parse_from_rfc3339(&m.created_at).map_err(|_| ReadError::InvalidManifest)?;
        dated.push((date, key, m.id));
    }
    dated.sort_by(|a,b| b.0.cmp(&a.0));
    let first = dated.first().ok_or(ReadError::Missing)?;
    if dated.iter().skip(1).any(|x| x.0 == first.0 && (x.1 != first.1 || x.2 != first.2)) {
        return Err(ReadError::Ambiguous);
    }
    Ok((first.1.clone(), first.2.clone()))
}

pub async fn latest_google(token: &str, keys: &[String]) -> Result<(String,String), ReadError> {
    let http = client()?;
    let mut all = Vec::new();
    for key in keys { all.extend(google_history(&http, token, key).await?); }
    newest(all)
}
pub async fn latest_synology(root: &str, username: &str, password: &str, keys: &[String]) -> Result<(String,String), ReadError> {
    let mut all = Vec::new();
    for key in keys { all.extend(synology_history(root, username, password, key).await?); }
    newest(all)
}


/// Compare the exact paths and verified content of a snapshot, using the
/// same ordering and digest as local_snapshot. Never use timestamps alone
/// to decide whether local data may be overwritten.
pub fn manifest_fingerprint(manifest:&Manifest)->Result<String,ReadError>{
    let mut files=manifest.files.iter().collect::<Vec<_>>();
    files.sort_by_key(|e|PathBuf::from(&e.original));
    let mut seen=HashSet::new();
    let mut digest=Sha256::new();
    for entry in files {
        let path=PathBuf::from(&entry.original);
        if !path.is_absolute()||!seen.insert(path){return Err(ReadError::InvalidEntry);}
        let hash=entry.sha256.as_ref().ok_or(ReadError::Unverified)?;
        digest.update(serde_json::to_vec(&(&entry.original,hash)).map_err(|_|ReadError::InvalidEntry)?);
    }
    Ok(format!("{:x}",digest.finalize()))
}

#[derive(Debug,PartialEq,Eq)]
pub enum PrelaunchChoice { Unchanged, KeepLocal, Restore(String,String,String) }
/// Only restore when the last shared copy is still present, local files
/// match it exactly, and a strictly newer remote manifest is unambiguous.
pub fn choose_prelaunch(history:Vec<(String,Manifest)>,baseline_id:&str,baseline_hash:&str,local_hash:&str)->Result<PrelaunchChoice,ReadError>{
    if local_hash!=baseline_hash{return Ok(PrelaunchChoice::KeepLocal);}
    let mut baseline=history.iter().filter(|(_,m)|m.id==baseline_id);
    let Some((_,old))=baseline.next() else{return Ok(PrelaunchChoice::KeepLocal);};
    if baseline.next().is_some()||manifest_fingerprint(old)?!=baseline_hash{return Err(ReadError::Integrity);}
    let old_date=DateTime::parse_from_rfc3339(&old.created_at).map_err(|_|ReadError::InvalidManifest)?;
    let mut dates=history.iter().map(|(key,m)|Ok((DateTime::parse_from_rfc3339(&m.created_at).map_err(|_|ReadError::InvalidManifest)?,key,m))).collect::<Result<Vec<_>,ReadError>>()?;
    dates.sort_by(|a,b|b.0.cmp(&a.0));
    let Some((date,key,latest))=dates.first() else{return Ok(PrelaunchChoice::KeepLocal);};
    if dates.iter().skip(1).any(|x|x.0==*date){return Err(ReadError::Ambiguous);}
    let remote_hash=manifest_fingerprint(latest)?;
    if latest.id==baseline_id||remote_hash==local_hash{return Ok(PrelaunchChoice::Unchanged);}
    if *date<=old_date{return Ok(PrelaunchChoice::KeepLocal);}
    let old_paths:HashSet<_>=old.files.iter().map(|e|&e.original).collect();
    let new_paths:HashSet<_>=latest.files.iter().map(|e|&e.original).collect();
    if old_paths!=new_paths{return Ok(PrelaunchChoice::KeepLocal);}
    Ok(PrelaunchChoice::Restore((*key).clone(),latest.id.clone(),remote_hash))
}
pub async fn prelaunch_google(token:&str,key:&str,baseline_id:&str,baseline_hash:&str,local_hash:&str)->Result<PrelaunchChoice,ReadError>{
    choose_prelaunch(google_history(&client()?,token,key).await?,baseline_id,baseline_hash,local_hash)
}
pub async fn prelaunch_synology(root:&str,user:&str,password:&str,key:&str,baseline_id:&str,baseline_hash:&str,local_hash:&str)->Result<PrelaunchChoice,ReadError>{
    choose_prelaunch(synology_history(root,user,password,key).await?,baseline_id,baseline_hash,local_hash)
}
pub fn recovered_fingerprint(dir:&Path)->Result<String,ReadError>{manifest_fingerprint(&local_manifest(dir)?)}

struct ReplaceFile { target: PathBuf, temp: PathBuf, old_hash: String, new_hash: String, backup_name: String }
impl Drop for ReplaceFile {
    fn drop(&mut self) { let _ = std::fs::remove_file(&self.temp); }
}
fn file_hash(bytes: &[u8]) -> String { format!("{:x}", Sha256::digest(bytes)) }
fn stage_file(target: &Path, bytes: &[u8]) -> Result<PathBuf, ReadError> {
    let parent = target.parent().ok_or(ReadError::InvalidEntry)?;
    let temp = parent.join(format!(".krysta-restore-{}.tmp", uuid::Uuid::new_v4()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
    let mut file = options.open(&temp).map_err(|_| ReadError::Storage)?;
    if file.write_all(bytes).and_then(|_| file.sync_all()).is_err() {
        drop(file); let _ = std::fs::remove_file(&temp); return Err(ReadError::Storage);
    }
    Ok(temp)
}
fn local_manifest(dir: &Path) -> Result<Manifest, ReadError> {
    let path = dir.join("manifest.json");
    let metadata = std::fs::symlink_metadata(&path).map_err(|_| ReadError::Storage)?;
    if !metadata.file_type().is_file() || metadata.len() > MAX_MANIFEST as u64 { return Err(ReadError::InvalidManifest); }
    let mut bytes = Vec::new();
    std::fs::File::open(path).map_err(|_| ReadError::Storage)?.take(MAX_MANIFEST as u64 + 1)
        .read_to_end(&mut bytes).map_err(|_| ReadError::Storage)?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| ReadError::InvalidManifest)?;
    parse_manifest(&bytes, value.get("id").and_then(serde_json::Value::as_str).ok_or(ReadError::InvalidManifest)?)
}

/// Explicit same-machine restore only. A remote original path is never used
/// unless it exactly matches a currently discovered local save. No creation
/// of missing game files, deletion, or cross-device remapping in this path.
pub fn restore_existing(recovered: &Path, allowed: &[PathBuf], user_data: &Path, stopped: impl Fn() -> bool) -> Result<PathBuf, ReadError> {
    restore_checked(recovered,allowed,user_data,None,&stopped)
}
pub fn restore_checked(recovered:&Path,allowed:&[PathBuf],user_data:&Path,expected:Option<&str>,stopped:impl Fn()->bool)->Result<PathBuf,ReadError>{
    if !stopped() { return Err(ReadError::Integrity); }
    let manifest = local_manifest(recovered)?;
    let mut allowed = allowed.to_vec(); allowed.sort(); allowed.dedup();
    if manifest.files.len() != allowed.len() { return Err(ReadError::InvalidEntry); }
    let mut destinations = HashSet::new();
    for entry in &manifest.files {
        let target = PathBuf::from(&entry.original);
        if !allowed.contains(&target) || !destinations.insert(target) { return Err(ReadError::InvalidEntry); }
    }
    // Preserve all originals before touching any game file.
    let LocalSnapshot { manifest: old, recovery, fingerprint } = local_snapshot(&allowed, user_data, &stopped)?;
    if expected.is_some_and(|hash|hash!=fingerprint){return Err(ReadError::Integrity);}
    let backup = recovery.finish(&old)?;
    let mut staged = Vec::new();
    for entry in &manifest.files {
        if !stopped() { return Err(ReadError::Integrity); }
        let target = PathBuf::from(&entry.original);
        let before = old.files.iter().find(|f| f.original == entry.original).ok_or(ReadError::InvalidEntry)?;
        let bytes = read_source(&recovered.join(&entry.name))?;
        verify_decoded(entry, &bytes)?;
        let old_hash = before.sha256.clone().ok_or(ReadError::Unverified)?;
        let new_hash = file_hash(&bytes);
        let temp = stage_file(&target, &bytes)?;
        staged.push(ReplaceFile { target, temp, old_hash, new_hash, backup_name: before.name.clone() });
    }
    // Check all files before replacing and again immediately before each write.
    for entry in &staged {
        if !stopped() || file_hash(&read_source(&entry.target)?) != entry.old_hash { return Err(ReadError::Integrity); }
    }
    let mut applied = 0;
    for entry in &staged {
        let unchanged = stopped() && read_source(&entry.target).map(|b| file_hash(&b) == entry.old_hash).unwrap_or(false);
        if !unchanged || std::fs::rename(&entry.temp, &entry.target).is_err() {
            // Best-effort rollback only if the destination still contains
            // our replacement. Never overwrite another writer's changes.
            for done in staged[..applied].iter().rev() {
                if read_source(&done.target).map(|b| file_hash(&b) == done.new_hash).unwrap_or(false) {
                    if let Ok(bytes) = read_source(&backup.join(&done.backup_name)) {
                        if file_hash(&bytes) == done.old_hash {
                            if let Ok(tmp) = stage_file(&done.target, &bytes) {
                                if std::fs::rename(&tmp, &done.target).is_err() { let _ = std::fs::remove_file(tmp); }
                            }
                        }
                    }
                }
            }
            return Err(ReadError::Integrity);
        }
        applied += 1;
    }
    Ok(backup)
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
    fn retention_requires_receipt_and_newer_copy(){
        let a=parse(fixture()).unwrap();
        let mut b=parse(fixture()).unwrap();
        b.id="22345678-1234-1234-1234-123456789abc".into();
        b.created_at="2099-12-07T12:00:00Z".into();
        let digest=manifest_digest(&a).unwrap();
        assert!(retirement_allowed(&a,&digest,&b).unwrap());
        assert!(!retirement_allowed(&a,&digest,&a).unwrap());
        assert!(!retirement_allowed(&a,&"0".repeat(64),&b).unwrap());
        assert!(!retirement_allowed(&b,&manifest_digest(&b).unwrap(),&a).unwrap());
    }
    #[test]
    fn same_content_not_same_timestamp(){
        let a=parse(fixture()).unwrap();
        let mut b=parse(fixture()).unwrap();
        b.id="22345678-1234-1234-1234-123456789abc".into();
        b.created_at="2026-12-07T12:00:00Z".into();
        assert!(equivalent(&a,&b));
        b.files[0].sha256=Some(file_hash(b"different"));
        assert!(!equivalent(&a,&b));
        b.files[0].sha256=None;
        assert!(!equivalent(&a,&b));
    }
    #[test]
    fn media_archive_round_trip_and_stable_fingerprint(){
        let root=std::env::temp_dir().join(format!("krysta-media-test-{}",uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let file=root.join("clip.mp4");
        let bytes=vec![42u8;16*1024*1024+17];
        std::fs::write(&file,&bytes).unwrap();
        let meta=json!({"category":"recordings","version":1});
        let first=media_snapshot(&[file.clone()],&meta,&root,||true).unwrap();
        let second=media_snapshot(&[file],&meta,&root,||true).unwrap();
        assert_eq!(first.fingerprint,second.fingerprint);
        let LocalSnapshot{manifest,recovery,..}=first;
        assert_eq!(manifest.files.len(),3);
        let recovered=recovery.finish(&manifest).unwrap();
        let export=export_media(&recovered).unwrap();
        assert_eq!(std::fs::read(export.join("0000-clip.mp4")).unwrap(),bytes);
        assert_eq!(serde_json::from_slice::<serde_json::Value>(&std::fs::read(export.join("metadata.json")).unwrap()).unwrap(),meta);
        drop(second);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn prelaunch_preserves_changed_local_and_rejects_missing_baseline(){
        let old=parse(fixture()).unwrap();
        // Fixture uses a Windows path; use a native absolute path on Unix.
        let mut old=old;
        old.files[0].original=std::env::temp_dir().join("save.dat").to_string_lossy().into_owned();
        let hash=manifest_fingerprint(&old).unwrap();
        assert_eq!(choose_prelaunch(vec![],"old",&hash,&hash),Ok(PrelaunchChoice::KeepLocal));
        assert_eq!(choose_prelaunch(vec![],ID,&hash,"changed"),Ok(PrelaunchChoice::KeepLocal));
        assert_eq!(choose_prelaunch(vec![("key".into(),old)],ID,&hash,&hash),Ok(PrelaunchChoice::Unchanged));
        // A newer cloud version may only be selected against the unchanged baseline.
        let mut old=parse(fixture()).unwrap();
        old.files[0].original=std::env::temp_dir().join("save.dat").to_string_lossy().into_owned();
        let mut next=parse(fixture()).unwrap();
        next.id="22345678-1234-1234-1234-123456789abc".into();
        next.created_at="2026-12-07T12:00:00Z".into();
        next.files[0].original=old.files[0].original.clone();
        next.files[0].sha256=Some(file_hash(b"new"));
        let next_hash=manifest_fingerprint(&next).unwrap();
        let next_id=next.id.clone();
        assert_eq!(choose_prelaunch(vec![("key".into(),old),("key".into(),next)],ID,&hash,&hash),Ok(PrelaunchChoice::Restore("key".into(),next_id,next_hash)));
    }
    #[test]
    fn restore_replaces_only_discovered_files_and_keeps_originals() {
        let root = std::env::temp_dir().join(format!("krysta-restore-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let target = root.join("save.dat");
        std::fs::write(&target, b"remote").unwrap();
        let LocalSnapshot { manifest, recovery, .. } = local_snapshot(&[target.clone()], &root, || true).unwrap();
        let downloaded = recovery.finish(&manifest).unwrap();
        std::fs::write(&target, b"local").unwrap();
        assert_eq!(restore_existing(&downloaded, &[root.join("other.dat")], &root, || true), Err(ReadError::InvalidEntry));
        assert_eq!(std::fs::read(&target).unwrap(), b"local");
        let backup = restore_existing(&downloaded, &[target.clone()], &root, || true).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"remote");
        assert_eq!(std::fs::read(backup.join("0")).unwrap(), b"local");
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn dav_history_ignores_nested_and_foreign_paths() {
        let key = "a".repeat(64);
        let cloud = dav_cloud_url("https://nas.example/dav/", &key).unwrap();
        let name = format!("{key}-{ID}");
        let xml = format!(r#"<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/Krysta%20Cloud/{name}/</d:href></d:response><d:response><d:href>https://evil.example/dav/Krysta%20Cloud/{name}/</d:href></d:response><d:response><d:href>/dav/Krysta%20Cloud/sub/{name}/</d:href></d:response></d:multistatus>"#);
        assert_eq!(dav_history_ids(&xml, &cloud, &key).unwrap(), vec![ID.to_string()]);
    }
    #[test]
    fn manifest_omits_absent_legacy_fields() {
        let m = parse(fixture()).unwrap();
        let v = serde_json::to_value(m).unwrap();
        assert!(v.get("native").is_none());
        assert!(v["files"][0].get("encoding").is_none());
        assert!(v["files"][0].get("storedSize").is_none());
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
    fn gzip_decodes_and_verifies() {
        let plain = vec![b'a'; 1024];
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(&plain).unwrap();
        let compressed = encoder.finish().unwrap();
        let mut v = fixture();
        v["files"][0]["size"] = json!(plain.len());
        v["files"][0]["sha256"] = json!(format!("{:x}", Sha256::digest(&plain)));
        v["files"][0]["encoding"] = json!("gzip");
        v["files"][0]["storedSize"] = json!(compressed.len());
        let m = parse(v).unwrap();
        assert_eq!(decode_verified(&m.files[0], compressed).unwrap(), plain);
        assert_eq!(decode_verified(&m.files[0], vec![]), Err(ReadError::Integrity));
    }

    #[test]
    fn recovery_never_overwrites_or_uses_original_paths() {
        let root = std::env::temp_dir().join(format!("krysta-test-{}", uuid::Uuid::new_v4()));
        let r = Recovery::new(&root).unwrap();
        let dir = r.dir.clone();
        assert_eq!(r.put("../outside", b"x"), Err(ReadError::InvalidEntry));
        r.put("0", b"abc").unwrap();
        assert_eq!(r.put("0", b"new"), Err(ReadError::Storage));
        drop(r);
        assert!(!dir.exists());
        std::fs::remove_dir_all(root).unwrap();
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
