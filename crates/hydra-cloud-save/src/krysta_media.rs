//! Opt-in, per-game private cloud archives. Only selected game data is
//! collected; authentication, account records and whole database excluded.
use hydra_db::{Db,keys};
use serde_json::{Value,json};
use sha2::{Digest,Sha256};
use std::path::{Path,PathBuf};
use std::io::Read;
use super::{Ctx,model::GameId,krysta_private::ReadError};
pub const CATEGORIES:[&str;4]=["achievements","screenshots","recordings","artwork"];
const PREFS:&str="krysta-private-media-options-v1";
pub fn enabled(db:&Db,category:&str)->bool{
    CATEGORIES.contains(&category)&&db.get_in::<bool>(PREFS,category)==Some(true)
}
pub fn set_enabled(db:&Db,category:&str,value:bool)->Result<(),ReadError>{
    if !CATEGORIES.contains(&category){return Err(ReadError::InvalidEntry);}
    db.put_in(PREFS,category,&value).map_err(|_|ReadError::Storage)
}
pub fn cloud_key(game:&GameId,category:&str)->String{
    format!("{:x}",Sha256::digest(format!("krysta-media-v1:{category}:{}",game.level_key()).as_bytes()))
}
fn read_json(path:&Path)->Option<Value>{
    let m=std::fs::symlink_metadata(path).ok()?;
    if !m.file_type().is_file()||m.len()>1024*1024{return None;}
    let mut b=Vec::new();
    std::fs::File::open(path).ok()?.take(1024*1024+1).read_to_end(&mut b).ok()?;
    if b.len()>1024*1024{return None;}
    serde_json::from_slice(&b).ok()
}
fn file(path:&Path,exts:&[&str])->bool{
    path.is_absolute()&&std::fs::symlink_metadata(path).is_ok_and(|m|m.file_type().is_file())
        &&path.extension().and_then(|s|s.to_str()).is_some_and(|s|exts.contains(&s.to_ascii_lowercase().as_str()))
}
fn recordings(game:&GameId,paths:&mut Vec<PathBuf>,data:&mut Vec<Value>)->Result<(),ReadError>{
    let Some(old)=hydra_db::paths::electron_user_data() else{return Ok(());};
    let default=old.join("recordings");
    let root=read_json(&default.join("settings.json")).and_then(|v|v.get("folder").and_then(Value::as_str).map(PathBuf::from)).filter(|p|p.is_absolute()).unwrap_or(default);
    if !std::fs::symlink_metadata(&root).is_ok_and(|m|m.file_type().is_dir()){return Ok(());}
    let entries=std::fs::read_dir(&root).map_err(|_|ReadError::Storage)?;
    let key=game.level_key();
    for (index,entry) in entries.enumerate(){
        if index>=10000{return Err(ReadError::TooLarge);}
        let entry=entry.map_err(|_|ReadError::Storage)?;
        let path=entry.path();
        if path.extension().and_then(|e|e.to_str())!=Some("json"){continue;}
        let Some(v)=read_json(&path) else{continue;};
        if v.get("gameKey").and_then(Value::as_str)!=Some(key.as_str()){continue;}
        let Some(id)=v.get("id").and_then(Value::as_str).filter(|s|uuid::Uuid::parse_str(s).is_ok()&&s.len()==36&&s.bytes().all(|b|b.is_ascii_hexdigit()||b==b'-')) else{continue;};
        if path.file_stem().and_then(|s|s.to_str())!=Some(id){continue;}
        let Some(format)=v.get("format").and_then(Value::as_str).filter(|s|matches!(*s,"mp4"|"webm")) else{continue;};
        let video=root.join(format!("{id}.{format}"));
        if !file(&video,&["mp4","webm"]){continue;}
        paths.push(video);
        data.push(json!({"id":id,"format":format,"gameKey":key,"createdAt":v.get("createdAt"),"duration":v.get("duration"),"audio":v.get("audio"),"achievement":v.get("achievement")}));
    }
    Ok(())
}
pub fn collect(ctx:&Ctx,game:&GameId,category:&str)->Result<Option<(Vec<PathBuf>,Value)>,ReadError>{
    let record=ctx.game(game).ok_or(ReadError::Missing)?;
    if record.get("isDeleted").and_then(Value::as_bool)==Some(true){return Ok(None);}
    let mut paths=Vec::new();let mut data=Vec::new();
    match category{
        "achievements"=>{
            let mut unlocked=hydra_core::achievement_store::memory().unlocked(&game.shop,&game.object_id);
            unlocked.sort_by(|a,b|a.name.cmp(&b.name));
            data=unlocked.iter().map(|u|u.to_json()).collect();
        },
        "screenshots"=>{
            let owner=ctx.db.get_value(keys::USER).and_then(|v|v.get("id").and_then(Value::as_str).map(str::to_owned));
            let entries=ctx.db.entries::<hydra_core::screenshots::local::LocalScreenshot>(keys::SCREENSHOTS).map_err(|_|ReadError::Storage)?;
            for (_,shot) in entries{
                if !shot.is_file_for_game(&game.shop,&game.object_id)||!shot.is_visible_to(owner.as_deref()){continue;}
                let p=PathBuf::from(&shot.path);
                if file(&p,&["png","jpg","jpeg","webp"]){
                    paths.push(p);
                    data.push(json!({"clientId":shot.client_id,"capturedAt":shot.captured_at,"width":shot.width,"height":shot.height,"filename":Path::new(&shot.path).file_name().and_then(|n|n.to_str())}));
                }
            }
        },
        "recordings"=>recordings(game,&mut paths,&mut data)?,
        "artwork"=>{
            for kind in ["logo","hero","grid","icon"]{
                let (field,_)=hydra_core::artwork::manual_fields(kind);
                if let Some(path)=record.get(field).and_then(Value::as_str).and_then(|s|s.strip_prefix("local:")){
                    let p=PathBuf::from(path);
                    if file(&p,&["jpg","jpeg","png","webp","ico","gif","mp4","webm"]){
                        paths.push(p.clone());
                        data.push(json!({"kind":kind,"filename":p.file_name().and_then(|n|n.to_str())}));
                    }
                }
            }
        },
        _=>return Err(ReadError::InvalidEntry),
    }
    if data.is_empty()&&paths.is_empty(){return Ok(None);}
    data.sort_by_key(|v|v.to_string());
    Ok(Some((paths,json!({"version":1,"gameKey":game.level_key(),"category":category,"items":data}))))
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn separate_namespaces(){
        let a=GameId::new("steam","1");
        let b=GameId::new("steam","2");
        assert_ne!(cloud_key(&a,"recordings"),cloud_key(&a,"screenshots"));
        assert_ne!(cloud_key(&a,"recordings"),cloud_key(&b,"recordings"));
    }
}
