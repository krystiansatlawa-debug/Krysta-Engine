//! Explicit, user-initiated transfer of a local backup to a WebDAV folder.
//! Credentials are used for the request only and are never persisted.
use super::{Manifest, backup_dir, read_manifest};
use crate::{ctx::Ctx, model::GameId};
use reqwest::{
    Method, Url,
    blocking::{Body, Client, Response},
};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::path::Path;

const MAX_MANIFEST: u64 = 16 * 1024 * 1024;
const MAX_FILE: u64 = 8 * 1024 * 1024 * 1024;

pub fn validate_endpoint(raw: &str) -> Result<(), String> {
    base_url(raw).map(|_| ())
}

fn base_url(raw: &str) -> Result<Url, String> {
    let mut url = Url::parse(raw.trim()).map_err(|_| "Nieprawidłowy adres WebDAV")?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("WebDAV wymaga adresu HTTPS bez danych logowania w URL".into());
    }
    if !url.path().ends_with('/') {
        url.set_path(&format!("{}/", url.path()));
    }
    Ok(url)
}
pub(super) fn uuid(id: &str) -> Result<String, String> {
    let parsed = uuid::Uuid::parse_str(id).map_err(|_| "Nieprawidłowy identyfikator kopii")?;
    if parsed.to_string() != id {
        return Err("Nieprawidłowy identyfikator kopii".into());
    }
    Ok(id.into())
}
fn url_at(base: &Url, id: &str, file: Option<&str>) -> Result<Url, String> {
    let mut url = base.clone();
    {
        let mut segments = url.path_segments_mut().map_err(|_| "Nieprawidłowy adres")?;
        segments.pop_if_empty().push(&uuid(id)?);
        if let Some(file) = file {
            segments.push(file);
        } else {
            segments.push("");
        }
    }
    Ok(url)
}
fn client() -> Result<Client, String> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(20))
        .timeout(std::time::Duration::from_secs(1800))
        .build()
        .map_err(|_| "Nie można utworzyć połączenia WebDAV".into())
}
fn checked(response: Result<Response, reqwest::Error>) -> Result<Response, String> {
    let response = response.map_err(|_| "Błąd połączenia WebDAV")?;
    if !response.status().is_success() {
        return Err(format!("WebDAV HTTP {}", response.status().as_u16()));
    }
    Ok(response)
}
pub(super) fn validate(manifest: &Manifest, game: &GameId) -> Result<(), String> {
    if &manifest.game != game || manifest.files.is_empty() || manifest.files.len() > 10000 {
        return Err("Nieprawidłowa kopia gry".into());
    }
    for (i, f) in manifest.files.iter().enumerate() {
        if f.stored_file != format!("{i:08}.save")
            || f.size_bytes > MAX_FILE
            || f.sha256.len() != 64
            || !f.sha256.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err("Nieprawidłowy manifest kopii".into());
        }
    }
    Ok(())
}
pub(super) fn stream_verify(
    mut response: Response,
    expected: &str,
    size: u64,
    mut output: impl Write,
) -> Result<(), String> {
    let mut hash = Sha256::new();
    let mut count = 0u64;
    let mut buf = [0u8; 65536];
    loop {
        let n = response.read(&mut buf).map_err(|_| "Błąd odczytu WebDAV")?;
        if n == 0 {
            break;
        }
        count += n as u64;
        if count > size {
            return Err("Niezgodny rozmiar kopii".into());
        }
        hash.update(&buf[..n]);
        output.write_all(&buf[..n]).map_err(|e| e.to_string())?;
    }
    if count != size || format!("{:x}", hash.finalize()) != expected {
        return Err("Niezgodna suma kopii WebDAV".into());
    }
    Ok(())
}
pub(super) fn file_hash(path: &Path) -> Result<(String, u64), String> {
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !meta.file_type().is_file() || meta.len() > MAX_FILE {
        return Err("Nieprawidłowy plik kopii".into());
    }
    let mut f = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut h = Sha256::new();
    let mut b = [0u8; 65536];
    let mut size = 0u64;
    loop {
        let n = f.read(&mut b).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        size += n as u64;
        if size > MAX_FILE {
            return Err("Plik zbyt duży".into());
        }
        h.update(&b[..n]);
    }
    Ok((format!("{:x}", h.finalize()), size))
}

