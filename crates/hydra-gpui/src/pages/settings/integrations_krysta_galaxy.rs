//! Read-only catalogue bridge to the official Galaxy client. No auth tables.
use super::owned::Entry;
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};

fn entry(key: &str, json: &str) -> Option<Entry> {
    let (platform, id) = key.split_once('_')?;
    let platform = match platform {
        "gog" => "gog", "uplay" | "ubisoft" => "ubisoft", "rockstar" => "rockstar",
        _ => return None,
    };
    if id.is_empty() || id.len()>80 || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b==b'-' || b==b'_') {
        return None;
    }
    let data: Value = serde_json::from_str(json).ok()?;
    let title=data.get("title")?.as_str()?.trim();
    if title.is_empty() || title.chars().count()>250 || title.chars().any(char::is_control) { return None; }
    Some(Entry { platform:platform.into(), id:id.into(), title:title.into() })
}

fn collect(rows: Vec<(String,String)>) -> Result<Vec<Entry>,String> {
    let mut titles = BTreeMap::<(String,String),HashSet<String>>::new();
    for (key,value) in rows {
        if let Some(e)=entry(&key,&value) {
            titles.entry((e.platform,e.id)).or_default().insert(e.title);
        }
    }
    let games:Vec<Entry>=titles.into_iter().filter_map(|((platform,id),names)|{
        if names.len()!=1 {return None;}
        Some(Entry{platform,id,title:names.into_iter().next()?})
    }).collect();
    if games.is_empty(){Err("No supported Galaxy library entries".into())}else{Ok(games)}
}

#[cfg(not(windows))]
pub(super) fn read_local() -> Result<Vec<Entry>,String> { Err("Windows only".into()) }

#[cfg(windows)]
pub(super) fn read_local() -> Result<Vec<Entry>,String> {
    let base=std::env::var_os("ProgramData").ok_or("ProgramData missing")?;
    let path=std::path::PathBuf::from(base).join("GOG.com/Galaxy/storage/galaxy-2.0.db");
    if !path.is_file(){return Err("Galaxy database missing".into());}
    collect(sqlite::rows(&path)?)
}

#[cfg(windows)]
mod sqlite {
    use std::{ffi::{c_char,c_int,c_void,CString},path::Path,ptr};
    // Windows 10/11 system SQLite; no external executable or package needed.
    #[link(name="winsqlite3")]
    unsafe extern "C" {
        fn sqlite3_open_v2(name:*const c_char,db:*mut *mut c_void,flags:c_int,vfs:*const c_char)->c_int;
        fn sqlite3_close(db:*mut c_void)->c_int;
        fn sqlite3_busy_timeout(db:*mut c_void,ms:c_int)->c_int;
        fn sqlite3_prepare_v2(db:*mut c_void,sql:*const c_char,n:c_int,stmt:*mut *mut c_void,tail:*mut *const c_char)->c_int;
        fn sqlite3_step(stmt:*mut c_void)->c_int;
        fn sqlite3_finalize(stmt:*mut c_void)->c_int;
        fn sqlite3_column_text(stmt:*mut c_void,col:c_int)->*const u8;
        fn sqlite3_column_bytes(stmt:*mut c_void,col:c_int)->c_int;
    }
    struct Db(*mut c_void);
    impl Drop for Db { fn drop(&mut self){if !self.0.is_null(){unsafe{sqlite3_close(self.0);}}} }
    struct Stmt(*mut c_void);
    impl Drop for Stmt { fn drop(&mut self){if !self.0.is_null(){unsafe{sqlite3_finalize(self.0);}}} }
    fn text(stmt:&Stmt,col:c_int)->Option<String>{
        // SQLite owns the memory until next step/finalize; copy immediately.
        unsafe {
            let p=sqlite3_column_text(stmt.0,col);
            let n=sqlite3_column_bytes(stmt.0,col);
            if p.is_null() || !(0..=65536).contains(&n){return None;}
            std::str::from_utf8(std::slice::from_raw_parts(p,n as usize)).ok().map(str::to_owned)
        }
    }
    pub(super) fn rows(path:&Path)->Result<Vec<(String,String)>,String>{
        let name=CString::new(path.to_str().ok_or("Non-UTF8 database path")?).map_err(|_|"Invalid path")?;
        let mut db=Db(ptr::null_mut());
        // SQLITE_OPEN_READONLY. Only fixed SELECT over catalogue tables.
        if unsafe{sqlite3_open_v2(name.as_ptr(),&mut db.0,1,ptr::null())}!=0{return Err("Cannot open Galaxy database".into());}
        unsafe{sqlite3_busy_timeout(db.0,1500);}
        let sql=c"SELECT DISTINCT p.gameReleaseKey,g.value FROM ProductPurchaseDates p JOIN GamePieces g ON p.gameReleaseKey=g.releaseKey JOIN GamePieceTypes t ON g.gamePieceTypeId=t.id WHERE t.type='title' AND (p.gameReleaseKey LIKE 'gog_%' OR p.gameReleaseKey LIKE 'uplay_%' OR p.gameReleaseKey LIKE 'ubisoft_%' OR p.gameReleaseKey LIKE 'rockstar_%') LIMIT 30001";
        let mut stmt=Stmt(ptr::null_mut());
        if unsafe{sqlite3_prepare_v2(db.0,sql.as_ptr(),-1,&mut stmt.0,ptr::null_mut())}!=0{return Err("Unsupported Galaxy schema".into());}
        let mut result=Vec::new();
        loop {
            match unsafe{sqlite3_step(stmt.0)} {
                100=>{if let (Some(k),Some(v))=(text(&stmt,0),text(&stmt,1)){result.push((k,v));}
                    if result.len()>30000{return Err("Too many Galaxy entries".into());}}
                101=>return Ok(result),
                _=>return Err("Galaxy database read failed".into())
            }
        }
    }
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn supported_platforms_only(){
        assert_eq!(entry("gog_123",r#"{"title":"Game"}"#).unwrap().id,"123");
        assert_eq!(entry("uplay_45",r#"{"title":"Game"}"#).unwrap().platform,"ubisoft");
        assert!(entry("steam_123",r#"{"title":"Game"}"#).is_none());
        assert!(entry("gog_../x",r#"{"title":"Game"}"#).is_none());
        assert!(collect(vec![("gog_1".into(),r#"{"title":"A"}"#.into()),("gog_1".into(),r#"{"title":"B"}"#.into())]).is_err());
    }
}
