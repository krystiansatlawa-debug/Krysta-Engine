//! Manual Google Drive appDataFolder backups using desktop OAuth with PKCE.
//! Tokens and desktop client credentials are kept in memory only.
use super::{Manifest, backup_dir, read_manifest, webdav};
use crate::{ctx::Ctx, model::GameId};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{
    Url,
    blocking::{Body, Client},
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    time::{Duration, Instant},
};

const AUTH: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN: &str = "https://oauth2.googleapis.com/token";
const FILES: &str = "https://www.googleapis.com/drive/v3/files";
const UPLOAD: &str = "https://www.googleapis.com/upload/drive/v3/files";
const SCOPE: &str = "https://www.googleapis.com/auth/drive.appdata";
const MAX_MANIFEST: u64 = 16 * 1024 * 1024;

#[derive(Deserialize)]
struct Desktop {
    client_id: String,
    client_secret: String,
}
#[derive(Deserialize)]
struct Config {
    installed: Desktop,
}
pub struct Attempt {
    listener: TcpListener,
    client: Desktop,
    verifier: String,
    state: String,
    redirect: String,
    pub url: String,
}
fn http() -> Result<Client, String> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(1800))
        .build()
        .map_err(|_| "Nie można utworzyć połączenia Google".into())
}
fn encoded(pairs: &[(&str, &str)]) -> String {
    let mut url = Url::parse("https://localhost/").unwrap();
    url.query_pairs_mut().extend_pairs(pairs.iter().copied());
    url.query().unwrap_or_default().into()
}
fn random() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}
pub fn start(path: &str) -> Result<Attempt, String> {
    let file = fs::File::open(path).map_err(|_| "Nie można otworzyć pliku OAuth")?;
    let mut bytes = Vec::new();
    file.take(65537)
        .read_to_end(&mut bytes)
        .map_err(|_| "Nie można odczytać pliku OAuth")?;
    if bytes.len() > 65536 {
        return Err("Plik OAuth jest zbyt duży".into());
    }
    let config: Config =
        serde_json::from_slice(&bytes).map_err(|_| "Wymagany plik JSON klienta Desktop app")?;
    if config.installed.client_id.is_empty() || config.installed.client_secret.is_empty() {
        return Err("Niepełna konfiguracja klienta Desktop".into());
    }
    let listener =
        TcpListener::bind("127.0.0.1:0").map_err(|_| "Nie można otworzyć lokalnego portu")?;
    listener
        .set_nonblocking(true)
        .map_err(|_| "Nie można ustawić lokalnego portu")?;
    let redirect = format!(
        "http://{}/oauth/callback",
        listener.local_addr().map_err(|_| "Brak lokalnego portu")?
    );
    let verifier = random();
    let state = random();
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let mut url = Url::parse(AUTH).unwrap();
    url.query_pairs_mut().extend_pairs([
        ("client_id", config.installed.client_id.as_str()),
        ("redirect_uri", redirect.as_str()),
        ("response_type", "code"),
        ("scope", SCOPE),
        ("state", state.as_str()),
        ("code_challenge", challenge.as_str()),
        ("code_challenge_method", "S256"),
        ("access_type", "offline"),
        ("prompt", "consent"),
    ]);
    Ok(Attempt {
        listener,
        client: config.installed,
        verifier,
        state,
        redirect,
        url: url.into(),
    })
}
fn callback_code(request: &str, state: &str) -> Result<String, String> {
    let target = request
        .lines()
        .next()
        .and_then(|line| line.strip_prefix("GET "))
        .and_then(|line| line.split_once(' ').map(|x| x.0))
        .ok_or("Nieprawidłowa odpowiedź OAuth")?;
    let url = Url::parse(&format!("http://127.0.0.1{target}"))
        .map_err(|_| "Nieprawidłowa odpowiedź OAuth")?;
    if url.path() != "/oauth/callback" {
        return Err("Nieprawidłowa ścieżka OAuth".into());
    }
    let pairs: Vec<_> = url.query_pairs().collect();
    let one = |key: &str| -> Option<String> {
        let values: Vec<_> = pairs
            .iter()
            .filter(|(k, _)| k == key)
            .map(|(_, v)| v.to_string())
            .collect();
        if values.len() == 1 {
            values.into_iter().next()
        } else {
            None
        }
    };
    if one("state").as_deref() != Some(state) {
        return Err("Niezgodny stan OAuth".into());
    }
    if one("error").is_some() {
        return Err("Autoryzacja Google została odrzucona".into());
    }
    one("code")
        .filter(|c| !c.is_empty())
        .ok_or_else(|| "Brak kodu OAuth".into())
}
/// Session credentials never leave memory. Refresh tokens are optional on
/// Google's response, so a session can still be used until its access token expires.
pub struct Session {
    client: Desktop,
    access: String,
    refresh: Option<String>,
    expires: Instant,
}

