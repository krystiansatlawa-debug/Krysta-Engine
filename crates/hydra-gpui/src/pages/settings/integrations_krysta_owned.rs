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
    validate(&entries)?;
    Ok(entries)
}
fn validate(entries:&[Entry])->Result<(),String>{
    if entries.len()>30000{return Err("Too many catalogue entries".into());}
    for e in entries {
        if !matches!(e.platform.as_str(), "ubisoft" | "rockstar" | "gog")
            || e.id.is_empty() || e.id.len() > 80
            || !e.id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            || e.title.trim().is_empty() || e.title.chars().count() > 250
            || e.title.chars().any(char::is_control) {
            return Err("Invalid game metadata".into());
        }
    }
    Ok(())
}
fn comparable(s:&str)->String{
    s.chars().filter(|c|c.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}
pub(super) fn import(db: &Db, entries: Vec<Entry>) -> Result<(usize,usize,usize),String> {
    // All sources, including caches, pass the same metadata validation.
    validate(&entries)?;
    hydra_core::library_actions::with_write_lock(|| {
        let rows = db.entries::<Value>(keys::GAMES).map_err(|e| e.to_string())?;
        let found = entries.len();
        let mut batch = Batch::default();
        let mut keys_seen:HashSet<String>=rows.iter().map(|(key,_)|key.clone()).collect();
        let mut platform_ids:HashSet<(String,String)>=HashSet::new();
        let mut legacy_titles:HashSet<String>=HashSet::new();
        for (_,row) in &rows{
            let field=|name:&str|row.get(name).and_then(Value::as_str);
            if let (Some(platform),Some(id))=(field("krystaPlatform"),field("krystaPlatformId")){
                platform_ids.insert((platform.into(),id.into()));
            }
            if let Some(id)=field("ubisoftLauncherId"){platform_ids.insert(("ubisoft".into(),id.into()));}
            if let Some(id)=field("rockstarAchievementTitle"){platform_ids.insert(("rockstar".into(),id.into()));}
            if field("shop")==Some("custom")&&field("objectId").is_some_and(|id|id.starts_with("ubi-owned-")){
                if let Some(title)=field("title"){legacy_titles.insert(comparable(title));}
            }
        }
        let mut added=0;
        for e in entries{
            let id=format!("{}-{}",e.platform,e.id);
            let key=keys::game("custom",&id);
            if (e.platform=="ubisoft"&&legacy_titles.contains(&comparable(&e.title)))
                ||keys_seen.contains(&key)||platform_ids.contains(&(e.platform.clone(),e.id.clone())){
                continue;
            }
            keys_seen.insert(key.clone());
            platform_ids.insert((e.platform.clone(),e.id.clone()));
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
    fn all_sources_reject_invalid_entries() {
        let invalid=Entry{platform:"gog".into(),id:"../bad".into(),title:"Example".into()};
        assert!(validate(&[invalid]).is_err());
        assert_eq!(comparable("Assassin’s Creed"),"assassinscreed");
    }
    #[test]
    fn metadata_only() {
        assert_eq!(parse(r#"[{"platform":"gog","id":"123","title":"Example"}]"#).unwrap().len(),1);
        assert!(parse(r#"[{"platform":"steam","id":"123","title":"Example"}]"#).is_err());
        assert!(parse(r#"[{"platform":"gog","id":"../x","title":"Example"}]"#).is_err());
        assert!(parse(r#"[{"platform":"gog","id":"123","title":"Example","token":"secret"}]"#).is_err());
    }
}