pub fn upload(
    ctx: &Ctx,
    game: &GameId,
    id: &str,
    endpoint: &str,
    user: &str,
    password: &str,
) -> Result<(), String> {
    let base = base_url(endpoint)?;
    let dir = backup_dir(ctx, id)?;
    let manifest = read_manifest(&dir)?;
    validate(&manifest, game)?;
    let client = client()?;
    // MKCOL must create a new collection. Never overwrite an existing backup.
    let created = checked(
        client
            .request(
                Method::from_bytes(b"MKCOL").unwrap(),
                url_at(&base, id, None)?,
            )
            .basic_auth(user, Some(password))
            .send(),
    )?;
    if created.status() != reqwest::StatusCode::CREATED {
        return Err("WebDAV nie potwierdził utworzenia nowego folderu".into());
    }
    for f in &manifest.files {
        let path = dir.join(&f.stored_file);
        let (hash, size) = file_hash(&path)?;
        if hash != f.sha256 || size != f.size_bytes {
            return Err("Uszkodzona lokalna kopia".into());
        }
        let url = url_at(&base, id, Some(&f.stored_file))?;
        let file = fs::File::open(path).map_err(|e| e.to_string())?;
        checked(
            client
                .put(url.clone())
                .basic_auth(user, Some(password))
                .header("If-None-Match", "*")
                .header(reqwest::header::CONTENT_LENGTH, size)
                .body(Body::new(file))
                .send(),
        )?;
        let response = checked(client.get(url).basic_auth(user, Some(password)).send())?;
        stream_verify(response, &hash, size, std::io::sink())?;
    }
    let bytes = serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?;
    let url = url_at(&base, id, Some("manifest.json"))?;
    checked(
        client
            .put(url.clone())
            .basic_auth(user, Some(password))
            .header("If-None-Match", "*")
            .body(bytes.clone())
            .send(),
    )?;
    let response = checked(client.get(url).basic_auth(user, Some(password)).send())?;
    stream_verify(
        response,
        &format!("{:x}", Sha256::digest(&bytes)),
        bytes.len() as u64,
        std::io::sink(),
    )
}

pub fn download(
    ctx: &Ctx,
    game: &GameId,
    id: &str,
    endpoint: &str,
    user: &str,
    password: &str,
) -> Result<(), String> {
    let base = base_url(endpoint)?;
    let id = uuid(id)?;
    let root = ctx.user_data.join("KrystaBackups");
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let final_dir = root.join(&id);
    if final_dir.exists() {
        return Err("Taka kopia istnieje lokalnie. Nie nadpisano jej.".into());
    }
    let client = client()?;
    let response = checked(
        client
            .get(url_at(&base, &id, Some("manifest.json"))?)
            .basic_auth(user, Some(password))
            .send(),
    )?;
    let mut bytes = Vec::new();
    response
        .take(MAX_MANIFEST + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Błąd odczytu manifestu")?;
    if bytes.len() as u64 > MAX_MANIFEST {
        return Err("Manifest zbyt duży".into());
    }
    let manifest: Manifest =
        serde_json::from_slice(&bytes).map_err(|_| "Nieprawidłowy manifest")?;
    validate(&manifest, game)?;
    let staging = root.join(format!("{}.partial", uuid::Uuid::new_v4()));
    fs::create_dir(&staging).map_err(|e| e.to_string())?;
    let result = (|| {
        for f in &manifest.files {
            let response = checked(
                client
                    .get(url_at(&base, &id, Some(&f.stored_file))?)
                    .basic_auth(user, Some(password))
                    .send(),
            )?;
            let file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(staging.join(&f.stored_file))
                .map_err(|e| e.to_string())?;
            stream_verify(response, &f.sha256, f.size_bytes, &file)?;
            file.sync_all().map_err(|e| e.to_string())?;
        }
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(staging.join("manifest.json"))
            .map_err(|e| e.to_string())?;
        file.write_all(&bytes)
            .and_then(|_| file.sync_all())
            .map_err(|e| e.to_string())?;
        if final_dir.exists() {
            return Err("Kopia już istnieje".into());
        }
        fs::rename(&staging, &final_dir).map_err(|e| e.to_string())
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(staging);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_unsafe_endpoints_and_ids() {
        assert!(base_url("http://nas/dav").is_err());
        assert!(base_url("https://user:pass@nas/dav").is_err());
        assert!(base_url("https://nas/dav?x=1").is_err());
        assert!(uuid("../other").is_err());
        let id = "00000000-0000-0000-0000-000000000001";
        assert_eq!(
            url_at(
                &base_url("https://nas/dav").unwrap(),
                id,
                Some("manifest.json")
            )
            .unwrap()
            .path(),
            format!("/dav/{id}/manifest.json")
        );
    }
}