fn token_expiry(data: &Value) -> Instant {
    let seconds = data.get("expires_in").and_then(Value::as_u64).unwrap_or(3600).min(86400);
    Instant::now() + Duration::from_secs(seconds.saturating_sub(60))
}

impl Session {
    pub fn access_token(&mut self) -> Result<String, String> {
        if Instant::now() < self.expires { return Ok(self.access.clone()); }
        let refresh = self.refresh.as_deref().ok_or("Zaloguj się ponownie do Google")?;
        let body = encoded(&[
            ("client_id", &self.client.client_id),
            ("client_secret", &self.client.client_secret),
            ("refresh_token", refresh),
            ("grant_type", "refresh_token"),
        ]);
        let response = http()?.post(TOKEN)
            .header("Content-Type", "application/x-www-form-urlencoded").body(body)
            .send().map_err(|_| "Błąd połączenia OAuth")?;
        if !response.status().is_success() {
            return Err("Sesja Google wygasła. Zaloguj się ponownie.".into());
        }
        let data: Value = response.json().map_err(|_| "Nieprawidłowa odpowiedź OAuth")?;
        let access = data["access_token"].as_str().filter(|s| !s.is_empty())
            .ok_or("Brak tokenu Google")?.to_owned();
        if let Some(token) = data["refresh_token"].as_str().filter(|s| !s.is_empty()) {
            self.refresh = Some(token.to_owned());
        }
        self.expires = token_expiry(&data);
        self.access = access.clone();
        Ok(access)
    }
}

pub fn finish(attempt: Attempt) -> Result<Session, String> {
    let deadline = Instant::now() + Duration::from_secs(180);
    let code = loop {
        if Instant::now() > deadline {
            return Err("Upłynął czas logowania Google".into());
        }
        match attempt.listener.accept() {
            Ok((mut stream, _)) => {
                stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .map_err(|_| "Błąd połączenia lokalnego")?;
                let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
                let mut buf = Vec::new();
                // Read only the request line, with a strict size bound.
                let _ = BufReader::new((&mut stream).take(8192)).read_until(b'\n', &mut buf);
                let result = callback_code(&String::from_utf8_lossy(&buf), &attempt.state);
                let body = if result.is_ok() {
                    "Wróć do Krysty."
                } else {
                    "Nieprawidłowa odpowiedź. Wróć do Krysty."
                };
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                match result {
                    Ok(code) => break code,
                    Err(error) if error == "Autoryzacja Google została odrzucona" => {
                        return Err(error);
                    }
                    // Ignore unrelated local requests while waiting for the
                    // browser's callback with the matching state.
                    Err(_) => continue,
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(100))
            }
            Err(_) => return Err("Błąd lokalnego portu OAuth".into()),
        }
    };
    let body = encoded(&[
        ("client_id", &attempt.client.client_id),
        ("client_secret", &attempt.client.client_secret),
        ("code", &code),
        ("code_verifier", &attempt.verifier),
        ("redirect_uri", &attempt.redirect),
        ("grant_type", "authorization_code"),
    ]);
    let response = http()?
        .post(TOKEN)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .map_err(|_| "Błąd połączenia OAuth")?;
    if !response.status().is_success() {
        return Err(format!("OAuth HTTP {}", response.status().as_u16()));
    }
    let data: Value = response
        .json()
        .map_err(|_| "Nieprawidłowa odpowiedź OAuth")?;
    let access = data["access_token"].as_str().filter(|s| !s.is_empty())
        .ok_or("Brak tokenu Google")?.to_owned();
    Ok(Session {
        client: attempt.client,
        access,
        refresh: data["refresh_token"].as_str().filter(|s| !s.is_empty()).map(str::to_owned),
        expires: token_expiry(&data),
    })
}

