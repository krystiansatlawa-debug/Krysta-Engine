// Explicit, read-only import of an old, closed Electron LevelDB profile.
// Import from a temporary copy. Never open the original database with a writer,
// never import account credentials, download jobs, or remote account identifiers.
use rusty_leveldb::{DB,LdbIterator,Options};
use serde_json::{json,Value};
use std::{fs,path::{Path,PathBuf}};
type Result<T>=std::result::Result<T,String>;
const PROFILES:&[(&str,&str)]=&[("krysta-product","Krysta Launcher"),("krysta-package","krysta-launcher"),("krysta-legacy","Krysta")];
const MAX_BYTES:u64=4*1024*1024*1024;
const MAX_RECORDS:usize=75_000;
pub type Record=(String,String,Value);

pub fn candidates(base:&Path)->Value{
    json!(PROFILES.iter().filter_map(|(id,folder)|{
        let db=base.join(folder).join("hydra-db");
        db.join("CURRENT").is_file().then(||json!({"id":id,"name":folder}))
    }).collect::<Vec<_>>())
}
pub fn selected_path(base:&Path,id:&str)->Result<PathBuf>{
    let (_,folder)=PROFILES.iter().find(|(name,_)|*name==id).ok_or("Unknown legacy profile")?;
    let root=base.join(folder);
    let db=root.join("hydra-db");
    for path in [&root,&db]{
        let metadata=fs::symlink_metadata(path).map_err(|_|"Nie znaleziono starego profilu Krysty")?;
        if metadata.file_type().is_symlink()||!metadata.is_dir(){return Err("Invalid legacy profile folder".into());}
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if metadata.file_attributes()&0x400!=0 {return Err("Reparse-point legacy folder is not supported".into());}
        }
    }
    Ok(db)
}
fn safe_filename(name:&str)->bool{
    name=="CURRENT"||name=="LOG"||name=="LOG.old"||
      name.strip_prefix("MANIFEST-").is_some_and(|s|!s.is_empty()&&s.bytes().all(|b|b.is_ascii_digit()))||
      [".log",".ldb",".sst"].iter().any(|ext|name.strip_suffix(*ext).is_some_and(|s|!s.is_empty()&&s.bytes().all(|b|b.is_ascii_digit())))
}
fn snapshot(source:&Path,target:&Path)->Result<()> {
    if !source.join("CURRENT").is_file(){return Err("Nie znaleziono bazy starej Krysty".into());}
    // LevelDB's Windows implementation keeps LOCK open while the DB is active.
    // Exclusively open the existing file for reading (no truncate/create) and
    // hold it across the copy. A running Electron instance cannot race the copy.
    #[cfg(windows)]
    let _guard={
        use std::os::windows::fs::OpenOptionsExt;
        fs::OpenOptions::new().read(true).share_mode(0).open(source.join("LOCK"))
            .map_err(|_|"Zamknij całkowicie starą Krystę przed importem (także w zasobniku).")?
    };
    let mut total=0u64;let mut files=0usize;
    for entry in fs::read_dir(source).map_err(|e|e.to_string())?{
        let entry=entry.map_err(|e|e.to_string())?;
        let name=entry.file_name();let Some(name)=name.to_str() else {continue};
        if !safe_filename(name){continue;}
        let meta=fs::symlink_metadata(entry.path()).map_err(|e|e.to_string())?;
        if !meta.is_file()||meta.file_type().is_symlink(){return Err("Invalid legacy database file".into());}
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes()&0x400!=0{return Err("Reparse-point legacy file is not supported".into());}
        }
        total=total.checked_add(meta.len()).ok_or("Legacy database size overflow")?;files+=1;
        if total>MAX_BYTES||files>10_000{return Err("Legacy database exceeds migration limits".into());}
        fs::copy(entry.path(),target.join(name)).map_err(|e|e.to_string())?;
    }
    Ok(())
}
pub fn read_legacy(source:&Path)->Result<Vec<Record>>{
    let temp=tempfile::tempdir().map_err(|e|e.to_string())?;
    snapshot(source,temp.path())?;
    let mut options=Options::default();
    options.create_if_missing=false;
    let mut db=DB::open(temp.path(),options).map_err(|e|format!("Nie można odczytać kopii bazy LevelDB: {e}"))?;
    let mut iter=db.new_iter().map_err(|e|e.to_string())?;
    let mut rows=Vec::new();
    while let Some((key,value))=iter.next(){
        if key.len()>4096||value.len()>4*1024*1024{continue;}
        if let Some(record)=decode(&key,&value){
            rows.push(record);
            if rows.len()>MAX_RECORDS{return Err("Legacy import exceeds row limit".into());}
        }
    }
    drop(iter);db.close().map_err(|e|e.to_string())?;
    Ok(rows)
}
fn decode(key:&[u8],value:&[u8])->Option<Record>{
    let key=std::str::from_utf8(key).ok()?;
    let (namespace,name)=if key=="userPreferences"{("",key)}
        else{let rest=key.strip_prefix('!')?;rest.split_once('!')?};
    if !["","games","gameShopAssets","artworkSelection","themes"].contains(&namespace)||name.is_empty(){return None;}
    let mut data:Value=serde_json::from_slice(value).ok()?;
    match namespace{
        ""=>{
            let src=data.as_object()?;
            // No API keys, access tokens, custom provider configuration or
            // preferences whose native side effects haven't been implemented.
            let mut prefs=serde_json::Map::new();
            for key in ["language","persistFiltersAndSorting"]{if let Some(v)=src.get(key){prefs.insert(key.into(),v.clone());}}
            data=Value::Object(prefs);
        }
        "games"=>{
            let game=data.as_object_mut()?;
            let shop=game.get("shop")?.as_str()?;
            let id=game.get("objectId")?.as_str()?;
            if !["steam","epic","custom","launchbox"].contains(&shop)||name!=format!("{shop}:{id}"){return None;}
            // Remote identifiers belong to the legacy signed-in account. Keep
            // local data but prevent writes to a different account after import.
            game.insert("remoteId".into(),Value::Null);
            game.insert("isHiddenFromOthers".into(),json!(false));
            for field in ["epicAccountId","steamAccountId","authToken","accessToken","refreshToken"]{game.remove(field);}
        }
        _=>{if !data.is_object(){return None;}}
    }
    Some((namespace.into(),name.into(),data))
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn imports_only_selected_data_and_strips_account_identity(){
        let g=decode(b"!games!steam:1",br#"{"shop":"steam","objectId":"1","title":"Test","remoteId":"other-account","executablePath":"C:/Games/Test.exe"}"#).unwrap();
        assert_eq!(g.0,"games");assert_eq!(g.2["remoteId"],Value::Null);
        assert!(decode(b"auth",br#"{"refreshToken":"secret"}"#).is_none());
        assert_eq!(decode(b"userPreferences",br#"{"language":"pl","retroAchievementsWebApiKey":"secret"}"#).unwrap().2,json!({"language":"pl"}));
        assert!(decode(b"!downloads!steam:1",b"{}").is_none());
    }
    #[test]fn closed_leveldb_snapshot_is_readable_without_original_writes(){
        let dir=tempfile::tempdir().unwrap();
        let mut db=DB::open(dir.path(),Options::default()).unwrap();
        db.put(b"!games!steam:7",br#"{"shop":"steam","objectId":"7","title":"Game"}"#).unwrap();
        db.put(b"auth",br#"{"refreshToken":"secret"}"#).unwrap();
        db.close().unwrap();drop(db);
        if !dir.path().join("LOCK").exists(){fs::File::create(dir.path().join("LOCK")).unwrap();}
        let before=fs::read(dir.path().join("CURRENT")).unwrap();
        let rows=read_legacy(dir.path()).unwrap();
        assert_eq!(rows.len(),1);assert_eq!(rows[0].1,"steam:7");
        assert_eq!(fs::read(dir.path().join("CURRENT")).unwrap(),before);
    }
    #[test]fn classic_level_fixture_if_supplied(){
        if let Some(path)=std::env::var_os("KRYSTA_CLASSIC_LEVEL_FIXTURE"){
            let rows=read_legacy(Path::new(&path)).unwrap();
            assert!(rows.iter().any(|r|r.0=="games"&&r.1=="steam:123"&&r.2["title"]=="Compatibility game"));
            assert!(rows.iter().all(|r|r.1!="auth"));
        }
    }
}
