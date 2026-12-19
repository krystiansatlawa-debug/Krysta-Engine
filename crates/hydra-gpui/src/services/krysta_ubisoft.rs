//! User-initiated Ubisoft login and read-only achievement lookup.
use super::webview_host::{self, Host, Spec};
use gpui::App;
use std::cell::RefCell;

thread_local! {
    static HOST: RefCell<Option<Host>> = const { RefCell::new(None) };
}
const APP_ID: &str = "f68a4bb5-608a-4ff2-8123-be8ef797e0a6";
fn authorized(url: &str) -> bool {
    reqwest::Url::parse(url).is_ok_and(|u| {
        u.scheme() == "https"
            && u.username().is_empty()
            && u.password().is_none()
            && u.host_str()
                .is_some_and(|h| h == "ubisoft.com" || h.ends_with(".ubisoft.com"))
    })
}
pub fn open(cx: &mut App, done: impl FnOnce(Result<(), String>, &mut App) + 'static) {
    if HOST.with(|h| {
        if let Some(host) = h.borrow().as_ref() {
            host.present(cx);
            true
        } else {
            false
        }
    }) {
        done(Ok(()), cx);
        return;
    }
    let spec = Spec {
        title: "Ubisoft Connect".into(),
        size: (460., 690.),
        hidden: false,
        overlay: false,
        profile: None,
        screen: None,
        surface: "krysta_ubisoft",
        on_closed: Some(Box::new(|_| {
            HOST.with(|h| h.borrow_mut().take());
        })),
    };
    let url = format!(
        "https://connect.ubisoft.com/login?appId={APP_ID}&genomeId=954e66a0-be1b-4aa0-9690-fb75201e4e9e&lang=en-US&nextUrl=https%3A%2F%2Fconnect.ubisoft.com%2F"
    );
    webview_host::create(
        spec,
        Box::new(move |b| {
            b.with_url(&url)
                .with_navigation_handler(|url| authorized(&url))
                .with_new_window_req_handler(|_, _| wry::NewWindowResponse::Deny)
        }),
        cx,
        move |result, cx| match result {
            Ok(host) => {
                HOST.with(|h| *h.borrow_mut() = Some(host));
                done(Ok(()), cx);
            }
            Err(e) => done(Err(e), cx),
        },
    );
}
pub fn close(cx: &mut App) {
    if let Some(host) = HOST.with(|h| h.borrow_mut().take()) {
        host.close(cx);
    }
}
/// Read the login result only on Ubisoft Connect's own origin.
pub fn read_session(
    done: impl FnOnce(Result<(String, String), String>) + Send + 'static,
) -> Result<(), String> {
    HOST.with(|h| {
        let host = h.borrow();
        let host = host.as_ref().ok_or("Najpierw otwórz logowanie Ubisoft")?;
        let done = std::sync::Mutex::new(Some(done));
        host.webview.evaluate_script_with_callback(
            "location.origin === 'https://connect.ubisoft.com' ? localStorage.getItem('PRODloginData') : null",
            move |raw| {
                let result = (|| {
                    let encoded: String = serde_json::from_str(&raw).map_err(|_| "Zaloguj się w Ubisoft Connect")?;
                    let value: serde_json::Value = serde_json::from_str(&encoded).map_err(|_| "Nieprawidłowa sesja Ubisoft")?;
                    let field = |key| value.get(key).and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty() && s.len() < 8192 && !s.contains(['\r','\n']))
                        .map(str::to_owned).ok_or("Zaloguj się w Ubisoft Connect");
                    Ok((field("ticket")?, field("sessionId")?))
                })();
                if let Ok(mut callback) = done.lock() {
                    if let Some(callback) = callback.take() { callback(result); }
                }
            }
        ).map_err(|_| "Nie można odczytać sesji Ubisoft".to_owned())
    })
}