fn checked(
    response: Result<reqwest::blocking::Response, reqwest::Error>,
) -> Result<reqwest::blocking::Response, String> {
    let r = response.map_err(|_| "Błąd połączenia Google Drive")?;
    if !r.status().is_success() {
        return Err(format!("Google Drive HTTP {}", r.status().as_u16()));
    }
    Ok(r)
}
fn name(id: &str, suffix: &str) -> String {
    format!("krysta-{id}-{suffix}")
}
fn find(client: &Client, token: &str, name: &str) -> Result<Option<String>, String> {
    let mut url = Url::parse(FILES).unwrap();
    url.query_pairs_mut().extend_pairs([
        ("spaces", "appDataFolder"),
        ("q", format!("name = '{name}'").as_str()),
        ("fields", "nextPageToken,files(id,name)"),
        ("pageSize", "100"),
    ]);
    let data: Value = checked(client.get(url).bearer_auth(token).send())?
        .json()
        .map_err(|_| "Nieprawidłowa odpowiedź Drive")?;
    let files = data["files"].as_array().ok_or("Brak listy plików Drive")?;
    if data["nextPageToken"].is_string() || files.len() > 1 {
        return Err("Niejednoznaczna kopia Drive".into());
    }
    if let Some(f) = files.first() {
        if f["name"].as_str() != Some(name) {
            return Err("Niezgodna nazwa pliku Drive".into());
        }
        return f["id"]
            .as_str()
            .filter(|s| {
                s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                    && !s.is_empty()
            })
            .map(|s| Some(s.to_string()))
            .ok_or_else(|| "Nieprawidłowe ID Drive".into());
    }
    Ok(None)
}
fn media(client: &Client, token: &str, id: &str) -> Result<reqwest::blocking::Response, String> {
    let mut url = Url::parse(FILES).unwrap();
    url.path_segments_mut()
        .map_err(|_| "Nieprawidłowy adres Drive")?
        .push(id);
    url.query_pairs_mut().append_pair("alt", "media");
    checked(client.get(url).bearer_auth(token).send())
}
fn put(client: &Client, token: &str, file_name: &str, body: Body, size: u64) -> Result<(), String> {
    if find(client, token, file_name)?.is_some() {
        return Err("Plik tej kopii istnieje już na Drive".into());
    }
    let mut url = Url::parse(UPLOAD).unwrap();
    url.query_pairs_mut().append_pair("uploadType", "resumable");
    let response=checked(client.post(url).bearer_auth(token)
        .header("X-Upload-Content-Type","application/octet-stream")
        .header("X-Upload-Content-Length",size)
        .json(&json!({"name":file_name,"parents":["appDataFolder"],"mimeType":"application/octet-stream"})).send())?;
    let location = response
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .ok_or("Brak adresu sesji przesyłania")?;
    let url = Url::parse(location).map_err(|_| "Nieprawidłowy adres sesji Drive")?;
    if url.scheme() != "https"
        || url.host_str() != Some("www.googleapis.com")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return Err("Niezgodny adres sesji Drive".into());
    }
    checked(
        client
            .put(url)
            .bearer_auth(token)
            .header(reqwest::header::CONTENT_LENGTH, size)
            .body(body)
            .send(),
    )?;
    Ok(())
}
pub fn upload(ctx: &Ctx, game: &GameId, id: &str, token: &str) -> Result<(), String> {
    webdav::uuid(id)?;
    let dir = backup_dir(ctx, id)?;
    let manifest = read_manifest(&dir)?;
    webdav::validate(&manifest, game)?;
    let client = http()?;
    if find(&client, token, &name(id, "manifest.json"))?.is_some() {
        return Err("Kopia istnieje już na Drive".into());
    }
    for f in &manifest.files {
        let path = dir.join(&f.stored_file);
        let (hash, size) = webdav::file_hash(&path)?;
        if hash != f.sha256 || size != f.size_bytes {
            return Err("Uszkodzona lokalna kopia".into());
        }
        let file = fs::File::open(path).map_err(|e| e.to_string())?;
        let n = name(id, &f.stored_file);
        put(&client, token, &n, Body::new(file), size)?;
        let drive_id = find(&client, token, &n)?.ok_or("Brak przesłanego pliku")?;
        webdav::stream_verify(
            media(&client, token, &drive_id)?,
            &hash,
            size,
            std::io::sink(),
        )?;
    }
    let bytes = serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?;
    let n = name(id, "manifest.json");
    put(
        &client,
        token,
        &n,
        Body::from(bytes.clone()),
        bytes.len() as u64,
    )?;
    let drive_id = find(&client, token, &n)?.ok_or("Brak manifestu Drive")?;
    webdav::stream_verify(
        media(&client, token, &drive_id)?,
        &format!("{:x}", Sha256::digest(&bytes)),
        bytes.len() as u64,
        std::io::sink(),
    )
}
pub fn download(ctx: &Ctx, game: &GameId, id: &str, token: &str) -> Result<(), String> {
    webdav::uuid(id)?;
    let root = ctx.user_data.join("KrystaBackups");
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let dest = root.join(id);
    if dest.exists() {
        return Err("Kopia istnieje lokalnie. Nie nadpisano jej.".into());
    }
    let client = http()?;
    let manifest_id =
        find(&client, token, &name(id, "manifest.json"))?.ok_or("Brak kopii na Drive")?;
    let mut bytes = Vec::new();
    media(&client, token, &manifest_id)?
        .take(MAX_MANIFEST + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Błąd odczytu manifestu")?;
    if bytes.len() as u64 > MAX_MANIFEST {
        return Err("Manifest zbyt duży".into());
    }
    let manifest: Manifest =
        serde_json::from_slice(&bytes).map_err(|_| "Nieprawidłowy manifest")?;
    webdav::validate(&manifest, game)?;
    let staging = root.join(format!("{}.partial", uuid::Uuid::new_v4()));
    fs::create_dir(&staging).map_err(|e| e.to_string())?;
    let result = (|| {
        for f in &manifest.files {
            let drive_id = find(&client, token, &name(id, &f.stored_file))?
                .ok_or("Brak pliku kopii na Drive")?;
            let file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(staging.join(&f.stored_file))
                .map_err(|e| e.to_string())?;
            webdav::stream_verify(
                media(&client, token, &drive_id)?,
                &f.sha256,
                f.size_bytes,
                &file,
            )?;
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
        if dest.exists() {
            return Err("Kopia już istnieje".into());
        }
        fs::rename(&staging, &dest).map_err(|e| e.to_string())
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
    fn ignores_unrelated_local_requests_until_valid_denial() {
        use std::net::TcpStream;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let addr = listener.local_addr().unwrap();
        let attempt = Attempt {
            listener,
            client: Desktop {
                client_id: "test".into(),
                client_secret: "test".into(),
            },
            verifier: "test".into(),
            state: "expected".into(),
            redirect: format!("http://{addr}/oauth/callback"),
            url: String::new(),
        };
        let sender = std::thread::spawn(move || {
            for target in [
                "/favicon.ico",
                "/oauth/callback?state=wrong&code=x",
                "/oauth/callback?state=expected&error=access_denied",
            ] {
                let mut stream = TcpStream::connect(addr).unwrap();
                write!(stream, "GET {target} HTTP/1.1\r\nHost: {addr}\r\n\r\n").unwrap();
                let mut response = Vec::new();
                stream.read_to_end(&mut response).unwrap();
            }
        });
        assert_eq!(
            finish(attempt).err().unwrap(),
            "Autoryzacja Google została odrzucona"
        );
        sender.join().unwrap();
    }
    #[test]
    fn token_expiry_reserves_refresh_margin() {
        let start = Instant::now();
        let expiry = token_expiry(&json!({"expires_in": 120}));
        assert!(expiry >= start + Duration::from_secs(60));
        assert!(expiry < start + Duration::from_secs(62));
    }
    #[test]
    fn checks_callback_state_and_rejects_duplicates() {
        assert_eq!(
            callback_code("GET /oauth/callback?state=s&code=c HTTP/1.1", "s").unwrap(),
            "c"
        );
        assert!(callback_code("GET /oauth/callback?state=x&code=c HTTP/1.1", "s").is_err());
        assert!(callback_code("GET /oauth/callback?state=s&code=c&code=d HTTP/1.1", "s").is_err());
    }
}
