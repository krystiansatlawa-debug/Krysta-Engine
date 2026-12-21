//! Read-only Steam Store catalogue. Remote markup is parsed as data only.
use std::io::Read;
use std::time::{Duration, Instant};
use std::sync::{Mutex, OnceLock};
use std::collections::{HashMap, HashSet};

use dom_query::Document;
use serde_json::Value;

pub const PAGE_SIZE: usize = 24;

#[derive(Clone, Debug)]
pub struct Game {
    pub id: String,
    pub title: String,
    pub image: String,
    pub release: String,
    pub review: String,
    pub players: String,
}

#[derive(Clone, Debug)]
pub struct Page {
    pub games: Vec<Game>,
    pub total: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum View { Trending, New, Top, Played, Upcoming, Rated, Alphabetical, All }

impl View {
    pub const ALL: [Self; 8] = [Self::Trending, Self::New, Self::Top, Self::Played,
        Self::Upcoming, Self::Rated, Self::Alphabetical, Self::All];
}

fn game_id(href: &str) -> Option<String> {
    let url = reqwest::Url::parse(href).ok()?;
    if url.scheme() != "https" || url.host_str() != Some("store.steampowered.com")
        || !url.username().is_empty() || url.password().is_some() || url.port().is_some() { return None; }
    let mut parts = url.path_segments()?;
    if parts.next()? != "app" { return None; }
    let id = parts.next()?;
    (!id.is_empty() && id.len() <= 10 && id.bytes().all(|c| c.is_ascii_digit())).then(|| id.to_owned())
}

fn cover(id: &str) -> String {
    format!("https://cdn.akamai.steamstatic.com/steam/apps/{id}/header.jpg")
}

fn short(text: &str, max: usize) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(max).collect()
}

fn parse_rows(html: &str) -> Vec<Game> {
    let document = Document::from(html);
    let mut seen = HashSet::new();
    let mut games = Vec::new();
    for row in document.select("a.search_result_row").iter() {
        let Some(id) = row.attr("href").and_then(|href| game_id(&href)) else { continue };
        let title = short(&row.select(".title").text(), 250);
        if title.is_empty() || !seen.insert(id.clone()) { continue; }
        let release = short(&row.select(".search_released").text(), 100);
        let review = row.select(".search_review_summary").attr("data-tooltip-html")
            .map(|s| short(s.split("<br").next().unwrap_or_default(), 100)).unwrap_or_default();
        games.push(Game { image: cover(&id), id, title, release, review, players: String::new() });
        if games.len() == PAGE_SIZE { break; }
    }
    games
}

fn parse_played(html: &str) -> Vec<Game> {
    let document = Document::from(html);
    let mut seen = HashSet::new();
    let mut games = Vec::new();
    for row in document.select("tr").iter() {
        let cells = row.select("td");
        if cells.length() < 5 { continue; }
        let mut link = None;
        for a in row.select("a[href]").iter() {
            if let Some(id) = a.attr("href").and_then(|href| game_id(&href)) {
                let title = short(&a.text(), 250);
                if !title.is_empty() { link = Some((id, title)); break; }
            }
        }
        let Some((id, title)) = link else { continue };
        if !seen.insert(id.clone()) { continue; }
        let players = cells.iter().nth(cells.length() - 2)
            .map(|c| short(&c.text(), 40)).unwrap_or_default();
        games.push(Game { image: cover(&id), id, title, release: String::new(),
            review: String::new(), players });
        if games.len() == 100 { break; }
    }
    games
}

fn request_url(view: View, query: &str, offset: usize, tag: Option<u32>, polish: bool) -> reqwest::Url {
    let base = if view == View::Played && query.is_empty() && tag.is_none() {
        "https://store.steampowered.com/charts/mostplayed"
    } else {
        "https://store.steampowered.com/search/results/"
    };
    let mut url = reqwest::Url::parse(base).unwrap();
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("cc", "PL").append_pair("l", if polish { "polish" } else { "english" });
        if base.contains("search/results") {
            q.append_pair("json", "1").append_pair("query", "")
                .append_pair("start", &offset.to_string()).append_pair("count", &PAGE_SIZE.to_string())
                .append_pair("infinite", "1").append_pair("category1", "998");
            if !query.is_empty() { q.append_pair("term", query); }
            if let Some(tag) = tag { q.append_pair("tags", &tag.to_string()); }
            match view {
                View::Trending => { q.append_pair("filter", "popularnew"); }
                View::New => { q.append_pair("filter", "released").append_pair("sort_by", "Released_DESC"); }
                View::Top => { q.append_pair("filter", "topsellers"); }
                View::Upcoming => { q.append_pair("filter", "popularcomingsoon"); }
                View::Rated => { q.append_pair("sort_by", "Reviews_DESC"); }
                View::Alphabetical => { q.append_pair("sort_by", "Name_ASC"); }
                _ => {}
            }
        }
    }
    url
}

