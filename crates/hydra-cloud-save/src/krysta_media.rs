//! Opt-in, per-game private cloud archives. Only selected game data is
//! collected; authentication, account records and whole database excluded.
use hydra_db::{Db,keys};
use serde_json::{Value,json};
use sha2::{Digest,Sha256};
use std::path::{Path,PathBuf};
use std::io::{Read,Write};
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
fn recordings(ctx:&Ctx,game:&GameId,paths:&mut Vec<PathBuf>,data:&mut Vec<Value>)->Result<(),ReadError>{
    let mut roots=vec![ctx.user_data.join("recordings")];
    if let Some(old)=hydra_db::paths::electron_user_data(){
        let default=old.join("recordings");
        let root=read_json(&default.join("settings.json")).and_then(|v|v.get("folder").and_then(Value::as_str).map(PathBuf::from)).filter(|p|p.is_absolute()).unwrap_or(default);
        if !roots.contains(&root){roots.push(root);}
    }
    for root in roots{collect_recordings(&root,game,paths,data)?;}
    Ok(())
}
const RECORDING_INDEX:&str="krysta-recording-index-v1";
/// Only display metadata from the local index; never scan disks while drawing.
pub fn recording_index(db:&Db,game:&GameId)->Vec<Value>{
    db.get_in::<Vec<Value>>(RECORDING_INDEX,&game.level_key()).unwrap_or_default()
        .into_iter().filter(|v|v.get("id").and_then(Value::as_str).is_some_and(|s|uuid::Uuid::parse_str(s).is_ok())).take(10000).collect()
}
pub fn refresh_recording_index(ctx:&Ctx,game:&GameId)->Result<usize,ReadError>{
    if ctx.game_running(game){return Err(ReadError::Integrity);}
    let mut paths=Vec::new();let mut data=Vec::new();
    recordings(ctx,game,&mut paths,&mut data)?;
    data.sort_by(|a,b|b.get("createdAt").and_then(Value::as_str).cmp(&a.get("createdAt").and_then(Value::as_str)));
    let count=data.len();
    ctx.db.put_in(RECORDING_INDEX,&game.level_key(),&data).map_err(|_|ReadError::Storage)?;
    Ok(count)
}
/// Re-resolve the selected UUID from the trusted local recording directories,
/// rather than executing an arbitrary path from the archive or index.
pub fn recording_path(ctx:&Ctx,game:&GameId,id:&str)->Result<PathBuf,ReadError>{
    if uuid::Uuid::parse_str(id).is_err(){return Err(ReadError::InvalidId);}
    let mut paths=Vec::new();let mut data=Vec::new();
    recordings(ctx,game,&mut paths,&mut data)?;
    let (path,_)=paths.into_iter().zip(data).find(|(_,v)|v.get("id").and_then(Value::as_str)==Some(id)).ok_or(ReadError::Missing)?;
    if !file(&path,&["mp4","webm"]){return Err(ReadError::InvalidEntry);}
    Ok(path)
}
fn collect_recordings(root:&Path,game:&GameId,paths:&mut Vec<PathBuf>,data:&mut Vec<Value>)->Result<(),ReadError>{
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
        if data.iter().any(|v|v.get("id").and_then(Value::as_str)==Some(id)){continue;}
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
            // The archive remains separate from the live Hydra watcher.
            for old in archived_achievements(&ctx.db,game){
                if !data.iter().any(|v|same_achievement(v,&old)){data.push(old);}
            }
        },
        "screenshots"=>{
            let owner=current_owner(ctx);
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
        "recordings"=>{
            recordings(ctx,game,&mut paths,&mut data)?;
            let mut index=data.clone();
            index.sort_by(|a,b|b.get("createdAt").and_then(Value::as_str).cmp(&a.get("createdAt").and_then(Value::as_str)));
            ctx.db.put_in(RECORDING_INDEX,&game.level_key(),&index).map_err(|_|ReadError::Storage)?;
        },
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

const ARCHIVED:&str="krysta-private-restored-achievements-v1";
fn current_owner(ctx:&Ctx)->Option<String>{
    if !ctx.api.is_logged_in(){return None;}
    ctx.db.get_value(keys::AUTH).and_then(|v|v.get("accessToken").and_then(Value::as_str).and_then(hydra_core::screenshots::user_id_from_token))
}
fn valid_achievement(v:&Value)->bool{
    v.get("name").and_then(Value::as_str).is_some_and(|s|!s.trim().is_empty()&&s.len()<=1024&&!s.chars().any(|c|c.is_control()))
        &&v.get("unlockTime").and_then(Value::as_i64).is_some_and(|t|t>=0)
        &&v.get("hardcoreUnlockTime").is_none_or(|t|t.as_i64().is_some_and(|t|t>=0))
}
fn same_achievement(a:&Value,b:&Value)->bool{
    match(a.get("name").and_then(Value::as_str),b.get("name").and_then(Value::as_str)){
        (Some(a),Some(b))=>a.eq_ignore_ascii_case(b),_=>false,
    }
}
pub fn archived_achievements(db:&Db,game:&GameId)->Vec<Value>{
    db.get_in::<Vec<Value>>(ARCHIVED,&game.level_key()).unwrap_or_default().into_iter().filter(valid_achievement).take(10000).collect()
}
fn merge_archive(db:&Db,game:&GameId,items:&[Value])->Result<usize,ReadError>{
    let mut merged=archived_achievements(db,game);
    let mut count=0;
    for item in items{
        if !valid_achievement(item){return Err(ReadError::InvalidEntry);}
        if !merged.iter().any(|v|same_achievement(v,item)){
            let mut entry=json!({"name":item["name"],"unlockTime":item["unlockTime"]});
            if let Some(t)=item.get("hardcoreUnlockTime"){entry["hardcoreUnlockTime"]=t.clone();}
            merged.push(entry);count+=1;
        }
    }
    if merged.len()>10000{return Err(ReadError::TooLarge);}
    db.put_in(ARCHIVED,&game.level_key(),&merged).map_err(|_|ReadError::Storage)?;
    Ok(count)
}
fn export_metadata(export:&Path,game:&GameId,category:&str)->Result<Vec<Value>,ReadError>{
    let path=export.join("metadata.json");
    let m=std::fs::symlink_metadata(&path).map_err(|_|ReadError::Storage)?;
    if !m.file_type().is_file()||m.len()>4*1024*1024{return Err(ReadError::InvalidManifest);}
    let mut b=Vec::new();
    std::fs::File::open(path).map_err(|_|ReadError::Storage)?.take(4*1024*1024+1).read_to_end(&mut b).map_err(|_|ReadError::Storage)?;
    if b.len()>4*1024*1024{return Err(ReadError::TooLarge);}
    let v:Value=serde_json::from_slice(&b).map_err(|_|ReadError::InvalidManifest)?;
    if v.get("version").and_then(Value::as_u64)!=Some(1)||v.get("gameKey").and_then(Value::as_str)!=Some(game.level_key().as_str())
        ||v.get("category").and_then(Value::as_str)!=Some(category){return Err(ReadError::InvalidManifest);}
    let items=v.get("items").and_then(Value::as_array).ok_or(ReadError::InvalidManifest)?;
    if items.len()>10000{return Err(ReadError::TooLarge);}
    Ok(items.clone())
}
fn source(export:&Path,name:&str,exts:&[&str])->Result<PathBuf,ReadError>{
    if name.is_empty()||name.len()>240||name=="."||name==".."||name.chars().any(|c|c.is_control()||"<>:\\/\"|?*".contains(c)){return Err(ReadError::InvalidEntry);}
    let mut matches=Vec::new();
    for entry in std::fs::read_dir(export).map_err(|_|ReadError::Storage)?{
        let entry=entry.map_err(|_|ReadError::Storage)?;
        let text=entry.file_name().to_string_lossy().into_owned();
        if let Some((prefix,tail))=text.split_once('-'){
            if prefix.len()==4&&prefix.bytes().all(|b|b.is_ascii_digit())&&tail==name&&file(&entry.path(),exts){matches.push(entry.path());}
        }
    }
    if matches.len()!=1{return Err(ReadError::Ambiguous);}
    Ok(matches.remove(0))
}
fn managed_dir(ctx:&Ctx,relative:&Path)->Result<PathBuf,ReadError>{
    let root=std::fs::canonicalize(&ctx.user_data).map_err(|_|ReadError::Storage)?;
    let dir=root.join(relative);
    std::fs::create_dir_all(&dir).map_err(|_|ReadError::Storage)?;
    let resolved=std::fs::canonicalize(&dir).map_err(|_|ReadError::Storage)?;
    if !resolved.starts_with(&root)||!std::fs::symlink_metadata(&dir).is_ok_and(|m|m.file_type().is_dir()){return Err(ReadError::InvalidEntry);}
    Ok(resolved)
}
fn hash_file(path:&Path)->Result<String,ReadError>{
    let before=std::fs::symlink_metadata(path).map_err(|_|ReadError::Storage)?;
    if !before.file_type().is_file()||before.len()>5*1024*1024*1024{return Err(ReadError::InvalidEntry);}
    let mut f=std::fs::File::open(path).map_err(|_|ReadError::Storage)?;
    let mut hash=Sha256::new();let mut b=vec![0u8;1024*1024];let mut len=0u64;
    loop{let n=f.read(&mut b).map_err(|_|ReadError::Storage)?;if n==0{break;}len+=n as u64;if len>before.len(){return Err(ReadError::Integrity);}hash.update(&b[..n]);}
    if len!=before.len(){return Err(ReadError::Integrity);}
    Ok(format!("{:x}",hash.finalize()))
}
/// Create a new managed file only; keep any conflicting local file.
fn copy_new(src:&Path,dest:&Path)->Result<bool,ReadError>{
    let expected=hash_file(src)?;
    match std::fs::symlink_metadata(dest){
        Ok(m) if m.file_type().is_file()=>return Ok(hash_file(dest)?==expected),
        Ok(_)=>return Err(ReadError::InvalidEntry),
        Err(e) if e.kind()==std::io::ErrorKind::NotFound=>{},
        Err(_)=>return Err(ReadError::Storage),
    }
    let mut output=std::fs::OpenOptions::new().create_new(true).write(true).open(dest).map_err(|_|ReadError::Storage)?;
    let result=(||{
        let mut input=std::fs::File::open(src).map_err(|_|ReadError::Storage)?;
        std::io::copy(&mut input,&mut output).map_err(|_|ReadError::Storage)?;
        output.sync_all().map_err(|_|ReadError::Storage)?;
        if hash_file(dest)?!=expected{return Err(ReadError::Integrity);}
        Ok(true)
    })();
    drop(output);
    if result.is_err(){let _=std::fs::remove_file(dest);}
    result
}
pub struct RestoredMedia{
    pub count:usize,
    pub screenshots:Vec<hydra_core::screenshots::LocalScreenshot>,
}
/// Called only after verified remote export. No remote original path is
/// used, and no existing local recording or artwork is overwritten.
pub fn apply_export(ctx:&Ctx,game:&GameId,category:&str,export:&Path,stopped:impl Fn()->bool)->Result<RestoredMedia,ReadError>{
    if !stopped()||ctx.game_running(game){return Err(ReadError::Integrity);}
    let items=export_metadata(export,game,category)?;
    let record=ctx.game(game).filter(|v|v.get("isDeleted").and_then(Value::as_bool)!=Some(true)).ok_or(ReadError::Missing)?;
    let title=record.get("title").and_then(Value::as_str).unwrap_or(&game.object_id).to_owned();
    let mut result=RestoredMedia{count:0,screenshots:Vec::new()};
    if category=="achievements"{result.count=merge_archive(&ctx.db,game,&items)?;return Ok(result);}
    let relative=if category=="recordings"{PathBuf::from("recordings")}else{PathBuf::from("krysta-restored-media").join(cloud_key(game,category))};
    let dir=managed_dir(ctx,&relative)?;
    for item in items{
        if !stopped()||ctx.game_running(game){return Err(ReadError::Integrity);}
        match category{
            "screenshots"=>{
                let name=item.get("filename").and_then(Value::as_str).ok_or(ReadError::InvalidEntry)?;
                let src=source(export,name,&["png","jpg","jpeg","webp"])?;
                let id=item.get("clientId").and_then(Value::as_str).and_then(|s|uuid::Uuid::parse_str(s).ok()).ok_or(ReadError::InvalidEntry)?.to_string();
                if ctx.db.get_in::<Value>(keys::SCREENSHOTS,&id).is_some(){continue;}
                let ext=src.extension().and_then(|s|s.to_str()).ok_or(ReadError::InvalidEntry)?.to_ascii_lowercase();
                let dest=dir.join(format!("{id}.{ext}"));
                if !copy_new(&src,&dest)?{continue;}
                let width=item.get("width").and_then(Value::as_u64).filter(|v|*v>0&&*v<=32768).ok_or(ReadError::InvalidEntry)? as u32;
                let height=item.get("height").and_then(Value::as_u64).filter(|v|*v>0&&*v<=32768).ok_or(ReadError::InvalidEntry)? as u32;
                result.screenshots.push(hydra_core::screenshots::LocalScreenshot{
                    client_id:id,owner_id:current_owner(ctx),shop:game.shop.clone(),object_id:Some(game.object_id.clone()),
                    game_title:title.clone(),path:dest.to_string_lossy().into_owned(),width,height,
                    captured_at:item.get("capturedAt").and_then(Value::as_i64).unwrap_or(0),
                    state:"local".into(),visibility:"PRIVATE".into(),comments_enabled:Some(false),..Default::default()
                });
            },
            "recordings"=>{
                let id=item.get("id").and_then(Value::as_str).and_then(|s|uuid::Uuid::parse_str(s).ok()).ok_or(ReadError::InvalidEntry)?.to_string();
                let format=item.get("format").and_then(Value::as_str).filter(|s|matches!(*s,"mp4"|"webm")).ok_or(ReadError::InvalidEntry)?;
                let sidecar=dir.join(format!("{id}.json"));
                if std::fs::symlink_metadata(&sidecar).is_ok(){continue;}
                let filename=format!("{id}.{format}");
                let src=source(export,&filename,&["mp4","webm"])?;
                let dest=dir.join(filename);
                if !copy_new(&src,&dest)?{continue;}
                let value=json!({"id":id,"game":title,"gameKey":game.level_key(),"format":format,"createdAt":item.get("createdAt"),"duration":item.get("duration"),"audio":item.get("audio"),"achievement":item.get("achievement"),"size":std::fs::metadata(&dest).map_err(|_|ReadError::Storage)?.len()});
                let bytes=serde_json::to_vec(&value).map_err(|_|ReadError::InvalidEntry)?;
                let mut out=std::fs::OpenOptions::new().write(true).create_new(true).open(&sidecar).map_err(|_|ReadError::Storage)?;
                if out.write_all(&bytes).and_then(|_|out.sync_all()).is_err(){drop(out);let _=std::fs::remove_file(&sidecar);return Err(ReadError::Storage);}
                result.count+=1;
            },
            "artwork"=>{
                let kind=item.get("kind").and_then(Value::as_str).filter(|s|matches!(*s,"logo"|"hero"|"grid"|"icon")).ok_or(ReadError::InvalidEntry)?;
                let (field,original)=hydra_core::artwork::manual_fields(kind);
                if record.get(field).and_then(Value::as_str).is_some_and(|s|!s.is_empty()){continue;}
                let src=source(export,item.get("filename").and_then(Value::as_str).ok_or(ReadError::InvalidEntry)?,&["jpg","jpeg","png","webp","ico","gif","mp4","webm"])?;
                let ext=src.extension().and_then(|s|s.to_str()).ok_or(ReadError::InvalidEntry)?.to_ascii_lowercase();
                let dest=dir.join(format!("{kind}-{}.{ext}",hash_file(&src)?));
                if !copy_new(&src,&dest)?{continue;}
                let mut applied=false;
                hydra_core::library_actions::update_game_record(&ctx.db,&game.level_key(),|g|{
                    if g.get(field).and_then(Value::as_str).is_none_or(str::is_empty){
                        g.insert(field.into(),json!(format!("local:{}",dest.to_string_lossy())));
                        g.insert(original.into(),json!(dest.to_string_lossy()));
                        applied=true;
                    }
                }).map_err(|_|ReadError::Storage)?;
                if applied{result.count+=1;}
            },
            _=>return Err(ReadError::InvalidEntry),
        }
    }
    if category=="recordings"{refresh_recording_index(ctx,game)?;}
    Ok(result)
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn existing_file_is_never_replaced(){
        let root=std::env::temp_dir().join(format!("krysta-restore-test-{}",uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let a=root.join("a.mp4");let b=root.join("b.mp4");
        std::fs::write(&a,b"remote").unwrap();
        std::fs::write(&b,b"local").unwrap();
        assert!(!copy_new(&a,&b).unwrap());
        assert_eq!(std::fs::read(&b).unwrap(),b"local");
        let fresh=root.join("fresh.mp4");
        assert!(copy_new(&a,&fresh).unwrap());
        assert!(copy_new(&a,&fresh).unwrap());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]fn export_matches_exact_game_and_category(){
        let root=std::env::temp_dir().join(format!("krysta-export-test-{}",uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let game=GameId::new("steam","1");
        std::fs::write(root.join("metadata.json"),br#"{"version":1,"gameKey":"steam:1","category":"achievements","items":[]}"#).unwrap();
        assert!(export_metadata(&root,&game,"achievements").is_ok());
        assert!(export_metadata(&root,&GameId::new("steam","2"),"achievements").is_err());
        assert!(export_metadata(&root,&game,"recordings").is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]fn separate_namespaces(){
        let a=GameId::new("steam","1");
        let b=GameId::new("steam","2");
        assert_ne!(cloud_key(&a,"recordings"),cloud_key(&a,"screenshots"));
        assert_ne!(cloud_key(&a,"recordings"),cloud_key(&b,"recordings"));
    }
}
