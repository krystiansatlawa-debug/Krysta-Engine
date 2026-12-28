use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::path::Path;

pub struct Store(Connection);
type Result<T> = std::result::Result<T, String>;
fn err(e: impl std::fmt::Display) -> String { e.to_string() }

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        Self::init(Connection::open(path).map_err(err)?)
    }
    fn init(conn: Connection) -> Result<Self> {
        conn.execute_batch("CREATE TABLE IF NOT EXISTS kv (
          namespace TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
          PRIMARY KEY(namespace,key)
        );").map_err(err)?;
        Ok(Self(conn))
    }
    #[cfg(test)]
    pub(crate) fn test_memory()->Result<Self>{Self::init(Connection::open_in_memory().map_err(err)?)}
    pub fn put_game_and_assets(&self,key:&str,game:&Value,assets:&Value)->Result<()>{
        let tx=self.0.unchecked_transaction().map_err(err)?;
        for (ns,value) in [("games",game),("gameShopAssets",assets)]{
            tx.execute("INSERT INTO kv(namespace,key,value) VALUES (?1,?2,?3)
                ON CONFLICT(namespace,key) DO UPDATE SET value=excluded.value",
                params![ns,key,value.to_string()]).map_err(err)?;
        }
        tx.commit().map_err(err)?;
        Ok(())
    }
    pub fn get(&self, ns: &str, key: &str) -> Result<Value> {
        let v: Option<String> = self.0.query_row(
            "SELECT value FROM kv WHERE namespace=?1 AND key=?2",
            params![ns,key], |r| r.get(0)
        ).optional().map_err(err)?;
        v.map(|v| serde_json::from_str(&v).map_err(err)).unwrap_or(Ok(Value::Null))
    }
    pub fn put(&self, ns: &str, key: &str, value: &Value) -> Result<()> {
        self.0.execute("INSERT INTO kv(namespace,key,value) VALUES (?1,?2,?3)
            ON CONFLICT(namespace,key) DO UPDATE SET value=excluded.value",
            params![ns,key,value.to_string()]).map_err(err)?;
        Ok(())
    }
    pub fn del(&self, ns: &str, key: &str) -> Result<()> {
        self.0.execute("DELETE FROM kv WHERE namespace=?1 AND key=?2", params![ns,key]).map_err(err)?;
        Ok(())
    }
    pub fn clear(&self, ns: &str) -> Result<()> {
        if ns.is_empty() { return Err("Refusing to clear the root namespace".into()); }
        self.0.execute("DELETE FROM kv WHERE namespace=?1", params![ns]).map_err(err)?;
        Ok(())
    }
    pub fn list(&self, ns: &str, pairs: bool) -> Result<Value> {
        let mut stmt = self.0.prepare("SELECT key,value FROM kv WHERE namespace=?1 ORDER BY key").map_err(err)?;
        let rows = stmt.query_map(params![ns], |row| Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?))).map_err(err)?;
        let mut output = Vec::new();
        for row in rows {
            let (k,v) = row.map_err(err)?;
            let value: Value = serde_json::from_str(&v).map_err(err)?;
            output.push(if pairs { json!([k,value]) } else { value });
        }
        Ok(Value::Array(output))
    }
    // Real read of the isolated native library, not a stub or a claim that the
    // old Electron profile has been migrated. Preserve the renderer's row shape.
    pub fn library(&self, include_concealed: bool) -> Result<Value> {
        let entries = self.list("games", true)?;
        let mut rows = Vec::new();
        for entry in entries.as_array().ok_or("Invalid library data")? {
            let key = entry[0].as_str().ok_or("Invalid game key")?;
            let Some(game) = entry[1].as_object() else { continue };
            if game.get("isDeleted").and_then(Value::as_bool)==Some(true) ||
                (!include_concealed && game.get("isConcealed").and_then(Value::as_bool)==Some(true)) {continue;}
            let mut row=game.clone();
            let catalogue_key=game.get("catalogueGame").and_then(|v|Some(format!("{}:{}",v["shop"].as_str()?,v["objectId"].as_str()?))).unwrap_or_else(||key.to_owned());
            let assets=crate::catalogue_details::compose_artwork(self.get("gameShopAssets",&catalogue_key)?,&self.get("artworkSelection",key)?);
            if let Some(assets)=assets.as_object() {
                for (k,v) in assets {
                    // Shop artwork is untrusted metadata, never a source of
                    // executable paths, account identity or launch options.
                    if !v.is_null()&&["title","iconUrl","libraryHeroImageUrl","libraryImageUrl","logoImageUrl","logoPosition",
                        "coverImageUrl","downloadSources","selectedArtworkTypes","images","epicArtworkUpdatedAtByType"].contains(&k.as_str()){
                        row.insert(k.clone(),v.clone());
                    }
                }
            }
            row.insert("id".into(),json!(key));
            row.insert("download".into(),self.get("downloads",key)?);
            for k in ["achievementCount","unlockedAchievementCount"] {
                if row.get(k).is_none_or(Value::is_null) {row.insert(k.into(),json!(0));}
            }
            row.entry("platform").or_insert(Value::Null);
            rows.push(Value::Object(row));
        }
        Ok(Value::Array(rows))
    }
    // Atomic, non-overwriting import into the separate Tauri database.
    pub fn import_legacy(&self,rows:&[crate::migration::Record])->Result<Value>{
        let tx=self.0.unchecked_transaction().map_err(err)?;
        let mut inserted=0usize;let mut skipped=0usize;
        for (ns,key,value) in rows{
            if ns.is_empty()&&key=="userPreferences"{
                let base:Option<String>=tx.query_row("SELECT value FROM kv WHERE namespace='' AND key=?1",params![key],|r|r.get(0)).optional().map_err(err)?;
                let mut existing=base.as_deref().map(serde_json::from_str::<Value>).transpose().map_err(err)?.and_then(|v|v.as_object().cloned()).unwrap_or_default();
                if let Some(obj)=value.as_object(){for(k,v)in obj{existing.entry(k.clone()).or_insert_with(||v.clone());}}
                tx.execute("INSERT INTO kv(namespace,key,value) VALUES ('',?1,?2) ON CONFLICT(namespace,key) DO UPDATE SET value=excluded.value",params![key,Value::Object(existing).to_string()]).map_err(err)?;
                inserted+=1;
            }else{
                let changed=tx.execute("INSERT OR IGNORE INTO kv(namespace,key,value) VALUES (?1,?2,?3)",params![ns,key,value.to_string()]).map_err(err)?;
                inserted+=changed;skipped+=1-changed;
            }
        }
        tx.commit().map_err(err)?;
        Ok(json!({"inserted":inserted,"skipped":skipped}))
    }
    pub fn update_preferences(&self, patch: &Value) -> Result<Value> {
        let patch = patch.as_object().ok_or("Expected preference object")?;
        // Never pretend that preferences with unported service side effects work.
        for (k,v) in patch {
            match k.as_str() {
                "language" if v.as_str().is_some_and(|s| !s.is_empty() && s.len() <= 32) => {},
                "persistFiltersAndSorting" if v.is_boolean() => {},
                _ if crate::media::validate_preference(k,v) => {},
                _ => return Err(format!("KRYSTA_NOT_MIGRATED: preference {k}")),
            }
        }
        let mut existing = self.get("", "userPreferences")?.as_object().cloned().unwrap_or_default();
        existing.extend(patch.clone());
        let next = Value::Object(existing);
        self.put("", "userPreferences", &next)?;
        Ok(next)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn store() -> Store { Store::init(Connection::open_in_memory().unwrap()).unwrap() }
    #[test] fn isolated_namespaces_and_ordered_pairs() {
        let s=store();
        s.put("games","b",&json!(2)).unwrap();
        s.put("games","a",&json!({"title":"A"})).unwrap();
        s.put("other","a",&json!(3)).unwrap();
        assert_eq!(s.get("games","missing").unwrap(), Value::Null);
        assert_eq!(s.list("games",true).unwrap(), json!([["a",{"title":"A"}],["b",2]]));
        assert_eq!(s.list("games",false).unwrap(),json!([{"title":"A"},2]));
        s.del("games","a").unwrap();
        assert_eq!(s.get("other","a").unwrap(),json!(3));
        s.clear("games").unwrap();
        assert_eq!(s.list("games",false).unwrap(),json!([]));
        assert!(s.clear("").is_err());
    }
    #[test] fn library_reads_real_records_and_preserves_visibility() {
        let s=store();
        s.put("games","steam:1",&json!({"shop":"steam","objectId":"1","title":"Game","isConcealed":false})).unwrap();
        s.put("games","steam:2",&json!({"title":"Hidden","isConcealed":true})).unwrap();
        s.put("games","steam:3",&json!({"isDeleted":true})).unwrap();
        s.put("gameShopAssets","steam:1",&json!({"coverImageUrl":"cover.jpg","executablePath":"UNTRUSTED","remoteId":"UNTRUSTED"})).unwrap();
        let visible=s.library(false).unwrap();
        assert_eq!(visible.as_array().unwrap().len(),1);
        assert_eq!(visible[0]["id"],"steam:1");
        assert_eq!(visible[0]["coverImageUrl"],"cover.jpg");
        assert!(visible[0]["executablePath"].is_null());assert!(visible[0]["remoteId"].is_null());
        assert_eq!(s.library(true).unwrap().as_array().unwrap().len(),2);
    }
    #[test] fn import_is_non_overwriting_and_repeatable(){
        let s=store();s.put("games","steam:1",&json!({"title":"Native"})).unwrap();
        let records=vec![("games".into(),"steam:1".into(),json!({"title":"Old"})),("games".into(),"steam:2".into(),json!({"title":"Imported"}))];
        assert_eq!(s.import_legacy(&records).unwrap(),json!({"inserted":1,"skipped":1}));
        assert_eq!(s.get("games","steam:1").unwrap()["title"],"Native");
        assert_eq!(s.import_legacy(&records).unwrap(),json!({"inserted":0,"skipped":2}));
    }
    #[test] fn preferences_merge_and_reject_unported_side_effects() {
        let s=store();
        s.update_preferences(&json!({"language":"pl"})).unwrap();
        let p=s.update_preferences(&json!({"persistFiltersAndSorting":true})).unwrap();
        assert_eq!(p,json!({"language":"pl","persistFiltersAndSorting":true}));
        assert!(s.update_preferences(&json!({"language":"en","screenshotCaptureSoundEnabled":true})).is_err());
        assert_eq!(s.get("","userPreferences").unwrap(),p);
    }
}
