//! User-supplied metadata only, never cookies, tokens, executables or ownership assertions.
use hydra_db::{Batch, Db, keys};
use serde::Deserialize;
use serde_json::{Value,json};
use std::collections::HashSet;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Entry {
    pub(super) platform: String,
    pub(super) id: String,
    pub(super) title: String,
}
pub(super) fn parse(text: &str) -> Result<Vec<Entry>, String> {
    let entries: Vec<Entry> = serde_json::from_str(text).map_err(|_| "Invalid library JSON".to_owned())?;
    if entries.len() > 10000 { return Err("Too many games".into()); }
    for e in &entries {
        if !matches!(e.platform.as_str(), "ubisoft" | "rockstar" | "gog")
            || e.id.is_empty() || e.id.len() > 80
            || !e.id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            || e.title.trim().is_empty() || e.title.chars().count() > 250
            || e.title.chars().any(char::is_control) {
            return Err("Invalid game metadata".into());
        }
    }
    Ok(entries)
}
pub(super) fn import(db: &Db, entries: Vec<Entry>) -> Result<(usize,usize,usize),String> {
    hydra_core::library_actions::with_write_lock(|| {
        let rows = db.entries::<Value>(keys::GAMES).map_err(|e| e.to_string())?;
        let found = entries.len();
        let mut batch = Batch::default();
        let mut seen = HashSet::new();
        let mut added = 0;
        for e in entries {
            let id = format!("{}-{}", e.platform, e.id);
            let key = keys::game("custom", &id);
            // Legacy account imports sometimes have a hashed object ID. Avoid
            // duplicating those records when the matching title is already present.
            let comparable = |s: &str| s.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect::<String>();
            let legacy_ubisoft = e.platform == "ubisoft" && rows.iter().any(|(_, row)| {
                row.get("shop").and_then(Value::as_str) == Some("custom")
                    && row.get("objectId").and_then(Value::as_str).is_some_and(|id| id.starts_with("ubi-owned-"))
                    && row.get("title").and_then(Value::as_str).is_some_and(|t| comparable(t) == comparable(&e.title))
            });
            if legacy_ubisoft || !seen.insert(key.clone()) || rows.iter().any(|(k, row)| {
                k == &key || (row.get("krystaPlatform").and_then(Value::as_str)==Some(e.platform.as_str())
                && row.get("krystaPlatformId").and_then(Value::as_str)==Some(e.id.as_str()))
                || (e.platform=="ubisoft" && row.get("ubisoftLauncherId").and_then(Value::as_str)==Some(e.id.as_str()))
                || (e.platform=="rockstar" && row.get("rockstarAchievementTitle").and_then(Value::as_str)==Some(e.id.as_str()))
            }) { continue; }
            let title = e.title.trim();
            let game = json!({"title":title,"objectId":id,"shop":"custom","remoteId":null,"isDeleted":false,
                "playTimeInMilliseconds":0,"lastTimePlayed":null,"addedToLibraryAt":hydra_core::library_actions::now_iso(),
                "executablePath":null,"launchOptions":null,"favorite":false,"automaticCloudSync":false,
                "hasManuallyUpdatedPlaytime":false,"krystaPlatform":e.platform,"krystaPlatformId":e.id,
                "krystaManualLibraryImport":true});
            let assets = json!({"title":title,"objectId":id,"shop":"custom","updatedAt":chrono::Utc::now().timestamp_millis(),
                "iconUrl":null,"libraryHeroImageUrl":"","libraryImageUrl":"","logoImageUrl":"","coverImageUrl":"","downloadSources":[]});
            batch.put_in(keys::GAMES,&key,&game).map_err(|e| e.to_string())?;
            batch.put_in(keys::GAME_SHOP_ASSETS,&key,&assets).map_err(|e| e.to_string())?;
            added += 1;
        }
        db.write(batch).map_err(|e| e.to_string())?;
        Ok((found,added,found-added))
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn metadata_only() {
        assert_eq!(parse(r#"[{"platform":"gog","id":"123","title":"Example"}]"#).unwrap().len(),1);
        assert!(parse(r#"[{"platform":"steam","id":"123","title":"Example"}]"#).is_err());
        assert!(parse(r#"[{"platform":"gog","id":"../x","title":"Example"}]"#).is_err());
        assert!(parse(r#"[{"platform":"gog","id":"123","title":"Example","token":"secret"}]"#).is_err());
    }
}
