//! Independent, opt-in folder backup for Krysta. Never restores or deletes
//! user saves, never changes Hydra subscription checks. Existing 1.0.76
//! snapshots remain untouched.
use crate::{ctx::Ctx, model::GameId};
use hydra_db::Db;
use serde::{Deserialize,Serialize};
use sha2::{Digest,Sha256};
use std::{collections::{BTreeMap,HashSet},fs,io::{Read,Write},path::{Path,PathBuf},sync::Mutex};
const ROOT:&str="krysta-folder-cloud-root-v1";
const GAMES:&str="krysta-folder-cloud-games-v1";
const STATUS:&str="krysta-folder-cloud-status-v1";
const MAX_FILES:usize=10000;
const MAX_BYTES:u64=32*1024*1024*1024;
static LOCK:Mutex<()>=Mutex::new(());
#[derive(Clone,Debug,Default,Serialize,Deserialize)]
pub struct Settings { pub enabled:bool, pub manual:Option<PathBuf> }
pub fn root(db:&Db)->Option<PathBuf>{db.get(ROOT)}
pub fn set_root(db:&Db,path:Option<PathBuf>)->Result<(),String>{
    let _guard=LOCK.lock().map_err(|_|"Storage busy")?;
    match path {
        Some(path)=>{let path=directory(&path)?;if broad(&path){return Err("Choose a dedicated storage folder".into());}db.put(ROOT,&path).map_err(|e|e.to_string())}
        None=>db.delete(ROOT).map_err(|e|e.to_string()),
    }
}
pub fn settings(db:&Db,id:&GameId)->Settings{db.get_in(GAMES,&id.level_key()).unwrap_or_default()}
pub fn enabled(db:&Db,id:&GameId)->bool{root(db).is_some()&&settings(db,id).enabled}
pub fn set_settings(db:&Db,id:&GameId,value:Settings)->Result<(),String>{
    let _guard=LOCK.lock().map_err(|_|"Storage busy")?;
    if let Some(path)=&value.manual {let path=directory(path)?;if broad(&path){return Err("Choose a specific save directory".into());}}
    db.put_in(GAMES,&id.level_key(),&value).map_err(|e|e.to_string())
}
pub fn status(db:&Db,id:&GameId)->String{db.get_in(STATUS,&id.level_key()).unwrap_or_else(||"pending".into())}
pub fn set_status(db:&Db,id:&GameId,value:&str){let _=db.put_in(STATUS,&id.level_key(),&value);}
fn directory(p:&Path)->Result<PathBuf,String>{
    let m=fs::symlink_metadata(p).map_err(|e|e.to_string())?;
    if !m.is_dir()||m.file_type().is_symlink(){return Err("Unsafe directory".into());}
    p.canonicalize().map_err(|e|e.to_string())
}
fn broad(p:&Path)->bool{
    if p.parent().is_none(){return true;}
    ["USERPROFILE","HOME","APPDATA","LOCALAPPDATA","ProgramData","SystemRoot","ProgramFiles","ProgramFiles(x86)"]
        .iter().filter_map(|k|std::env::var_os(k)).filter_map(|s|PathBuf::from(s).canonicalize().ok()).any(|x|x==p)
}
fn overlap(a:&Path,b:&Path)->bool{a.starts_with(b)||b.starts_with(a)}
fn hash(s:&str)->String{format!("{:x}",Sha256::digest(s.as_bytes()))}
fn valid_relative(s:&str)->bool{
    !s.is_empty()&&!s.contains('\\')&&!s.contains(':')&&!s.chars().any(char::is_control)
        &&s.split('/').all(|c|!c.is_empty()&&c!="."&&c!="..")
}
#[derive(Clone,Debug,Serialize,Deserialize,PartialEq,Eq)]
struct File { key:String, size:u64, sha256:String }
#[derive(Clone,Debug,Serialize,Deserialize)]
struct Manifest { format:u32, game:String, digest:String, files:Vec<File> }
struct Input { key:String,path:PathBuf }
fn walk(base:&Path,dir:&Path,out:&mut Vec<Input>,depth:usize)->Result<(),String>{
    if depth>20{return Err("Save tree too deep".into());}
    for e in fs::read_dir(dir).map_err(|e|e.to_string())? {
        let e=e.map_err(|e|e.to_string())?;
        let p=e.path();let t=e.file_type().map_err(|e|e.to_string())?;
        if t.is_symlink(){return Err("Linked save path".into());}
        if t.is_dir(){walk(base,&p,out,depth+1)?;}
        else if t.is_file(){
            let rel=p.strip_prefix(base).map_err(|_|"Invalid save path")?.to_str().ok_or("Non-UTF8 path")?.replace('\\',"/");
            if !valid_relative(&rel){return Err("Invalid save name".into());}
            out.push(Input{key:format!("manual/{rel}"),path:p});
            if out.len()>MAX_FILES{return Err("Too many saves".into());}
        }
    }
    Ok(())
}
fn inputs(ctx:&Ctx,id:&GameId,settings:&Settings,root:&Path)->Result<Vec<Input>,String>{
    let mut out=Vec::new();
    if let Some(path)=&settings.manual {
        let base=directory(path)?;
        if broad(&base)||overlap(&base,root){return Err("Unsafe or overlapping save folder".into());}
        walk(&base,&base,&mut out,0)?;
    }else{
        let files=crate::save_files::local_save_files(ctx,id).map_err(|e|e.to_string())?;
        for f in files{
            let relative=f.relative_path.replace('\\',"/");
            if !valid_relative(&relative){return Err("Invalid discovered save name".into());}
            let variant=hash(&format!("{}:{}",f.raw_path,f.store_user_id.unwrap_or_default()));
            out.push(Input{key:format!("auto/{variant}/{relative}"),path:f.absolute_path});
            if out.len()>MAX_FILES{return Err("Too many saves".into());}
        }
    }
    out.sort_by(|a,b|a.key.cmp(&b.key));
    let mut names=HashSet::new();
    if out.iter().any(|f|!names.insert(f.key.to_lowercase())){return Err("Ambiguous save names".into());}
    if out.is_empty(){return Err("No save files detected".into());}
    for f in &out {
        let m=fs::symlink_metadata(&f.path).map_err(|e|e.to_string())?;
        if !m.is_file()||m.file_type().is_symlink(){return Err("Unsafe source".into());}
        let real=f.path.canonicalize().map_err(|e|e.to_string())?;
        if real.starts_with(root){return Err("Source inside backup store".into());}
    }
    Ok(out)
}
fn copy_hash(src:&Path,dst:Option<&Path>,remaining:u64,paused:&dyn Fn()->bool)->Result<(u64,String),String>{
    let before=fs::symlink_metadata(src).map_err(|e|e.to_string())?;
    if !before.is_file()||before.file_type().is_symlink()||before.len()>remaining{return Err("Invalid or oversized save".into());}
    let mut input=fs::File::open(src).map_err(|e|e.to_string())?;
    let mut output=match dst{Some(p)=>Some(fs::OpenOptions::new().write(true).create_new(true).open(p).map_err(|e|e.to_string())?),None=>None};
    let mut h=Sha256::new();let mut size=0u64;let mut buf=[0u8;65536];
    loop{
        if paused(){return Err("Sync paused".into());}
        let n=input.read(&mut buf).map_err(|e|e.to_string())?;
        if n==0{break;}
        size+=n as u64;if size>remaining{return Err("Save size limit".into());}
        h.update(&buf[..n]);if let Some(f)=output.as_mut(){f.write_all(&buf[..n]).map_err(|e|e.to_string())?;}
    }
    let after=fs::symlink_metadata(src).map_err(|e|e.to_string())?;
    if !after.is_file()||after.len()!=before.len()||size!=after.len()||after.modified().ok()!=before.modified().ok(){return Err("Save changed during backup".into());}
    if let Some(f)=output{f.sync_all().map_err(|e|e.to_string())?;}
    Ok((size,format!("{:x}",h.finalize())))
}
fn child_dir(parent:&Path,name:&str)->Result<PathBuf,String>{
    let p=parent.join(name);
    if !p.exists(){match fs::create_dir(&p){Ok(())=>{},Err(e) if e.kind()==std::io::ErrorKind::AlreadyExists=>{},Err(e)=>return Err(e.to_string())}}
    let real=directory(&p)?;
    if real.parent()!=Some(parent){return Err("Unsafe storage path".into());}Ok(real)
}
fn verify(existing:&Path,manifest:&Manifest,paused:&dyn Fn()->bool)->Result<(),String>{
    let existing=directory(existing)?;
    let meta=existing.join("manifest.json");
    let m=fs::symlink_metadata(&meta).map_err(|e|e.to_string())?;
    if !m.is_file()||m.len()>16*1024*1024{return Err("Invalid existing manifest".into());}
    let remote:Manifest=serde_json::from_slice(&fs::read(meta).map_err(|e|e.to_string())?).map_err(|_|"Invalid existing manifest")?;
    if remote.format!=1||remote.game!=manifest.game||remote.digest!=manifest.digest||remote.files!=manifest.files{return Err("Existing snapshot differs".into());}
    for f in &manifest.files{
        let p=existing.join(hash(&f.key));
        let (size,digest)=copy_hash(&p,None,f.size,paused)?;
        if size!=f.size||digest!=f.sha256{return Err("Existing snapshot incomplete".into());}
    }Ok(())
}
pub fn backup(ctx:&Ctx,id:&GameId,paused:&dyn Fn()->bool)->Result<&'static str,String>{
    let Ok(_guard)=LOCK.try_lock() else{return Ok("busy");};
    if paused()||ctx.game_running(id){return Ok("busy");}
    if !enabled(&ctx.db,id){return Ok("pending");}
    let root=directory(&root(&ctx.db).ok_or("No storage folder")?)?;
    let config=settings(&ctx.db,id);
    let game=ctx.cloud_save_game(id).ok_or("Game missing")?;
    if game.get("isDeleted").and_then(serde_json::Value::as_bool)==Some(true){return Err("Game removed".into());}
    let inputs=inputs(ctx,id,&config,&root)?;
    let mut files=Vec::new();let mut total=0;
    for input in &inputs{
        let (size,sha256)=copy_hash(&input.path,None,MAX_BYTES-total,paused)?;total+=size;
        files.push(File{key:input.key.clone(),size,sha256});
    }
    let bytes=serde_json::to_string(&files).map_err(|e|e.to_string())?;
    let digest=hash(&bytes);
    let store=child_dir(&root,"Krysta Cloud 1.0.77")?;
    let game_dir=child_dir(&store,&hash(&id.level_key()))?;
    let dest=game_dir.join(&digest);
    let manifest=Manifest{format:1,game:id.level_key(),digest:digest.clone(),files};
    if dest.exists(){verify(&dest,&manifest,paused)?;return Ok("unchanged");}
    // Separate immutable versions: never overwrite remote data or assume a
    // synced folder is the authoritative latest version.
    let different=fs::read_dir(&game_dir).map_err(|e|e.to_string())?.filter_map(Result::ok)
        .any(|e|{let s=e.file_name().to_string_lossy().into_owned();s.len()==64&&s.bytes().all(|b|b.is_ascii_hexdigit())});
    let stage=game_dir.join(format!(".stage-{}",uuid::Uuid::new_v4()));
    fs::create_dir(&stage).map_err(|e|e.to_string())?;
    let result=(||{
        for (input,f) in inputs.iter().zip(&manifest.files){
            let (size,digest)=copy_hash(&input.path,Some(&stage.join(hash(&f.key))),f.size,paused)?;
            if size!=f.size||digest!=f.sha256{return Err("Save changed during copy".into());}
        }
        let mut m=fs::OpenOptions::new().create_new(true).write(true).open(stage.join("manifest.json")).map_err(|e|e.to_string())?;
        serde_json::to_writer(&mut m,&manifest).map_err(|e|e.to_string())?;
        m.sync_all().map_err(|e|e.to_string())?;
        if paused()||ctx.game_running(id){return Err("Sync paused".into());}
        match fs::rename(&stage,&dest){Ok(())=>Ok(()),Err(_) if dest.exists()=>verify(&dest,&manifest,paused),Err(e)=>Err(e.to_string())}
    })();
    if stage.exists(){let _=fs::remove_dir_all(&stage);}
    result?;
    Ok(if different{"conflict"}else{"saved"})
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn safe_relative_names(){assert!(valid_relative("slot/save.dat"));for s in ["../save","/save","C:/save","slot//save","slot\\save"]{assert!(!valid_relative(s));}}
    #[test]fn hash_stable(){assert_eq!(hash("a").len(),64);assert_ne!(hash("a"),hash("b"));}
}
