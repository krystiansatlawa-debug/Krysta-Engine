//! Steam patch announcements shown by Krysta. Announcements do not prove that
//! a local installation needs an update.
use std::io::Read;

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Patch {
    pub id: String,
    pub title: String,
    pub published: i64,
}

fn is_patch(title: &str, tags: &[Value]) -> bool {
    let title = title.to_lowercase();
    let excluded = [
        "sale",
        "free weekend",
        "giveaway",
        "roadmap",
        "upcoming",
        "preview",
        "playtest",
        "livestream",
        "tournament",
        "wyprzedaż",
    ];
    if excluded.iter().any(|term| title.contains(term)) {
        return false;
    }
    if tags.iter().filter_map(Value::as_str).any(|tag| {
        matches!(
            tag.to_ascii_lowercase().as_str(),
            "patchnotes" | "patch_notes" | "patch-notes" | "hotfix"
        )
    }) {
        return true;
    }
    [
        "patch notes",
        "release notes",
        "changelog",
        "hotfix",
        "bug fixes",
        "lista zmian",
        "poprawki błędów",
    ]
    .iter()
    .any(|term| title.contains(term))
        || (["update ", "patch ", "version ", "aktualizacja "]
            .iter()
            .any(|term| {
                title.split_once(term).is_some_and(|(_, rest)| {
                    rest.trim_start_matches('v')
                        .chars()
                        .next()
                        .is_some_and(|c| c.is_ascii_digit())
                })
            }))
}

/// Merge bounded, validated announcements, keeping older entries when the
/// latest response does not contain them.
pub fn merge(previous: Vec<Patch>, feed: &[Value], now: i64) -> Vec<Patch> {
    let mut by_id = std::collections::BTreeMap::new();
    let valid = |p: &Patch| {
        !p.id.is_empty()
            && p.id.len() <= 20
            && p.id.bytes().all(|c| c.is_ascii_digit())
            && !p.title.trim().is_empty()
            && p.title.chars().count() <= 500
            && p.published >= 946684800
            && p.published <= now.saturating_add(86400)
    };
    for p in previous {
        if valid(&p) {
            by_id.insert(p.id.clone(), p);
        }
    }
    for item in feed {
        let tags = item
            .get("tags")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let Some(title) = item.get("title").and_then(Value::as_str) else {
            continue;
        };
        if !is_patch(title, tags) {
            continue;
        }
        let p = Patch {
            id: item
                .get("gid")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .into(),
            title: title.trim().chars().take(500).collect(),
            published: item.get("date").and_then(Value::as_i64).unwrap_or_default(),
        };
        if valid(&p) {
            by_id.insert(p.id.clone(), p);
        }
    }
    let mut patches: Vec<_> = by_id.into_values().collect();
    patches.sort_by(|a, b| b.published.cmp(&a.published).then_with(|| a.id.cmp(&b.id)));
    patches.truncate(80);
    patches
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct News {
    pub id: String,
    pub title: String,
    pub published: i64,
    pub image: Option<String>,
}

fn news_image(contents: &str) -> Option<String> {
    let (_, after) = contents.split_once("[img]")?;
    let (image, _) = after.split_once("[/img]")?;
    let image = image.trim().replace("{STEAM_CLAN_IMAGE}", "https://clan.cloudflare.steamstatic.com/images");
    let url = reqwest::Url::parse(&image).ok()?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() || url.port_or_known_default() != Some(443) { return None; }
    match url.host_str()? {
        "clan.cloudflare.steamstatic.com" | "clan.akamai.steamstatic.com" |
        "shared.akamai.steamstatic.com" | "shared.fastly.steamstatic.com" |
        "cdn.cloudflare.steamstatic.com" | "cdn.akamai.steamstatic.com" => Some(url.to_string()),
        _ => None,
    }
}

/// Actual announcements, including events and general news (not install status).
pub fn fetch_news(client: &reqwest::blocking::Client, app_id: &str) -> Result<Vec<News>, String> {
    let feed = fetch_feed(client, app_id, 20, 2048)?;
    let mut news: Vec<News> = feed.iter().filter_map(|item| {
        let id = item.get("gid")?.as_str()?;
        let title = item.get("title")?.as_str()?.trim();
        let published = item.get("date")?.as_i64()?;
        if id.is_empty() || id.len() > 20 || !id.bytes().all(|c| c.is_ascii_digit()) || title.is_empty() || published <= 0 { return None; }
        Some(News { id: id.into(), title: title.chars().take(500).collect(), published,
            image: item.get("contents").and_then(Value::as_str).and_then(news_image) })
    }).collect();
    news.sort_by_key(|item| std::cmp::Reverse(item.published));
    news.dedup_by(|a, b| a.id == b.id);
    Ok(news)
}

pub fn fetch(client: &reqwest::blocking::Client, app_id: &str) -> Result<Vec<Value>, String> {
    fetch_feed(client, app_id, 100, 1)
}

fn fetch_feed(client: &reqwest::blocking::Client, app_id: &str, count: u32, length: u32) -> Result<Vec<Value>, String> {
    if app_id.is_empty() || app_id.len() > 10 || !app_id.bytes().all(|c| c.is_ascii_digit()) {
        return Err("Invalid Steam app ID".into());
    }
    let url = format!(
        "https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/?appid={app_id}&count={count}&maxlength={length}&feeds=steam_community_announcements"
    );
    let response = client
        .get(url)
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    response
        .take(4 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() > 4 * 1024 * 1024 {
        return Err("Steam response too large".into());
    }
    let body: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    body.get("appnews")
        .and_then(|n| n.get("newsitems"))
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| "Invalid Steam news response".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn news_art_only_accepts_steam_cdn() {
        assert!(news_image("[img]{STEAM_CLAN_IMAGE}/123/example.jpg[/img]").is_some());
        assert!(news_image("[img]file:///C:/Users/test/example.jpg[/img]").is_none());
        assert!(news_image("[img]https://clan.cloudflare.steamstatic.com.example.org/x[/img]").is_none());
        assert!(news_image("[img]https://127.0.0.1/x[/img]").is_none());
    }
    #[test]
    fn keeps_only_valid_patches_and_deduplicates() {
        let feed = vec![
            json!({"gid":"1","title":"Update 1.2","date":1700000000}),
            json!({"gid":"1","title":"Patch notes","date":1700000001}),
            json!({"gid":"2","title":"Free weekend update 3","date":1700000000}),
            json!({"gid":"bad","title":"Hotfix","date":1700000000}),
            json!({"gid":"3","title":"Roadmap update 4","date":1700000000}),
        ];
        let result = merge(vec![], &feed, 1700000100);
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].title, "Patch notes");
    }
    #[test]
    fn preserves_older_history_on_empty_feed() {
        let old = Patch {
            id: "4".into(),
            title: "Hotfix".into(),
            published: 1700000000,
        };
        assert_eq!(merge(vec![old.clone()], &[], 1700000100), vec![old]);
    }
}