type CacheKey = (View, String, usize, Option<u32>, bool);
static CACHE: OnceLock<Mutex<HashMap<CacheKey, (Instant, Page)>>> = OnceLock::new();

pub fn clear_cache() {
    if let Some(cache) = CACHE.get() {
        cache.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
}

pub fn fetch(client: &reqwest::blocking::Client, view: View, query: &str, offset: usize,
    tag: Option<u32>, polish: bool) -> Result<Page, String> {
    let query: String = query.trim().chars().take(200).collect();
    if offset > 1_000_000 { return Err("Invalid offset".into()); }
    let cache = CACHE.get_or_init(Default::default);
    let key = (view, query.clone(), offset, tag, polish);
    if let Some((at, page)) = cache.lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
        if at.elapsed() < Duration::from_secs(86400) { return Ok(page.clone()); }
    }
    let url = request_url(view, &query, offset, tag, polish);
    let played = url.path().contains("/charts/mostplayed");
    let response = client.get(url).send().and_then(|r| r.error_for_status()).map_err(|e| e.to_string())?;
    let mut raw = String::new();
    response.take(2_000_001).read_to_string(&mut raw).map_err(|e| e.to_string())?;
    if raw.len() > 2_000_000 { return Err("Steam response too large".into()); }
    let page = if played {
        let all = parse_played(&raw);
        let total = all.len();
        Page { games: all.into_iter().skip(offset).take(PAGE_SIZE).collect(), total }
    } else {
        let json: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        let html = json.get("results_html").and_then(Value::as_str).ok_or("Invalid Steam response")?;
        let total = json.get("total_count").and_then(Value::as_u64).ok_or("Invalid Steam count")? as usize;
        Page { games: parse_rows(html), total }
    };
    if page.total > offset && page.games.is_empty() { return Err("Steam catalogue format changed".into()); }
    let mut cache = cache.lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() >= 24 { cache.clear(); }
    cache.insert(key, (Instant::now(), page.clone()));
    Ok(page)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn manual_refresh_clears_cached_pages() {
        let key = (View::New, "test-refresh".to_owned(), 0, None, false);
        CACHE.get_or_init(Default::default).lock().unwrap().insert(key.clone(), (Instant::now(), Page { games: vec![], total: 0 }));
        clear_cache();
        assert!(!CACHE.get().unwrap().lock().unwrap().contains_key(&key));
    }
    #[test]
    fn only_accepts_steam_game_links() {
        assert_eq!(game_id("https://store.steampowered.com/app/123/Game/").as_deref(), Some("123"));
        assert!(game_id("https://store.steampowered.com.evil.test/app/123/").is_none());
        assert!(game_id("https://store.steampowered.com/bundle/123/").is_none());
    }
    #[test]
    fn parses_and_deduplicates_rows() {
        let html = r#"<a class="search_result_row" href="https://store.steampowered.com/app/12/X/"><span class="title">A &amp; B</span><div class="search_released">2024</div></a>"#;
        let games = parse_rows(&format!("{html}{html}"));
        assert_eq!(games.len(), 1);
        assert_eq!(games[0].title, "A & B");
    }
}

/// Steam's featured storefront, used for the catalogue's featured strip.
pub fn featured(client: &reqwest::blocking::Client, polish: bool) -> Result<Vec<Game>, String> {
    let language = if polish { "polish" } else { "english" };
    let url = format!("https://store.steampowered.com/api/featured/?cc=PL&l={language}");
    let response = client.get(url).send().and_then(|r| r.error_for_status()).map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    response.take(2_000_001).read_to_end(&mut raw).map_err(|e| e.to_string())?;
    if raw.len() > 2_000_000 { return Err("Steam response too large".into()); }
    let data: Value = serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
    let rows = data.get("featured_win").and_then(Value::as_array)
        .ok_or("Invalid Steam featured response")?;
    let mut seen = HashSet::new();
    let mut games = Vec::new();
    for row in rows {
        if row.get("type").is_some_and(|v| v.as_i64().is_some_and(|n| n != 0)) { continue; }
        let id = row.get("id").and_then(Value::as_u64).map(|n| n.to_string()).unwrap_or_default();
        let title = row.get("name").and_then(Value::as_str).map(|s| short(s, 250)).unwrap_or_default();
        if id.is_empty() || id.len() > 10 || title.is_empty() || !seen.insert(id.clone()) { continue; }
        games.push(Game { image: cover(&id), id, title, release: String::new(),
            review: String::new(), players: String::new() });
        if games.len() == 12 { break; }
    }
    Ok(games)
}
