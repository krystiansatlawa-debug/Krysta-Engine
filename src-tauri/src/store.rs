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
    pub fn update_preferences(&self, patch: &Value) -> Result<Value> {
        let patch = patch.as_object().ok_or("Expected preference object")?;
        // Never pretend that preferences with unported service side effects work.
        for (k,v) in patch {
            match k.as_str() {
                "language" if v.as_str().is_some_and(|s| !s.is_empty() && s.len() <= 32) => {},
                "persistFiltersAndSorting" if v.is_boolean() => {},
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
    #[test] fn preferences_merge_and_reject_unported_side_effects() {
        let s=store();
        s.update_preferences(&json!({"language":"pl"})).unwrap();
        let p=s.update_preferences(&json!({"persistFiltersAndSorting":true})).unwrap();
        assert_eq!(p,json!({"language":"pl","persistFiltersAndSorting":true}));
        assert!(s.update_preferences(&json!({"language":"en","screenshotsEnabled":true})).is_err());
        assert_eq!(s.get("","userPreferences").unwrap(),p);
    }
}