/// Steam's local client state. This does not query the latest public depot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SteamState {
    pub build_id: Option<String>,
    pub update_required: bool,
    pub download_percent: Option<u64>,
}

fn numeric_field(content: &str, key: &str) -> Option<u64> {
    let value = crate::steam_apps::manifest_value(content, key)?;
    if value.is_empty() || !value.bytes().all(|c| c.is_ascii_digit()) { return None; }
    value.parse().ok()
}

fn parse_steam_state(content: &str, app_id: &str) -> Option<SteamState> {
    if crate::steam_apps::manifest_value(content, "appid")?.as_str() != app_id {
        return None;
    }
    let flags = numeric_field(content, "StateFlags")?;
    let required = flags & 2 != 0;
    let build_id = crate::steam_apps::manifest_value(content, "buildid")
        .filter(|s| !s.is_empty() && s.len() <= 20 && s.bytes().all(|c| c.is_ascii_digit()));
    let percent = if required {
        numeric_field(content, "BytesToDownload").zip(numeric_field(content, "BytesDownloaded"))
            .and_then(|(total, done)| (total > 0 && done <= total)
                .then(|| ((done as u128 * 100) / total as u128) as u64))
    } else { None };
    Some(SteamState { build_id, update_required: required, download_percent: percent })
}

/// Read only manifests belonging to the requested app, in known Steam libraries.
pub fn steam_state(app_id: &str, libraries: &[std::path::PathBuf]) -> Option<SteamState> {
    use std::io::Read;
    if app_id.is_empty() || app_id.len() > 10 || !app_id.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    for library in libraries {
        let path = library.join("steamapps").join(format!("appmanifest_{app_id}.acf"));
        let Ok(file) = std::fs::File::open(path) else { continue };
        let mut content = String::new();
        if file.take(1024 * 1024 + 1).read_to_string(&mut content).is_err()
            || content.len() > 1024 * 1024 { continue; }
        if let Some(state) = parse_steam_state(&content, app_id) { return Some(state); }
    }
    None
}

#[cfg(test)]
mod steam_state_tests {
    use super::*;
    #[test]
    fn reads_only_matching_manifest_and_valid_progress() {
        let manifest = r#""appid" "123" "StateFlags" "6" "buildid" "987" "BytesToDownload" "100" "BytesDownloaded" "25""#;
        let state = parse_steam_state(manifest, "123").unwrap();
        assert!(state.update_required);
        assert_eq!(state.build_id.as_deref(), Some("987"));
        assert_eq!(state.download_percent, Some(25));
        assert!(parse_steam_state(manifest, "456").is_none());
        assert_eq!(parse_steam_state(&manifest.replace("25", "101"), "123").unwrap().download_percent, None);
    }
    #[test]
    fn installed_build_is_not_an_update() {
        let state = parse_steam_state(r#""appid" "1" "StateFlags" "4" "buildid" "42""#, "1").unwrap();
        assert!(!state.update_required);
        assert_eq!(state.download_percent, None);
        assert!(parse_steam_state(r#""appid" "1" "StateFlags" "invalid""#, "1").is_none());
    }
}