pub fn awards(ticket: String, session: String, title: String) -> Result<Vec<String>, String> {
    use std::io::Read;
    let client = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "Błąd klienta Ubisoft")?;
    let request = |operation: &str, query: String| -> Result<serde_json::Value, String> {
        let response = client
            .post("https://public-ubiservices.ubi.com/v1/profiles/me/uplay/graphql")
            .header("Ubi-AppId", APP_ID)
            .header("Ubi-SessionId", &session)
            .header("Ubi-LocaleCode", "pl-PL")
            .header("Authorization", format!("Ubi_v1 t={ticket}"))
            .json(&serde_json::json!({"operationName":operation,"variables":{},"query":query}))
            .send()
            .map_err(|_| "Ubisoft jest niedostępny")?;
        if !response.status().is_success() {
            return Err(format!("Ubisoft zwrócił HTTP {}", response.status()));
        }
        let mut bytes = Vec::new();
        response
            .take(4_194_305)
            .read_to_end(&mut bytes)
            .map_err(|_| "Błąd odczytu Ubisoft")?;
        if bytes.len() > 4_194_304 {
            return Err("Odpowiedź Ubisoft jest za duża".into());
        }
        let data: serde_json::Value =
            serde_json::from_slice(&bytes).map_err(|_| "Nieprawidłowa odpowiedź Ubisoft")?;
        if data
            .get("errors")
            .and_then(|e| e.as_array())
            .is_some_and(|a| !a.is_empty())
        {
            return Err("Ubisoft odrzucił zapytanie".into());
        }
        Ok(data)
    };
    let owned = request("AllGames", "query AllGames { viewer { ownedGames: games(filterBy: {isOwned: true}) { nodes { id name spaceId } } } }".into())?;
    let games = owned
        .pointer("/data/viewer/ownedGames/nodes")
        .and_then(|v| v.as_array())
        .ok_or("Brak biblioteki Ubisoft")?;
    let norm = |s: &str| {
        s.split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase()
    };
    let matches: Vec<_> = games
        .iter()
        .filter(|g| {
            g.get("name")
                .and_then(|v| v.as_str())
                .is_some_and(|n| norm(n) == norm(&title))
        })
        .collect();
    if matches.len() != 1 {
        return Err("Brak jednoznacznego dopasowania gry w bibliotece Ubisoft".into());
    }
    let space = matches[0]
        .get("spaceId")
        .and_then(|v| v.as_str())
        .filter(|s| {
            uuid::Uuid::parse_str(s).is_ok_and(|id| id.to_string() == s.to_ascii_lowercase())
        })
        .ok_or("Brak identyfikatora gry Ubisoft")?;
    let result = request(
        "GetAchievements",
        format!(
            "query GetAchievements {{ game(spaceId: \"{space}\") {{ id viewer {{ meta {{ id achievements {{ totalCount completedCount nodes {{ id achievementId title description icon viewer {{ meta {{ id completionDate isCompleted }} }} }} }} }} }} }} }}"
        ),
    )?;
    let set = result
        .pointer("/data/game/viewer/meta/achievements")
        .ok_or("Brak osiągnięć Ubisoft")?;
    let nodes = set
        .get("nodes")
        .and_then(|v| v.as_array())
        .ok_or("Niepełne osiągnięcia Ubisoft")?;
    if nodes.len() > 2000
        || set.get("totalCount").and_then(|v| v.as_u64()) != Some(nodes.len() as u64)
    {
        return Err("Niepełne osiągnięcia Ubisoft".into());
    }
    let mut items = Vec::new();
    let mut ids = std::collections::HashSet::new();
    for node in nodes {
        let id = node
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or("Brak identyfikatora osiągnięcia Ubisoft")?;
        if !ids.insert(id) {
            return Err("Powtórzone osiągnięcie Ubisoft".into());
        }
        if node
            .pointer("/viewer/meta/isCompleted")
            .is_some_and(|v| !v.is_null() && !v.is_boolean())
        {
            return Err("Nieprawidłowy stan osiągnięcia Ubisoft".into());
        }
        let name = node
            .get("title")
            .and_then(|v| v.as_str())
            .ok_or("Brak nazwy osiągnięcia")?;
        if node
            .pointer("/viewer/meta/isCompleted")
            .and_then(|v| v.as_bool())
            == Some(true)
        {
            items.push(name.chars().take(500).collect());
        }
    }
    if set.get("completedCount").and_then(|v| v.as_u64()) != Some(items.len() as u64) {
        return Err("Niezgodna liczba osiągnięć Ubisoft".into());
    }
    Ok(items)
}
