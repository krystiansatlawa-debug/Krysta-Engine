//! User-initiated Rockstar sign-in and read-only achievement lookup.
use super::webview_host::{self, Host, Spec};
use gpui::App;
use std::cell::RefCell;

thread_local! {
    static HOST: RefCell<Option<Host>> = const { RefCell::new(None) };
}

fn authorized(url: &str) -> bool {
    reqwest::Url::parse(url).is_ok_and(|u| {
        u.scheme() == "https"
            && u.host_str()
                .is_some_and(|h| h == "rockstargames.com" || h.ends_with(".rockstargames.com"))
            && u.username().is_empty()
            && u.password().is_none()
    })
}

pub fn title(shop: &str, id: &str) -> Option<(&'static str, &'static str)> {
    if shop != "steam" {
        return None;
    }
    match id {
        "271590" => Some(("gtav", "pc")),
        "3240220" => Some(("gtav", "pcalt")),
        "1174180" => Some(("rdr2", "pc")),
        "12210" => Some(("gtaiv", "pc")),
        "204100" => Some(("mp3", "pc")),
        "110800" => Some(("lan", "pc")),
        _ => None,
    }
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
    let profile =
        hydra_cloud_save::ctx::try_ctx().map(|c| c.user_data.join("Partitions/krysta-rockstar"));
    if profile.is_none() {
        done(Err("Brak katalogu danych".into()), cx);
        return;
    }
    let spec = Spec {
        title: "Rockstar Games".into(),
        size: (980., 760.),
        hidden: false,
        overlay: false,
        profile,
        screen: None,
        surface: "krysta_rockstar",
        on_closed: Some(Box::new(|_| {
            HOST.with(|h| h.borrow_mut().take());
        })),
    };
    webview_host::create(
        spec,
        Box::new(|b| {
            b.with_url("https://www.rockstargames.com/")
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

/// Read only the Rockstar bearer cookie from the isolated login window.
/// The token stays in memory and is sent only to the Rockstar API.
pub fn token() -> Result<String, String> {
    HOST.with(|h| {
        let host = h.borrow();
        let host = host.as_ref().ok_or("Najpierw otwórz logowanie Rockstar")?;
        let cookies = host
            .webview
            .cookies()
            .map_err(|_| "Nie można odczytać sesji Rockstar")?;
        cookies
            .iter()
            .find(|c| {
                let domain = c.domain().unwrap_or("").trim_start_matches('.');
                c.name() == "BearerToken"
                    && (domain == "rockstargames.com" || domain.ends_with(".rockstargames.com"))
                    && c.value().len() > 20
                    && c.value().len() < 8192
                    && !c.value().contains(['\r', '\n'])
            })
            .map(|c| c.value().to_owned())
            .ok_or_else(|| "Zaloguj się w oknie Rockstar i spróbuj ponownie".into())
    })
}

pub fn close(cx: &mut App) {
    if let Some(host) = HOST.with(|h| h.borrow_mut().take()) {
        host.close(cx);
    }
}

fn json_get(
    client: &reqwest::blocking::Client,
    url: &str,
    token: &str,
) -> Result<serde_json::Value, String> {
    use std::io::Read;
    let response = client
        .get(url)
        .bearer_auth(token)
        .header("Accept", "application/json")
        .send()
        .map_err(|_| "Rockstar jest niedostępny")?;
    if !response.status().is_success() {
        return Err(format!("Rockstar zwrócił HTTP {}", response.status()));
    }
    let mut body = Vec::new();
    response
        .take(1_048_577)
        .read_to_end(&mut body)
        .map_err(|_| "Błąd odczytu Rockstar")?;
    if body.len() > 1_048_576 {
        return Err("Odpowiedź Rockstar jest za duża".into());
    }
    serde_json::from_slice(&body).map_err(|_| "Nieprawidłowa odpowiedź Rockstar".into())
}

pub fn awards(
    token: String,
    title: &'static str,
    platform: &'static str,
) -> Result<Vec<String>, String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "Błąd klienta Rockstar")?;
    let profile = json_get(
        &client,
        "https://scapi.rockstargames.com/profile/getbasicprofile",
        &token,
    )?;
    let id = profile
        .pointer("/accounts/0/rockstarAccount/rockstarId")
        .and_then(|v| {
            v.as_str()
                .map(str::to_owned)
                .or_else(|| v.as_u64().map(|n| n.to_string()))
        })
        .filter(|s| !s.is_empty() && s.len() <= 20 && s.bytes().all(|b| b.is_ascii_digit()))
        .ok_or("Brak identyfikatora Rockstar")?;
    let url = format!(
        "https://scapi.rockstargames.com/achievements/awardedAchievements?title={title}&platform={platform}&rockstarId={id}"
    );
    let data = json_get(&client, &url, &token)?;
    parse_awards(&data)
}

fn valid_award_date(value: &str) -> bool {
    let timestamp = chrono::DateTime::parse_from_rfc3339(value)
        .map(|d| d.timestamp())
        .ok()
        .or_else(|| {
            chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d")
                .ok()
                .map(|d| d.and_hms_opt(0, 0, 0).unwrap().and_utc().timestamp())
        });
    timestamp.is_some_and(|t| t > 0 && t <= chrono::Utc::now().timestamp() + 86400)
}

fn parse_awards(data: &serde_json::Value) -> Result<Vec<String>, String> {
    let entries = data
        .get("awardedAchievements")
        .and_then(|v| v.as_object())
        .ok_or("Brak danych osiągnięć Rockstar")?;
    if entries.len() > 2000 {
        return Err("Za dużo osiągnięć Rockstar".into());
    }
    let mut ids = Vec::new();
    for (id, value) in entries {
        if id.is_empty()
            || id.len() > 128
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
        {
            continue;
        }
        if value.get("achieved").is_some_and(|v| {
            !matches!(v, serde_json::Value::Bool(true))
                && v.as_u64() != Some(1)
                && v.as_str() != Some("true")
                && v.as_str() != Some("1")
        }) {
            continue;
        }
        if value
            .get("dateAchieved")
            .and_then(|v| v.as_str())
            .is_some_and(valid_award_date)
        {
            ids.push(id.clone());
        }
    }
    ids.sort();
    Ok(ids)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restricts_domains_and_titles() {
        assert!(authorized("https://www.rockstargames.com/"));
        assert!(!authorized("https://rockstargames.com.example.org/"));
        assert!(!authorized("http://www.rockstargames.com/"));
        assert_eq!(title("steam", "3240220"), Some(("gtav", "pcalt")));
        assert!(title("custom", "271590").is_none());
    }
    #[test]
    fn ignores_partial_progress() {
        let value = serde_json::json!({"awardedAchievements": {
            "one": {"achieved": true, "dateAchieved": "2025-01-01"},
            "two": {"achieved": false, "dateAchieved": "2025-01-01"},
            "four": {"achieved": true, "dateAchieved": "not-a-date"},
            "three": {"achieved": true}
        }});
        assert_eq!(parse_awards(&value).unwrap(), vec!["one"]);
    }
}
