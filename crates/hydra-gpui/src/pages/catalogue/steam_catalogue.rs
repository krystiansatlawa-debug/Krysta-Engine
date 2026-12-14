//! Independent, read-only Steam store catalogue. No commerce fields are retained.
use std::collections::HashSet;
use std::time::Duration;
use serde_json::{Value, json};
use super::data::{Filters, PAGE_SIZE};

pub(super) fn supports_sort(by: &str, order: &str) -> bool {
    matches!((by, order), ("releaseDate", "desc" | "asc") | ("alphabetical", "asc" | "desc") | ("popularity", "desc") | ("hydraScore", "desc"))
}

fn sort(by: &str, order: &str) -> &'static str {
    match (by, order) {
        ("releaseDate", "desc") => "Released_DESC",
        ("releaseDate", "asc") => "Released_ASC",
        ("alphabetical", "asc") => "Name_ASC",
        ("alphabetical", "desc") => "Name_DESC",
        ("hydraScore", "desc") => "Reviews_DESC",
        _ => "_ASC",
    }
}

fn rows(html: &str) -> Result<Vec<Value>, String> {
    let dom = tl::parse(html, tl::ParserOptions::default()).map_err(|e| format!("{e:?}"))?;
    let parser = dom.parser();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let Some(links) = dom.query_selector("a.search_result_row") else { return Err("Steam selector unavailable".into()) };
    for handle in links {
        let Some(row) = handle.get(parser).and_then(|n| n.as_tag()) else { continue };
        let Some(href) = row.attributes().get("href").flatten() else { continue };
        let href = href.as_utf8_str();
        let Some(rest) = href.strip_prefix("https://store.steampowered.com/app/") else { continue };
        let id = rest.split(['/', '?', '#']).next().unwrap_or_default();
        if id.is_empty() || id.len() > 10 || !id.bytes().all(|b| b.is_ascii_digit()) { continue; }
        let Some(title) = row.query_selector(parser, ".title").and_then(|mut q| q.next()).and_then(|h| h.get(parser)) else { continue };
        let title = title.inner_text(parser);
        let title = super::data::decode_html(title.trim());
        if title.is_empty() || !seen.insert(id.to_owned()) { continue; }
        let release = row.query_selector(parser, ".search_released").and_then(|mut q| q.next()).and_then(|h| h.get(parser)).map(|n| n.inner_text(parser).trim().to_owned()).unwrap_or_default();
        out.push(json!({
            "shop": "steam", "objectId": id, "title": title.chars().take(250).collect::<String>(),
            "libraryImageUrl": format!("https://cdn.akamai.steamstatic.com/steam/apps/{id}/header.jpg"),
            "releaseDateLabel": release.chars().take(100).collect::<String>()
        }));
    }
    Ok(out)
}

pub(super) fn search(f: &Filters, page: usize, polish: bool) -> Result<(Vec<Value>, u64), String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build().map_err(|e| e.to_string())?;
    let start = page.saturating_sub(1).saturating_mul(PAGE_SIZE).to_string();
    let count = PAGE_SIZE.to_string();
    let term: String = f.title.trim().chars().take(200).collect();
    let mut params = vec![("query", ""), ("start", start.as_str()), ("count", count.as_str()),
        ("infinite", "1"), ("category1", "998"), ("cc", "PL"),
        ("l", if polish { "polish" } else { "english" }), ("term", term.as_str())];
    if f.sort_by == "popularity" { params.push(("filter", "topsellers")); }
    else { params.push(("sort_by", sort(&f.sort_by, &f.sort_order))); }
    let mut url = reqwest::Url::parse("https://store.steampowered.com/search/results/").map_err(|e| e.to_string())?;
    url.query_pairs_mut().extend_pairs(params);
    let response: Value = client.get(url)
        .send().and_then(|r| r.error_for_status()).and_then(|r| r.json())
        .map_err(|e| e.to_string())?;
    let html = response.get("results_html").and_then(Value::as_str).ok_or("Steam response missing result rows")?;
    let total = response.get("total_count").and_then(|v| v.as_u64().or_else(|| v.as_str()?.parse().ok())).ok_or("Steam response missing total count")?;
    let games = rows(html)?;
    if total > 0 && games.is_empty() && (page.saturating_sub(1).saturating_mul(PAGE_SIZE) as u64) < total {
        return Err("Steam result format changed".into());
    }
    Ok((games, total))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_games_and_no_prices() {
        let html = r#"<a class="search_result_row" href="https://store.steampowered.com/app/123/Game/"><span class="title">Game &amp; More</span><div class="search_price">99 PLN</div></a><a class="search_result_row" href="https://store.steampowered.com/bundle/12/"><span class="title">Bundle</span></a>"#;
        let games = rows(html).unwrap();
        assert_eq!(games.len(), 1);
        assert_eq!(games[0]["objectId"], "123");
        assert!(!games[0].to_string().contains("99 PLN"));
    }
}
