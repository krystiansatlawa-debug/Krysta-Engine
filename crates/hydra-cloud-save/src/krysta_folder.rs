//! Independent, opt-in folder backup for Krysta. Recovery never overwrites
//! a nonempty save folder. Existing 1.0.76 snapshots remain untouched.
use crate::{ctx::Ctx, model::GameId};
use hydra_db::Db;
use serde::{Deserialize,Serialize};
use sha2::{Digest,Sha256};
use std::{collections::{BTreeMap,HashSet},fs,io::{Read,Write},path::{Path,PathBuf},sync::Mutex};
const ROOT:&str="krysta-folder-cloud-root-v1";
const GAMES:&str="krysta-folder-cloud-games-v1";
const STATUS:&str="krysta-folder-cloud-status-v1";
const HEAD:&str="krysta-folder-cloud-head-v1";
const MAX_FILES:usize=10000;
const MAX_BYTES:u64=32*1024*1024*1024;
static LOCK:Mutex<()>=Mutex::new(());
#[derive(Clone,Debug,Default,Serialize,Deserialize)]
pub struct Settings { pub enabled:bool, pub manual:Option<PathBuf> }
pub fn root(db:&Db)->Option<PathBuf>{db.get(ROOT)}
pub fn set_root(db:&Db,path:Option<PathBuf>)->Result<(),String>{
    let _guard=LOCK.lock().map_err(|_|"Storage busy")?;
    if db.get::<transport::Config>(transport::KEY).is_some(){return Err("Disconnect remote provider first".into());}
    match path {
        Some(path)=>{let path=directory(&path)?;if broad(&path){return Err("Choose a dedicated storage folder".into());}db.put(ROOT,&path).map_err(|e|e.to_string())}
        None=>db.delete(ROOT).map_err(|e|e.to_string()),
    }
}
pub fn settings(db:&Db,id:&GameId)->Settings{
    db.get_in(GAMES,&id.level_key()).unwrap_or_else(|| Settings{
        enabled:false,
        manual:db.get_in::<String>("krysta-custom-save-folders-v1",&id.level_key())
            .map(PathBuf::from).filter(|p|directory(p).is_ok_and(|p|!broad(&p))),
    })
}
pub fn enabled(db:&Db,id:&GameId)->bool{root(db).is_some()&&settings(db,id).enabled}
pub fn set_settings(db:&Db,id:&GameId,value:Settings)->Result<(),String>{
    let _guard=LOCK.lock().map_err(|_|"Storage busy")?;
    if let Some(path)=&value.manual {let path=directory(path)?;if broad(&path){return Err("Choose a specific save directory".into());}}
    db.put_in(GAMES,&id.level_key(),&value).map_err(|e|e.to_string())
}
pub fn status(db:&Db,id:&GameId)->String{db.get_in(STATUS,&id.level_key()).unwrap_or_else(||"pending".into())}
pub fn set_status(db:&Db,id:&GameId,value:&str){let _=db.put_in(STATUS,&id.level_key(),&value);}
fn linked(meta:&fs::Metadata)->bool{
    if meta.file_type().is_symlink(){return true;}
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Includes directory junctions and other reparse points. Refuse
        // them rather than allowing traversal into another storage tree.
        if meta.file_attributes()&0x400!=0{return true;}
    }
    false
}
fn directory(p:&Path)->Result<PathBuf,String>{
    let m=fs::symlink_metadata(p).map_err(|e|e.to_string())?;
    if !m.is_dir()||linked(&m){return Err("Unsafe directory".into());}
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
    !s.is_empty()&&s.len()<=4096&&!s.contains('\\')&&!s.contains(':')&&!s.chars().any(char::is_control)
        &&s.split('/').all(|c|!c.is_empty()&&c!="."&&c!=".."&&!c.ends_with(['.',' '])
            &&!c.contains(['<','>','"','|','?','*'])
            && !matches!(c.split('.').next().unwrap_or("").to_ascii_uppercase().as_str(),
                "CON"|"PRN"|"AUX"|"NUL"|"COM1"|"COM2"|"COM3"|"COM4"|"COM5"|"COM6"|"COM7"|"COM8"|"COM9"|"LPT1"|"LPT2"|"LPT3"|"LPT4"|"LPT5"|"LPT6"|"LPT7"|"LPT8"|"LPT9"))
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
        let p=e.path();let meta=fs::symlink_metadata(&p).map_err(|e|e.to_string())?;
        if linked(&meta){return Err("Linked save path".into());}
        let t=meta.file_type();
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
fn paused_discovery(ctx:&Ctx,id:&GameId)->bool{ctx.game_running(id)}
fn inputs(ctx:&Ctx,id:&GameId,settings:&Settings,root:&Path)->Result<Vec<Input>,String>{
    let mut out=Vec::new();
    if let Some(path)=&settings.manual {
        let base=directory(path)?;
        if broad(&base)||overlap(&base,root)||ctx.user_data.canonicalize().is_ok_and(|p|overlap(&base,&p)){return Err("Unsafe or overlapping save folder".into());}
        walk(&base,&base,&mut out,0)?;
    }else{
        // Use the native rules first; union official Ludusavi metadata using
        // a separate cache so the two manifests cannot replace one another.
        let mut files=crate::save_files::local_save_files(ctx,id).map_err(|e|e.to_string())?;
        if matches!(id.shop.as_str(),"steam"|"epic"|"custom") && !paused_discovery(ctx,id) {
            let cache=ctx.user_data.join("krysta-ludusavi-official");
            let extra=crate::save_files::local_save_files_with_source(ctx,id,
                Some("https://raw.githubusercontent.com/mtkennerly/ludusavi-manifest/refs/heads/data/data/manifest.yaml".into()),&cache).map_err(|e|e.to_string())?;
            files.extend(extra);
        }
        if matches!(id.shop.as_str(),"steam"|"epic"|"custom") && !paused_discovery(ctx,id) {
            let cache=ctx.user_data.join("krysta-ludusavi-secondary");
            let extra=crate::save_files::local_save_files_with_source(ctx,id,
                Some("https://raw.githubusercontent.com/DogancanYr/ludusavi-piracy-manifest/main/Piracy-manifest.yaml".into()),&cache).map_err(|e|e.to_string())?;
            files.extend(extra);
        }
        let mut paths=HashSet::new();
        for f in files{
            let real=f.absolute_path.canonicalize().map_err(|e|e.to_string())?;
            if !paths.insert(real) {continue;}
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
        if !m.is_file()||linked(&m){return Err("Unsafe source".into());}
        let real=f.path.canonicalize().map_err(|e|e.to_string())?;
        if real.starts_with(root){return Err("Source inside backup store".into());}
    }
    Ok(out)
}
fn copy_hash(src:&Path,dst:Option<&Path>,remaining:u64,paused:&dyn Fn()->bool)->Result<(u64,String),String>{
    let before=fs::symlink_metadata(src).map_err(|e|e.to_string())?;
    if !before.is_file()||linked(&before)||before.len()>remaining{return Err("Invalid or oversized save".into());}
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
    if !after.is_file()||linked(&after)||after.len()!=before.len()||size!=after.len()||after.modified().ok()!=before.modified().ok(){return Err("Save changed during backup".into());}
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
    if broad(&root)||ctx.user_data.canonicalize().is_ok_and(|p|overlap(&root,&p)){return Err("Choose a dedicated storage folder outside Krysta user data".into());}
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
    let anchor_key=hash(&format!("{}:{}",root.to_string_lossy(),id.level_key()));
    let mut known:Vec<String>=ctx.db.get_in(HEAD,&anchor_key).unwrap_or_else(||ctx.db.get_in::<String>(HEAD,&anchor_key).into_iter().collect());
    if dest.exists(){
        verify(&dest,&manifest,paused)?;
        if !known.contains(&digest){known.push(digest.clone());}
        if known.len()>10000{known.remove(0);}
        ctx.db.put_in(HEAD,&anchor_key,&known).map_err(|e|e.to_string())?;
        return Ok("unchanged");
    }
    // A previous local head is not necessarily a remote head. Preserve all
    // versions; only signal a conflict for a snapshot not seen by this PC.
    let mut different=false;
    for entry in fs::read_dir(&game_dir).map_err(|e|e.to_string())?{
        let name=entry.map_err(|e|e.to_string())?.file_name().to_string_lossy().into_owned();
        if valid_digest(&name)&&!known.contains(&name){different=true;}
    }
    let stage=game_dir.join(format!(".stage-{}",uuid::Uuid::new_v4()));
    fs::create_dir(&stage).map_err(|e|e.to_string())?;
    let result:Result<(),String>=(||{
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
    if !known.contains(&digest){known.push(digest.clone());}
        if known.len()>10000{known.remove(0);}
        ctx.db.put_in(HEAD,&anchor_key,&known).map_err(|e|e.to_string())?;
    Ok(if different{"conflict"}else{"saved"})
}

fn valid_digest(s:&str)->bool{s.len()==64&&s.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b))}
fn read_manifest(path:&Path,id:&GameId)->Result<Manifest,String>{
    let path=directory(path)?;
    let name=path.file_name().and_then(|s|s.to_str()).ok_or("Invalid snapshot name")?;
    if !valid_digest(name){return Err("Invalid snapshot ID".into());}
    let p=path.join("manifest.json");
    let m=fs::symlink_metadata(&p).map_err(|e|e.to_string())?;
    if !m.is_file()||m.len()>16*1024*1024{return Err("Invalid manifest".into());}
    let mut bytes=Vec::new();
    fs::File::open(p).map_err(|e|e.to_string())?.take(16*1024*1024+1).read_to_end(&mut bytes).map_err(|e|e.to_string())?;
    if bytes.len()>16*1024*1024{return Err("Oversized manifest".into());}
    let data:Manifest=serde_json::from_slice(&bytes).map_err(|_|"Invalid manifest")?;
    if data.format!=1||data.game!=id.level_key()||data.digest!=name||data.files.is_empty()||data.files.len()>MAX_FILES{return Err("Wrong snapshot".into());}
    let mut names=HashSet::new();let mut total=0u64;
    for f in &data.files{
        if !valid_relative(&f.key)||!valid_digest(&f.sha256)||!names.insert(f.key.to_lowercase()){return Err("Invalid file entry".into());}
        total=total.checked_add(f.size).filter(|n|*n<=MAX_BYTES).ok_or("Snapshot too large")?;
    }
    if hash(&serde_json::to_string(&data.files).map_err(|e|e.to_string())?)!=data.digest{return Err("Manifest digest mismatch".into());}
    Ok(data)
}
fn existing_game_dir(db:&Db,id:&GameId)->Result<PathBuf,String>{
    let root=directory(&root(db).ok_or("No storage folder")?)?;
    let store=directory(&root.join("Krysta Cloud 1.0.77"))?;
    if store.parent()!=Some(root.as_path()){return Err("Unsafe store".into());}
    let game=directory(&store.join(hash(&id.level_key())))?;
    if game.parent()!=Some(store.as_path()){return Err("Unsafe game storage".into());}
    Ok(game)
}
pub fn snapshot_directory(db:&Db,id:&GameId)->Option<PathBuf>{existing_game_dir(db,id).ok()}
/// Reconstruct only into a verified empty, explicitly configured directory.
/// No overwrites; if a copy fails, the original directory stays untouched.
/// Return true only for absent destinations with existing safe parents,
/// or real, empty directories. Treat all other I/O errors as failures.
fn empty_restore_target(base:&Path)->Result<bool,String>{
    let parent=base.parent().ok_or("Missing restore parent")?;
    if directory(parent)?!=parent{return Ok(false);}
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Reject direct directory junctions at the destination boundary.
        for path in [parent,base]{
            match fs::symlink_metadata(path){
                Ok(meta) if meta.file_attributes()&0x400!=0=>return Ok(false),
                Ok(_)=>{},
                Err(e) if path==base&&e.kind()==std::io::ErrorKind::NotFound=>{},
                Err(e)=>return Err(e.to_string()),
            }
        }
    }
    match fs::symlink_metadata(base){
        Ok(_)=>Ok(directory(base)?==base&&fs::read_dir(base).map_err(|e|e.to_string())?.next().is_none()),
        Err(e) if e.kind()==std::io::ErrorKind::NotFound=>Ok(true),
        Err(e)=>Err(e.to_string()),
    }
}
/// Stage every directory before publishing any file. The final publication
/// uses create-new hard links, never replacement of a local file or folder.
/// Multiple directory commits cannot be made atomic across volumes. On
/// interruption preserve already published files; never delete live saves.
fn restore_grouped(bindings:&[(PathBuf,String)],source:&Path,manifest:&Manifest,paused:&dyn Fn()->bool)->Result<(),String>{
    let mut stages=Vec::<(PathBuf,PathBuf,String)>::new();
    let result:Result<(),String>=(||{
        for (base,prefix) in bindings{
            if paused()||!empty_restore_target(base)?{return Err("Restore target is no longer empty".into());}
            let parent=base.parent().ok_or("Missing restore parent")?;
            let stage=parent.join(format!(".krysta-restore-{}",uuid::Uuid::new_v4()));
            fs::create_dir(&stage).map_err(|e|e.to_string())?;
            stages.push((base.clone(),stage.clone(),prefix.clone()));
            for file in manifest.files.iter().filter(|f|f.key.starts_with(prefix)){
                let rel=file.key.strip_prefix(prefix).ok_or("Invalid restore prefix")?;
                if !valid_relative(rel){return Err("Unsafe relative path".into());}
                let dst=stage.join(rel);
                fs::create_dir_all(dst.parent().ok_or("Invalid destination")?).map_err(|e|e.to_string())?;
                let (size,digest)=copy_hash(&source.join(hash(&file.key)),Some(&dst),file.size,paused)?;
                if size!=file.size||digest!=file.sha256{return Err("Snapshot integrity failure".into());}
            }
        }
        // Recheck every target after all checksums have been verified.
        for (base,_,_) in &stages{
            if paused()||!empty_restore_target(base)?{return Err("Restore cancelled: local state changed".into());}
        }
        for (base,stage,prefix) in &stages{
            if paused()||!empty_restore_target(base)?{return Err("Restore cancelled: local state changed".into());}
            if !base.exists(){fs::create_dir(base).map_err(|e|e.to_string())?;}
            if directory(base)?!=*base{return Err("Unsafe restore directory".into());}
            for file in manifest.files.iter().filter(|f|f.key.starts_with(prefix)){
                if paused(){return Err("Restore interrupted; already restored files preserved".into());}
                let rel=file.key.strip_prefix(prefix).ok_or("Invalid restore prefix")?;
                let mut components=rel.split('/').peekable();
                let mut parent=base.clone();
                while let Some(part)=components.next(){
                    if components.peek().is_none(){
                        let dest=parent.join(part);
                        // hard_link fails if the destination already exists,
                        // even if another program created it after validation.
                        fs::hard_link(stage.join(rel),dest).map_err(|e|format!("Non-overwriting restore failed: {e}"))?;
                    }else{
                        parent=child_dir(&parent,part)?;
                    }
                }
            }
        }
        Ok(())
    })();
    for (_,stage,_) in stages{let _=fs::remove_dir_all(stage);}
    result
}
/// Only a single available snapshot is unambiguous. Never choose by a
/// cloud client's file timestamp. Never restore over any local save.
pub fn restore_before_launch(ctx:&Ctx,id:&GameId,paused:&dyn Fn()->bool)->Result<bool,String>{
    let Ok(_guard)=LOCK.try_lock() else{return Ok(false);};
    if paused()||!enabled(&ctx.db,id)||ctx.game_running(id){return Ok(false);}
    let config=settings(&ctx.db,id);
    let root=directory(&root(&ctx.db).ok_or("No storage folder")?)?;
    if broad(&root)||ctx.user_data.canonicalize().is_ok_and(|p|overlap(&root,&p)){return Err("Choose a dedicated storage folder outside Krysta user data".into());}
    let Ok(game)=existing_game_dir(&ctx.db,id) else{return Ok(false);};
    // A failed directory enumeration must not masquerade as a unique snapshot.
    let mut snapshots=Vec::new();
    for entry in fs::read_dir(&game).map_err(|e|e.to_string())?{
        let entry=entry.map_err(|e|e.to_string())?;
        if valid_digest(&entry.file_name().to_string_lossy()){
            snapshots.push(entry);
            if snapshots.len()>1{return Ok(false);}
        }
    }
    if snapshots.len()!=1{return Ok(false);}
    let path=directory(&snapshots[0].path())?;
    if path.parent()!=Some(game.as_path()){return Err("Unsafe snapshot".into());}
    let manifest=read_manifest(&path,id)?;
    let bindings=if let Some(base)=config.manual{
        if manifest.files.iter().any(|f|!f.key.strip_prefix("manual/").is_some_and(valid_relative)){return Ok(false);}
        vec![(directory(&base)?,"manual/".to_owned())]
    }else{
        let Some(bindings)=automatic_restore_bindings(ctx,id,&manifest,paused)?else{return Ok(false);};
        bindings
    };
    for (index,(base,_)) in bindings.iter().enumerate(){
        if broad(base)||overlap(base,&root)||ctx.user_data.canonicalize().is_ok_and(|p|overlap(base,&p))
            ||bindings[..index].iter().any(|(other,_)|overlap(base,other))
            ||!empty_restore_target(base)?{return Ok(false);}
    }
    if paused()||ctx.game_running(id){return Ok(false);}
    let interrupted=||paused()||ctx.game_running(id);
    restore_grouped(&bindings,&path,&manifest,&interrupted)?;
    Ok(true)
}

fn restore_variants(files:&[File])->Option<HashSet<String>>{
    let mut variants=HashSet::new();
    for file in files{
        let (variant,relative)=file.key.strip_prefix("auto/")?.split_once('/')?;
        if !valid_digest(variant)||!valid_relative(relative){return None;}
        variants.insert(variant.to_owned());
        if variants.len()>64{return None;}
    }
    (!variants.is_empty()).then_some(variants)
}
/// The scanner records paths relative to its scan root for wildcard rules.
/// Use that very same root, not a guessed wildcard expansion, and require
/// every file in the snapshot to match the currently approved rule.
fn restore_rule_root(rule:&crate::cloud_save::path_resolution::ResolvedCloudSaveRule,
    variant:&str,files:&[File])->Option<PathBuf>{
    use crate::cloud_save::path_resolution::target_matches_rule;
    if !rule.unresolved_tokens.is_empty()||rule.resolved_paths.len()!=1{return None;}
    let candidate=&rule.resolved_paths[0];
    let wildcard=candidate.path.contains(['*','?','[',']','{','}']);
    let root=if wildcard{candidate.scan_root.as_deref()?}
        else if rule.kind=="dir"{candidate.path.as_str()}else{return None;};
    if root.contains(['*','?','[',']','{','}','<','>']){return None;}
    let p=PathBuf::from(root);
    if !p.is_absolute()||p.components().any(|c|matches!(c,std::path::Component::ParentDir|std::path::Component::CurDir)){return None;}
    let prefix=format!("auto/{variant}/");
    for file in files.iter().filter(|f|f.key.starts_with(&prefix)){
        let relative=file.key.strip_prefix(&prefix)?;
        if !valid_relative(relative){return None;}
        let target=p.join(relative);
        if wildcard&&!target_matches_rule(std::slice::from_ref(candidate),&target.to_string_lossy(),rule.kind=="dir"){return None;}
    }
    let name=p.file_name()?;
    let parent=directory(p.parent()?).ok()?;
    let result=parent.join(name);
    if result.exists()&&directory(&result).ok().as_ref()!=Some(&result){return None;}
    // A broad home/profile library is never a valid automatic destination.
    if broad(&result){return None;}
    for variable in ["USERPROFILE","HOME"]{
        if let Some(home)=std::env::var_os(variable){
            let home=PathBuf::from(home);
            if ["Documents","Pictures","Videos","Downloads","Desktop","Saved Games","Music"]
                .iter().any(|name|home.join(name).canonicalize().ok().as_ref()==Some(&result)){
                return None;
            }
        }
    }
    Some(result)
}
/// Each portable directory rule must resolve uniquely, with no store-user
/// binding. A local file anywhere in current discovery suppresses recovery.
fn automatic_restore_bindings(ctx:&Ctx,id:&GameId,manifest:&Manifest,paused:&dyn Fn()->bool)
    ->Result<Option<Vec<(PathBuf,String)>>,String>{
    let Some(variants)=restore_variants(&manifest.files)else{return Ok(None);};
    let sources=[
        (None,ctx.user_data.clone()),
        (Some("https://raw.githubusercontent.com/mtkennerly/ludusavi-manifest/refs/heads/data/data/manifest.yaml".to_owned()),ctx.user_data.join("krysta-ludusavi-official")),
    ];
    let mut roots:BTreeMap<String,HashSet<PathBuf>>=BTreeMap::new();
    for (url,cache) in sources{
        if paused()||ctx.game_running(id){return Ok(None);}
        // An incomplete discovery cannot establish that the local saves are absent.
        match crate::save_files::local_save_files_with_source(ctx,id,url.clone(),&cache){
            Ok(files) if files.is_empty()=>{},
            _=>return Ok(None),
        }
        let rules=match crate::save_files::restore_directory_rules(ctx,id,url,&cache){
            Ok(rules)=>rules,Err(_)=>return Ok(None),
        };
        for rule in rules{
            // The old format hashes raw_path + ":" + store user. Only
            // empty-account hashes are eligible for this first restore path.
            let variant=hash(&format!("{}:",rule.raw_path));
            if !variants.contains(&variant){continue;}
            let Some(root)=restore_rule_root(&rule,&variant,&manifest.files)else{return Ok(None);};
            roots.entry(variant).or_default().insert(root);
        }
    }
    // A secondary catalogue is never authoritative for restore targets;
    // existing files detected there still prevent automatic recovery.
    if matches!(id.shop.as_str(),"steam"|"epic"|"custom"){
        if paused(){return Ok(None);}
        let secondary=crate::save_files::local_save_files_with_source(ctx,id,
            Some("https://raw.githubusercontent.com/DogancanYr/ludusavi-piracy-manifest/main/Piracy-manifest.yaml".into()),
            &ctx.user_data.join("krysta-ludusavi-secondary"));
        if !matches!(secondary,Ok(ref files) if files.is_empty()){return Ok(None);}
    }
    if roots.len()!=variants.len()||paused(){return Ok(None);}
    let mut bindings=Vec::new();
    for (variant,candidates) in roots{
        if candidates.len()!=1{return Ok(None);}
        let Some(root)=candidates.into_iter().next()else{return Ok(None);};
        bindings.push((root,format!("auto/{variant}/")));
    }
    Ok(Some(bindings))
}
#[derive(Deserialize)]
struct LegacyFile {name:String,original:String,size:u64,sha256:String}
#[derive(Deserialize)]
struct LegacySnapshot {id:String,files:Vec<LegacyFile>,native:Option<LegacyEnvelope>}
#[derive(Deserialize)]
struct LegacyEnvelope {manifest:LegacyNativeManifest,entries:Vec<LegacyMapping>}
#[derive(Deserialize)]
struct LegacyMapping {name:String,key:String}
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct LegacyNativeManifest {snapshot:LegacyIdentity,variants:Vec<LegacyVariant>,files:Vec<LegacyNativeFile>}
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct LegacyIdentity {id:String,version:u32,shop:String,object_id:String}
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct LegacyVariant {variant_id:String,kind:String,steam_id64:Option<String>,concrete_folder_id:Option<String>}
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct LegacyNativeFile {variant_id:String,raw_path:String,relative_path:String,hash:String,size_bytes:u64}

fn legacy_portable_mapping(old:&LegacySnapshot,id:&GameId)->Result<BTreeMap<String,String>,String>{
    let native=old.native.as_ref().ok_or("Legacy snapshot has no portable mapping; use manual recovery")?;
    let m=&native.manifest;
    if m.snapshot.id!=old.id||m.snapshot.version!=1||m.snapshot.shop!=id.shop||m.snapshot.object_id!=id.object_id
        ||m.files.len()!=old.files.len()||native.entries.len()!=old.files.len()||m.variants.len()>MAX_FILES{
        return Err("Legacy snapshot identity or count mismatch".into());
    }
    let mut variants=BTreeMap::new();
    for v in &m.variants{
        if !valid_digest(&v.variant_id)||variants.contains_key(&v.variant_id){return Err("Invalid legacy variant".into());}
        let user=match v.kind.as_str(){
            "default" if v.steam_id64.is_none()&&v.concrete_folder_id.is_none()=>String::new(),
            "steam-account" if id.shop=="steam"&&v.concrete_folder_id.is_none()=>
                v.steam_id64.clone().filter(|s|s.len()==17&&s.bytes().all(|b|b.is_ascii_digit())).ok_or("Invalid Steam account")?,
            "opaque-folder" if v.steam_id64.is_none()=>
                v.concrete_folder_id.clone().filter(|s|valid_relative(s)&&!s.contains('/')).ok_or("Invalid legacy profile")?,
            _=>return Err("Unsupported legacy variant".into())
        };
        variants.insert(v.variant_id.clone(),user);
    }
    let mut native_files=BTreeMap::new();
    for file in &m.files{
        if !valid_relative(&file.relative_path)||!valid_digest(&file.hash)||file.raw_path.is_empty()
            ||file.raw_path.len()>4096||file.raw_path.chars().any(char::is_control)||file.raw_path.contains('\\'){
            return Err("Invalid legacy file identity".into());
        }
        let user=variants.get(&file.variant_id).ok_or("Missing legacy profile")?;
        let key=serde_json::to_string(&[&file.variant_id,&file.raw_path,&file.relative_path]).map_err(|e|e.to_string())?;
        let portable=format!("auto/{}/{}",hash(&format!("{}:{}",file.raw_path,user)),file.relative_path);
        if native_files.insert(key,(file,portable)).is_some(){return Err("Duplicate legacy identity".into());}
    }
    let mut mapped=BTreeMap::new();
    let mut identities=HashSet::new();
    let mut names=HashSet::new();
    for entry in &native.entries{
        let file=old.files.iter().find(|f|f.name==entry.name).ok_or("Missing legacy blob")?;
        let (native,portable)=native_files.get(&entry.key).ok_or("Missing legacy native identity")?;
        if file.size!=native.size_bytes||file.sha256!=native.hash||!identities.insert(&entry.key)
            ||!names.insert(portable.to_lowercase())||mapped.insert(entry.name.clone(),portable.clone()).is_some(){
            return Err("Legacy mapping mismatch".into());
        }
    }
    Ok(mapped)
}

/// Convert an explicitly selected 1.0.76 snapshot into the immutable V2
/// history, without changing original files or restoring into the game.
pub fn import_legacy_snapshot(ctx:&Ctx,id:&GameId,manifest:&Path,paused:&dyn Fn()->bool)->Result<bool,String>{
    let _guard=LOCK.try_lock().map_err(|_|"Storage busy")?;
    if !enabled(&ctx.db,id)||paused()||ctx.game_running(id){return Err("Enable cloud and close games first".into());}
    let game=ctx.cloud_save_game(id).ok_or("Game missing")?;
    if game.get("isDeleted").and_then(serde_json::Value::as_bool)==Some(true){return Err("Game removed".into());}
    if manifest.file_name().and_then(|n|n.to_str())!=Some("manifest.json"){return Err("Choose legacy manifest.json".into());}
    let source=directory(manifest.parent().ok_or("Missing legacy directory")?)?;
    let source_name=source.file_name().and_then(|n|n.to_str()).ok_or("Invalid snapshot directory")?;
    let path=source.join("manifest.json");
    let info=fs::symlink_metadata(&path).map_err(|e|e.to_string())?;
    if !info.is_file()||info.len()>8*1024*1024{return Err("Invalid legacy manifest".into());}
    let mut bytes=Vec::new();
    fs::File::open(&path).map_err(|e|e.to_string())?.take(8*1024*1024+1).read_to_end(&mut bytes).map_err(|e|e.to_string())?;
    if bytes.len()>8*1024*1024{return Err("Legacy manifest too large".into());}
    let old:LegacySnapshot=serde_json::from_slice(&bytes).map_err(|_|"Unsupported legacy manifest")?;
    if uuid::Uuid::parse_str(&old.id).is_err()||old.id!=source_name||old.files.is_empty()||old.files.len()>5000{
        return Err("Invalid legacy snapshot".into());
    }
    let mut seen=HashSet::new();
    let mut total=0u64;
    for file in &old.files{
        if file.name.is_empty()||file.name.len()>10||!file.name.bytes().all(|b|b.is_ascii_digit())
            ||!seen.insert(&file.name)||!valid_digest(&file.sha256){return Err("Invalid legacy payload".into());}
        total=total.checked_add(file.size).filter(|n|*n<=MAX_BYTES).ok_or("Legacy snapshot too large")?;
    }
    let mapping=if old.native.is_some(){legacy_portable_mapping(&old,id)?}else{
        // Nonportable old backups carry no game ID in the manifest. Require
        // the exact provider-ID directory and a previously configured local
        // save folder. Absolute paths are used only to compute a relative
        // name, never for opening files or choosing a write destination.
        let parent=source.parent().ok_or("Invalid legacy history")?;
        if parent.file_name().and_then(|s|s.to_str())!=Some(hash(&id.level_key()).as_str())
            ||parent.parent().and_then(Path::file_name).and_then(|s|s.to_str())!=Some("Krysta Cloud"){
            return Err("Legacy game identity unavailable; export the numbered files instead".into());
        }
        let configured=settings(&ctx.db,id).manual.ok_or("Set the original manual save folder first")?;
        let mut mapped=BTreeMap::new();
        let mut names=HashSet::new();
        for file in &old.files{
            let original=Path::new(&file.original);
            if !original.is_absolute(){return Err("Invalid original save path".into());}
            let rel=original.strip_prefix(&configured).map_err(|_|"Original save path is outside the configured folder")?
                .to_str().ok_or("Invalid original save name")?.replace('\\',"/");
            if !valid_relative(&rel)||!names.insert(rel.to_lowercase()){return Err("Invalid or ambiguous legacy relative path".into());}
            mapped.insert(file.name.clone(),format!("manual/{rel}"));
        }
        mapped
    };
    let mut files=old.files.iter().map(|f|File{key:mapping[&f.name].clone(),size:f.size,sha256:f.sha256.clone()}).collect::<Vec<_>>();
    files.sort_by(|a,b|a.key.cmp(&b.key));
    let digest=hash(&serde_json::to_string(&files).map_err(|e|e.to_string())?);
    let data=Manifest{format:1,game:id.level_key(),digest:digest.clone(),files};
    let root=directory(&root(&ctx.db).ok_or("No storage folder")?)?;
    if broad(&root)||ctx.user_data.canonicalize().is_ok_and(|p|overlap(&root,&p)){return Err("Unsafe backup store".into());}
    let store=child_dir(&root,"Krysta Cloud 1.0.77")?;
    let game_dir=child_dir(&store,&hash(&id.level_key()))?;
    if overlap(&source,&game_dir){return Err("Choose an original legacy snapshot".into());}
    let dest=game_dir.join(&digest);
    // Verify source even for an already migrated snapshot.
    for f in &old.files{
        let (size,digest)=copy_hash(&source.join(&f.name),None,f.size,paused)?;
        if size!=f.size||digest!=f.sha256{return Err("Legacy snapshot integrity failure".into());}
    }
    if dest.exists(){verify(&dest,&data,paused)?;return Ok(false);}
    let stage=game_dir.join(format!(".stage-{}",uuid::Uuid::new_v4()));
    fs::create_dir(&stage).map_err(|e|e.to_string())?;
    let result:Result<(),String>=(||{
        for f in &old.files{
            let (size,digest)=copy_hash(&source.join(&f.name),Some(&stage.join(hash(&mapping[&f.name]))),f.size,paused)?;
            if size!=f.size||digest!=f.sha256{return Err("Legacy snapshot integrity failure".into());}
        }
        let mut m=fs::OpenOptions::new().create_new(true).write(true).open(stage.join("manifest.json")).map_err(|e|e.to_string())?;
        serde_json::to_writer(&mut m,&data).map_err(|e|e.to_string())?;
        m.sync_all().map_err(|e|e.to_string())?;
        if paused()||ctx.game_running(id){return Err("Migration paused".into());}
        match fs::rename(&stage,&dest){Ok(())=>Ok(()),Err(_) if dest.exists()=>verify(&dest,&data,paused),Err(e)=>Err(e.to_string())}
    })();
    if stage.exists(){let _=fs::remove_dir_all(&stage);}
    result?;
    // Do not mark the migrated version as the local head.
    Ok(true)
}

/// Explicit recovery to an empty folder: keep original game paths untouched.
/// A legacy manifest contains absolute paths from another machine: export
/// its verified payload with numbered names and a mapping, never trust those
/// paths as destinations.
pub fn export_snapshot(ctx:&Ctx,id:&GameId,manifest_path:&Path,target:&Path,paused:&dyn Fn()->bool)->Result<(),String>{
    let _guard=LOCK.try_lock().map_err(|_|"Storage busy")?;
    if paused()||ctx.game_running(id){return Err("Close games first".into());}
    if manifest_path.file_name().and_then(|s|s.to_str())!=Some("manifest.json"){return Err("Choose a manifest".into());}
    let source=directory(manifest_path.parent().ok_or("Invalid manifest")?)?;
    let target=directory(target)?;
    if broad(&target)||overlap(&target,&source)||ctx.user_data.canonicalize().is_ok_and(|p|overlap(&target,&p))||fs::read_dir(&target).map_err(|e|e.to_string())?.next().is_some(){return Err("Choose a separate empty recovery folder".into());}
    let info=fs::symlink_metadata(manifest_path).map_err(|e|e.to_string())?;
    if !info.is_file()||info.len()>16*1024*1024{return Err("Invalid manifest".into());}
    let mut bytes=Vec::new();
    fs::File::open(manifest_path).map_err(|e|e.to_string())?.take(16*1024*1024+1).read_to_end(&mut bytes).map_err(|e|e.to_string())?;
    if bytes.len()>16*1024*1024{return Err("Oversized manifest".into());}
    let json:serde_json::Value=serde_json::from_slice(&bytes).map_err(|_|"Invalid manifest")?;
    let stage=target.join(format!("Krysta-Recovery-{}",uuid::Uuid::new_v4()));
    fs::create_dir(&stage).map_err(|e|e.to_string())?;
    let result:Result<(),String>=(||{
        if json.get("format").and_then(serde_json::Value::as_u64)==Some(1){
            let manifest=read_manifest(&source,id)?;
            for f in &manifest.files{
                let dst=stage.join(&f.key);
                fs::create_dir_all(dst.parent().ok_or("Invalid destination")?).map_err(|e|e.to_string())?;
                let (size,digest)=copy_hash(&source.join(hash(&f.key)),Some(&dst),f.size,paused)?;
                if size!=f.size||digest!=f.sha256{return Err("Snapshot integrity failure".into());}
            }
        }else{
            let files=json.get("files").and_then(serde_json::Value::as_array).ok_or("Unsupported legacy manifest")?;
            if files.is_empty()||files.len()>MAX_FILES{return Err("Invalid legacy file count".into());}
            let mut used=HashSet::new();let mut total=0u64;
            for f in files{
                let name=f.get("name").and_then(serde_json::Value::as_str).ok_or("Missing legacy payload")?;
                let size=f.get("size").and_then(serde_json::Value::as_u64).ok_or("Missing size")?;
                let digest=f.get("sha256").and_then(serde_json::Value::as_str).ok_or("Missing checksum")?;
                if name.is_empty()||name.len()>10||!name.bytes().all(|b|b.is_ascii_digit())||!used.insert(name)||!valid_digest(digest){return Err("Invalid legacy payload".into());}
                total=total.checked_add(size).filter(|n|*n<=MAX_BYTES).ok_or("Legacy snapshot too large")?;
                let (actual,check)=copy_hash(&source.join(name),Some(&stage.join(name)),size,paused)?;
                if actual!=size||check!=digest{return Err("Legacy snapshot integrity failure".into());}
            }
        }
        fs::OpenOptions::new().create_new(true).write(true).open(stage.join("manifest.json"))
            .and_then(|mut f|{f.write_all(&bytes)?;f.sync_all()}).map_err(|e|e.to_string())?;
        Ok(())
    })();
    if result.is_err(){let _=fs::remove_dir_all(&stage);}
    result
}


const MEDIA:&str="krysta-folder-cloud-media-v1";
const AUTO_MEDIA:&str="krysta-folder-cloud-auto-media-v1";
const MEDIA_SEEN:&str="krysta-folder-cloud-media-seen-v1";
pub fn auto_media(db:&Db,id:&GameId)->bool{db.get_in(AUTO_MEDIA,&id.level_key()).unwrap_or(false)}
pub fn set_auto_media(db:&Db,id:&GameId,value:bool)->Result<(),String>{
    db.put_in(AUTO_MEDIA,&id.level_key(),&value).map_err(|e|e.to_string())
}
pub fn media_seen(db:&Db,id:&GameId)->bool{db.get_in(MEDIA_SEEN,&id.level_key()).unwrap_or(false)}
/// Persistent installation-local guard, not a remote deletion tombstone.
/// Never reset on account/provider switch or disabling automatic recovery.
pub fn mark_media_seen(db:&Db,id:&GameId)->Result<(),String>{
    db.put_in(MEDIA_SEEN,&id.level_key(),&true).map_err(|e|e.to_string())
}
const PENDING:&str="krysta-folder-cloud-pending-v1";
pub fn media_enabled(db:&Db)->bool{db.get(MEDIA).unwrap_or(false)}
pub fn set_media(db:&Db,value:bool)->Result<(),String>{db.put(MEDIA,&value).map_err(|e|e.to_string())}
// Separate from the file operation lock: callers can enqueue while the
// worker is transferring data, without blocking on disk/network I/O.
static QUEUE_LOCK:Mutex<()>=Mutex::new(());
#[derive(Clone,Debug,PartialEq,Eq,Serialize,Deserialize)]
pub struct Pending {
    pub attempts:u32,
    pub due:i64,
    // Existing persisted jobs deserialize with an empty revision.
    #[serde(default)]
    revision:String,
}
pub fn queue(db:&Db,id:&GameId){
    let _guard=QUEUE_LOCK.lock().unwrap_or_else(|e|e.into_inner());
    if !enabled(db,id){return;}
    let job=Pending{attempts:0,due:0,revision:uuid::Uuid::new_v4().to_string()};
    match db.put_in(PENDING,&id.level_key(),&job){
        Ok(_)=>set_status(db,id,"pending"),
        Err(e)=>log::error!("Krysta Cloud could not persist queue entry: {e}"),
    }
}
pub fn pending(db:&Db)->Vec<(String,Pending)>{db.entries(PENDING).unwrap_or_default()}
/// Remove only the exact revision the worker observed, never newer work.
pub fn finish_pending(db:&Db,key:&str,expected:&Pending){
    let _guard=QUEUE_LOCK.lock().unwrap_or_else(|e|e.into_inner());
    if db.get_in::<Pending>(PENDING,key).as_ref()==Some(expected){
        if let Err(e)=db.delete_in(PENDING,key){log::error!("Krysta Cloud queue removal: {e}");}
    }
}
fn retry_delay_ms(attempts:u32)->i64{
    (15000i64*(1i64<<attempts.min(8))).min(3600000)
}
/// Atomically with respect to other queue calls, complete the observed job.
/// Keep failures persisted indefinitely with a capped delay, rather than
/// dropping them after a long outage. A new request resets backoff.
pub fn complete_pending(db:&Db,id:&GameId,expected:&Pending,status:&str,retry:bool)->bool{
    let _guard=QUEUE_LOCK.lock().unwrap_or_else(|e|e.into_inner());
    let key=id.level_key();
    if db.get_in::<Pending>(PENDING,&key).as_ref()!=Some(expected){return false;}
    if !enabled(db,id){
        if let Err(e)=db.delete_in(PENDING,&key){log::error!("Krysta Cloud queue removal: {e}");}
        return false;
    }
    let result=if retry{
        let mut next=expected.clone();
        next.attempts=next.attempts.saturating_add(1);
        next.due=chrono::Utc::now().timestamp_millis().saturating_add(retry_delay_ms(next.attempts));
        db.put_in(PENDING,&key,&next).map(|_|()).map_err(|e|e.to_string())
    }else{
        db.delete_in(PENDING,&key).map(|_|()).map_err(|e|e.to_string())
    };
    match result{
        Ok(_)=>{set_status(db,id,status);true},
        Err(e)=>{log::error!("Krysta Cloud could not persist queue result: {e}");false}
    }
}

#[cfg(test)]
mod queue_tests{
    use super::*;
    #[test]
    fn old_queue_entries_remain_readable(){
        let old:Pending=serde_json::from_str(r#"{"attempts":7,"due":42}"#).unwrap();
        assert_eq!(old.attempts,7);
        assert!(old.revision.is_empty());
    }
    #[test]
    fn retry_is_capped_and_never_expires(){
        assert_eq!(retry_delay_ms(1),30000);
        assert_eq!(retry_delay_ms(8),3600000);
        assert_eq!(retry_delay_ms(u32::MAX),3600000);
    }
    #[test]
    fn newer_revision_differs(){
        let old=Pending{attempts:0,due:0,revision:"old".into()};
        let mut new=old.clone();
        new.revision="new".into();
        assert_ne!(old,new);
    }
}
/// Only explicitly selected media, never account credentials or the full DB.
/// Each blob is addressed by its content and kept separately from save data.
pub fn backup_media(ctx:&Ctx,id:&GameId,assets:&[(String,PathBuf)],metadata:&serde_json::Value,paused:&dyn Fn()->bool)->Result<(),String>{
    backup_media_inner(ctx,id,assets,metadata,false,paused)
}
fn backup_media_inner(ctx:&Ctx,id:&GameId,assets:&[(String,PathBuf)],metadata:&serde_json::Value,legacy:bool,paused:&dyn Fn()->bool)->Result<(),String>{
    let _guard=LOCK.try_lock().map_err(|_|"Storage busy")?;
    if !enabled(&ctx.db,id)||!media_enabled(&ctx.db){return Ok(());}
    if paused()||ctx.game_running(id){return Err("Sync paused".into());}
    let root=directory(&root(&ctx.db).ok_or("No storage folder")?)?;
    if broad(&root)||ctx.user_data.canonicalize().is_ok_and(|p|overlap(&root,&p)){return Err("Choose a dedicated storage folder outside Krysta user data".into());}
    let store=child_dir(&root,"Krysta Cloud 1.0.77")?;
    let game=child_dir(&store,&hash(&id.level_key()))?;
    let media=child_dir(&game,"media")?;
    let objects=child_dir(&media,"objects")?;
    let records=child_dir(&media,"manifests")?;
    let mut files=Vec::new();let mut total=0u64;let mut seen=HashSet::new();
    if assets.len()>MAX_FILES{return Err("Too many media files".into());}
    for (kind,path) in assets{
        if !matches!(kind.as_str(),"screenshots"|"souvenirs"|"cover"|"hero"|"logo"|"icon"|"recordings"){continue;}
        let meta=fs::symlink_metadata(path).map_err(|e|e.to_string())?;
        if !meta.is_file()||meta.file_type().is_symlink(){continue;}
        let real=path.canonicalize().map_err(|e|e.to_string())?;
        if real.starts_with(&store)||(!legacy&&real.starts_with(&root)){continue;}
        let name=path.file_name().and_then(|n|n.to_str()).unwrap_or_default();
        if !valid_relative(name)||name.contains('/')||!seen.insert((kind.clone(),real.clone())){continue;}
        let (size,digest)=copy_hash(&real,None,MAX_BYTES-total,paused)?;total+=size;
        let dest=objects.join(&digest);
        if !dest.exists(){
            let tmp=objects.join(format!(".stage-{}",uuid::Uuid::new_v4()));
            let result:Result<(),String>=(||{
                let (n,d)=copy_hash(&real,Some(&tmp),size,paused)?;
                if n!=size||d!=digest{return Err("Media changed during copy".into());}
                // Hard link is not suitable for many synced file systems; an
                // already existing digest is verified before it is trusted.
                match fs::rename(&tmp,&dest){Ok(())=>Ok(()),Err(_) if dest.exists()=>Ok(()),Err(e)=>Err(e.to_string())}
            })();
            if tmp.exists(){let _=fs::remove_file(tmp);}
            result?;
        }
        let (n,d)=copy_hash(&dest,None,size,paused)?;
        if n!=size||d!=digest{return Err("Media integrity failure".into());}
        files.push(serde_json::json!({"category":kind,"name":name,"size":size,"sha256":digest}));
    }
    files.sort_by_key(|v|v.to_string());
    let bytes=serde_json::to_vec(&serde_json::json!({"format":1,"game":id.level_key(),"files":files,"metadata":metadata})).map_err(|e|e.to_string())?;
    if bytes.len()>16*1024*1024{return Err("Media manifest too large".into());}
    let digest=format!("{:x}",Sha256::digest(&bytes));
    let dest=records.join(format!("{digest}.json"));
    if dest.exists(){
        let m=fs::symlink_metadata(&dest).map_err(|e|e.to_string())?;
        if !m.is_file()||m.len()!=bytes.len() as u64||fs::read(&dest).map_err(|e|e.to_string())?!=bytes{return Err("Media manifest mismatch".into());}
        return Ok(());
    }
    let tmp=records.join(format!(".stage-{}",uuid::Uuid::new_v4()));
    let result:Result<(),String>=(||{
        let mut f=fs::OpenOptions::new().create_new(true).write(true).open(&tmp).map_err(|e|e.to_string())?;
        f.write_all(&bytes).and_then(|_|f.sync_all()).map_err(|e|e.to_string())?;
        if paused(){return Err("Sync paused".into());}
        fs::rename(&tmp,&dest).map_err(|e|e.to_string())
    })();
    if tmp.exists(){let _=fs::remove_file(tmp);}
    result
}

/// Import a user-selected, flat, per-game folder downloaded from the old
/// cloud. Legacy loose files carry no trusted game ID or checksum; the
/// explicit selection assigns the game, and new hashes verify the copy.
pub fn import_legacy_media(ctx:&Ctx,id:&GameId,source:&Path,paused:&dyn Fn()->bool)->Result<usize,String>{
    if !enabled(&ctx.db,id)||!media_enabled(&ctx.db)||paused()||ctx.game_running(id){return Err("Enable media backup and close games first".into());}
    let source=directory(source)?;
    if broad(&source){return Err("Choose a dedicated legacy media folder".into());}
    let root=directory(&root(&ctx.db).ok_or("No storage folder")?)?;
    if source.starts_with(root.join("Krysta Cloud 1.0.77")){return Err("Choose the original legacy media folder".into());}
    let mut assets=Vec::new();
    for entry in fs::read_dir(&source).map_err(|e|e.to_string())?{
        if paused(){return Err("Migration paused".into());}
        let entry=entry.map_err(|e|e.to_string())?;
        let path=entry.path();
        if !entry.file_type().map_err(|e|e.to_string())?.is_file(){continue;}
        let Some(name)=path.file_name().and_then(|s|s.to_str())else{continue;};
        let Some(ext)=path.extension().and_then(|s|s.to_str()).map(str::to_ascii_lowercase)else{continue;};
        let image=matches!(ext.as_str(),"png"|"jpg"|"jpeg"|"webp");
        let kind=if name.starts_with("Krysta-screenshot-")&&image{"screenshots"}
            else if name.starts_with("Krysta-pamiatka-")&&image{"souvenirs"}
            else if name.starts_with("Krysta-recording-")&&matches!(ext.as_str(),"mkv"|"mp4"|"webm"){"recordings"}
            else{continue;};
        if !valid_relative(name)||path.canonicalize().map_err(|e|e.to_string())?.parent()!=Some(source.as_path()){return Err("Unsafe legacy media".into());}
        assets.push((kind.to_owned(),path));
        if assets.len()>MAX_FILES{return Err("Too many legacy media files".into());}
    }
    if assets.is_empty(){return Err("No recognized legacy media files".into());}
    let count=assets.len();
    backup_media_inner(ctx,id,&assets,&serde_json::json!({"achievements":[]}),true,paused)?;
    Ok(count)
}

/// Old exports contain either a library entry with shop/objectId and
/// achievements or an achievements-only entry with key/unlocked.
pub fn import_legacy_metadata(ctx:&Ctx,id:&GameId,path:&Path,paused:&dyn Fn()->bool)->Result<serde_json::Value,String>{
    if !enabled(&ctx.db,id)||!media_enabled(&ctx.db)||paused()||ctx.game_running(id){return Err("Enable media backup and close games first".into());}
    let info=fs::symlink_metadata(path).map_err(|e|e.to_string())?;
    if !info.is_file()||info.len()>16*1024*1024{return Err("Invalid legacy metadata file".into());}
    let mut bytes=Vec::new();
    fs::File::open(path).map_err(|e|e.to_string())?.take(16*1024*1024+1).read_to_end(&mut bytes).map_err(|e|e.to_string())?;
    if bytes.len()>16*1024*1024{return Err("Legacy metadata too large".into());}
    let value:serde_json::Value=serde_json::from_slice(&bytes).map_err(|_|"Invalid legacy metadata")?;
    if value.get("version").and_then(serde_json::Value::as_u64)!=Some(1){return Err("Unsupported legacy metadata version".into());}
    let games=value.get("games").and_then(serde_json::Value::as_array).ok_or("Missing games")?;
    if games.len()>30000{return Err("Too many legacy games".into());}
    let key=id.level_key();
    let mut matching=games.iter().filter(|g|{
        let field=|k:&str|g.get(k).and_then(serde_json::Value::as_str);
        field("key")==Some(key.as_str())||(field("shop")==Some(id.shop.as_str())&&field("objectId")==Some(id.object_id.as_str()))
    });
    let game=matching.next().ok_or("Game absent in metadata")?;
    if matching.next().is_some(){return Err("Ambiguous legacy game".into());}
    let mut achievements=Vec::new();
    if let Some(raw)=game.get("achievements").or_else(||game.get("unlocked")){
        let list=raw.as_array().ok_or("Invalid legacy achievements")?;
        if list.len()>20000{return Err("Too many legacy achievements".into());}
        let mut names=HashSet::new();
        for a in list{
            let name=a.get("name").and_then(serde_json::Value::as_str).filter(|s|!s.is_empty()&&s.len()<=512&&!s.chars().any(char::is_control)).ok_or("Invalid achievement name")?;
            let time=a.get("unlockTime").and_then(serde_json::Value::as_i64).filter(|t|*t>=0).ok_or("Invalid achievement date")?;
            if !names.insert(name){return Err("Duplicate legacy achievement".into());}
            let mut item=serde_json::json!({"name":name,"unlockTime":time});
            if let Some(t)=a.get("hardcoreUnlockTime").filter(|v|!v.is_null()){
                item["hardcoreUnlockTime"]=serde_json::json!(t.as_i64().filter(|t|*t>=0).ok_or("Invalid hardcore date")?);
            }
            achievements.push(item);
        }
        backup_media_inner(ctx,id,&[],&serde_json::json!({"achievements":achievements}),true,paused)?;
    }
    // Return only supported local library fields; no account tokens, paths,
    // settings or collection IDs imported from another account.
    let mut result=serde_json::Map::new();
    for field in ["favorite","isPinned"]{
        if let Some(v)=game.get(field).and_then(serde_json::Value::as_bool){result.insert(field.into(),serde_json::json!(v));}
    }
    Ok(serde_json::Value::Object(result))
}

#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn safe_relative_names(){assert!(valid_relative("slot/save.dat"));for s in ["../save","/save","C:/save","slot//save","slot\\save"]{assert!(!valid_relative(s));}}
    #[test]fn grouped_restore_keys(){
        let a=File{key:format!("auto/{}/slot.sav",hash("a")),size:0,sha256:hash("")};
        let b=File{key:format!("auto/{}/other.sav",hash("b")),size:0,sha256:hash("")};
        assert_eq!(restore_variants(&[a.clone(),b]).unwrap().len(),2);
        let mut bad=a;bad.key="auto/not-a-hash/../save".into();
        assert!(restore_variants(&[bad]).is_none());
    }
    #[test]fn hash_stable(){assert_eq!(hash("a").len(),64);assert_ne!(hash("a"),hash("b"));}
    #[test]fn reserved_names_rejected(){for name in ["CON","slot/NUL.txt","file.","slot /a","a:b","a?b"]{assert!(!valid_relative(name));}}
    #[test]fn snapshot_id_validation(){assert!(valid_digest(&hash("save")));assert!(!valid_digest(&"A".repeat(64)));assert!(!valid_digest("../snapshot"));}
}


#[derive(Clone,Debug,Deserialize)]
struct MediaFile { category:String,name:String,size:u64,sha256:String }
#[derive(Clone,Debug,Deserialize)]
struct MediaManifest { format:u32,game:String,files:Vec<MediaFile>,metadata:serde_json::Value }
fn media_manifest(path:&Path,id:&GameId)->Result<MediaManifest,String>{
    let name=path.file_stem().and_then(|s|s.to_str()).ok_or("Invalid media manifest filename")?;
    if !valid_digest(name)||path.extension().and_then(|s|s.to_str())!=Some("json"){return Err("Invalid media manifest ID".into());}
    let meta=fs::symlink_metadata(path).map_err(|e|e.to_string())?;
    if !meta.is_file()||meta.len()>16*1024*1024{return Err("Invalid media manifest".into());}
    let mut bytes=Vec::new();
    fs::File::open(path).map_err(|e|e.to_string())?.take(16*1024*1024+1).read_to_end(&mut bytes).map_err(|e|e.to_string())?;
    if bytes.len()>16*1024*1024||format!("{:x}",Sha256::digest(&bytes))!=name{return Err("Media manifest hash mismatch".into());}
    let data:MediaManifest=serde_json::from_slice(&bytes).map_err(|_|"Invalid media manifest")?;
    if data.format!=1||data.game!=id.level_key()||data.files.len()>MAX_FILES{return Err("Wrong media game or version".into());}
    let mut total=0u64;
    for f in &data.files{
        if !matches!(f.category.as_str(),"screenshots"|"souvenirs"|"cover"|"hero"|"logo"|"icon"|"recordings")
            ||!valid_relative(&f.name)||f.name.contains('/')||!valid_digest(&f.sha256){return Err("Invalid media entry".into());}
        total=total.checked_add(f.size).filter(|n|*n<=MAX_BYTES).ok_or("Media limit exceeded")?;
    }
    let metadata=data.metadata.as_object().ok_or("Invalid media metadata")?;
    if metadata.keys().any(|k|!matches!(k.as_str(),"achievements"|"ownerId")){return Err("Unsupported metadata".into());}
    if metadata.get("ownerId").is_some_and(|v|!v.as_str().is_some_and(|s|!s.is_empty()&&s.len()<=256&&!s.chars().any(char::is_control))){
        return Err("Invalid media owner".into());
    }
    let achievements=metadata.get("achievements").and_then(serde_json::Value::as_array).ok_or("Invalid achievements")?;
    if achievements.len()>20000{return Err("Too many achievements".into());}
    for a in achievements{
        let a=a.as_object().ok_or("Invalid achievement")?;
        if a.keys().any(|k|!matches!(k.as_str(),"name"|"unlockTime"|"hardcoreUnlockTime"))
            || !a.get("name").and_then(serde_json::Value::as_str).is_some_and(|s|!s.is_empty()&&s.len()<=512&&!s.chars().any(char::is_control))
            || !a.get("unlockTime").and_then(serde_json::Value::as_i64).is_some_and(|t|t>=0)
            || a.get("hardcoreUnlockTime").is_some_and(|v|!v.as_i64().is_some_and(|t|t>=0)){return Err("Invalid achievement metadata".into());}
    }
    Ok(data)
}
fn verify_media_file(path:&Path,f:&MediaFile,paused:&dyn Fn()->bool)->Result<(),String>{
    let (size,digest)=copy_hash(path,None,f.size,paused)?;
    if size!=f.size||digest!=f.sha256{return Err("Media integrity failure".into());}Ok(())
}
pub fn media_directory(db:&Db,id:&GameId)->Option<PathBuf>{
    let game=existing_game_dir(db,id).ok()?;
    let media=directory(&game.join("media")).ok()?;
    (media.parent()==Some(game.as_path())).then_some(media)
}
/// One item from an explicitly selected, checksum-addressed media manifest.
pub struct RecoveryItem {
    file:MediaFile,
    source:PathBuf,
    pub id:String,
}
impl RecoveryItem {
    pub fn category(&self)->&str{&self.file.category}
    pub fn name(&self)->&str{&self.file.name}
    pub fn size(&self)->u64{self.file.size}
    /// Install only in a dedicated local user-data subdirectory. Publish via
    /// a same-directory hard link so even a concurrent file is not replaced.
    /// Unsupported filesystems fail safely; no overwrite fallback.
    pub fn install(&self,ctx:&Ctx,folder:&str,ext:&str,paused:&dyn Fn()->bool)->Result<PathBuf,String>{
        if !matches!(folder,"Recordings"|"RecoveredScreenshots"|"RecoveredArtwork")
            ||!matches!(ext,"mkv"|"mp4"|"webm"|"jpg"|"jpeg"|"png"|"webp"|"gif"|"ico"){
            return Err("Unsupported recovery destination".into());
        }
        let base=directory(&ctx.user_data)?;
        let dir=child_dir(&base,folder)?;
        let dest=dir.join(format!("krysta-{}.{}",self.id,ext));
        if dest.exists(){verify_media_file(&dest,&self.file,paused)?;return Ok(dest);}
        let stage=dir.join(format!(".restore-{}",uuid::Uuid::new_v4()));
        let result=(||{
            let (n,d)=copy_hash(&self.source,Some(&stage),self.file.size,paused)?;
            if n!=self.file.size||d!=self.file.sha256{return Err("Media integrity failure".into());}
            if paused(){return Err("Recovery paused".into());}
            match fs::hard_link(&stage,&dest){
                Ok(())=>Ok(()),
                Err(_) if dest.exists()=>verify_media_file(&dest,&self.file,paused),
                Err(e)=>Err(e.to_string()),
            }
        })();
        if stage.exists(){let _=fs::remove_file(stage);}
        result?;
        Ok(dest)
    }
}
/// List manifests without choosing a winner by unreliable file timestamps.
pub fn recovery_manifests(db:&Db,id:&GameId)->Result<Vec<PathBuf>,String>{
    let Some(media)=media_directory(db,id)else{return Ok(Vec::new());};
    let records=directory(&media.join("manifests"))?;
    if records.parent()!=Some(media.as_path()){return Err("Unsafe media manifests".into());}
    let mut result=Vec::new();
    for entry in fs::read_dir(records).map_err(|e|e.to_string())?{
        let entry=entry.map_err(|e|e.to_string())?;
        let path=entry.path();
        if path.extension().and_then(|s|s.to_str())==Some("json")&&
            path.file_stem().and_then(|s|s.to_str()).is_some_and(valid_digest){
            result.push(path);
            if result.len()>10000{return Err("Too many media manifests".into());}
        }
    }
    result.sort();
    Ok(result)
}
/// Only one nonempty manifest may be used for automatic recovery, and
/// its recorded owner must match the current signed-in user. Missing owner
/// on older copies is intentional: they stay eligible for manual recovery.
pub fn automatic_media_manifest(ctx:&Ctx,id:&GameId,owner:&str)->Result<Option<PathBuf>,String>{
    let _guard=LOCK.try_lock().map_err(|_|"Storage busy")?;
    let manifests=recovery_manifests(&ctx.db,id)?;
    let mut eligible=None;
    for path in manifests{
        let data=media_manifest(&path,id)?;
        if data.files.is_empty(){continue;}
        // Do not guess which history belongs to this user.
        if data.metadata.get("ownerId").and_then(serde_json::Value::as_str)!=Some(owner){
            return Ok(None);
        }
        if eligible.is_some(){return Ok(None);}
        eligible=Some(path);
    }
    Ok(eligible)
}
pub fn recovery_items(ctx:&Ctx,id:&GameId,manifest:&Path)->Result<Vec<RecoveryItem>,String>{
    let _guard=LOCK.try_lock().map_err(|_|"Storage busy")?;
    let media=media_directory(&ctx.db,id).ok_or("No media backup")?;
    let records=directory(&media.join("manifests"))?;
    let objects=directory(&media.join("objects"))?;
    if records.parent()!=Some(media.as_path())||objects.parent()!=Some(media.as_path())
        ||directory(manifest.parent().ok_or("Invalid manifest")?)?!=records{
        return Err("Choose a media manifest from this game".into());
    }
    let data=media_manifest(&records.join(manifest.file_name().ok_or("Invalid filename")?),id)?;
    let mut seen=HashSet::new();
    Ok(data.files.into_iter().filter_map(|file|{
        let key=hash(&format!("{}:{}:{}",id.level_key(),file.category,file.sha256));
        if !seen.insert(key.clone()){return None;}
        Some(RecoveryItem{source:objects.join(&file.sha256),file,id:key})
    }).collect())
}

/// Recover media to a new folder. Achievement JSON remains a recovery file:
/// never upload imported unlocks to official platform accounts automatically.
pub fn export_media(ctx:&Ctx,id:&GameId,manifest:&Path,target:&Path,paused:&dyn Fn()->bool)->Result<(),String>{
    let _guard=LOCK.try_lock().map_err(|_|"Storage busy")?;
    if paused()||ctx.game_running(id){return Err("Close games first".into());}
    let media=media_directory(&ctx.db,id).ok_or("No media backup")?;
    let records=directory(&media.join("manifests"))?;
    let objects=directory(&media.join("objects"))?;
    if records.parent()!=Some(media.as_path())||objects.parent()!=Some(media.as_path()){return Err("Unsafe media path".into());}
    let parent=directory(manifest.parent().ok_or("Invalid manifest")?)?;
    if parent!=records{return Err("Choose a media manifest from this game".into());}
    let manifest=parent.join(manifest.file_name().ok_or("Invalid filename")?);
    let data=media_manifest(&manifest,id)?;
    let target=directory(target)?;
    if broad(&target)||overlap(&target,&media)||ctx.user_data.canonicalize().is_ok_and(|p|overlap(&target,&p))
        ||root(&ctx.db).is_some_and(|p|overlap(&target,&p))||fs::read_dir(&target).map_err(|e|e.to_string())?.next().is_some(){return Err("Choose separate empty recovery folder".into());}
    let dest=target.join(format!("Krysta-Media-{}",uuid::Uuid::new_v4()));
    fs::create_dir(&dest).map_err(|e|e.to_string())?;
    let result:Result<(),String>=(||{
        let mut seen=HashSet::new();
        for f in &data.files{
            let dir=child_dir(&dest,&f.category)?;
            let output=dir.join(format!("{}-{}",&f.sha256[..16],f.name));
            if !seen.insert(output.clone()){verify_media_file(&output,f,paused)?;continue;}
            let (size,digest)=copy_hash(&objects.join(&f.sha256),Some(&output),f.size,paused)?;
            if size!=f.size||digest!=f.sha256{return Err("Media integrity failure".into());}
        }
        let mut f=fs::OpenOptions::new().create_new(true).write(true).open(dest.join("achievements.json")).map_err(|e|e.to_string())?;
        serde_json::to_writer(&mut f,&data.metadata).map_err(|e|e.to_string())?;
        f.sync_all().map_err(|e|e.to_string())?;
        Ok(())
    })();
    if result.is_err(){let _=fs::remove_dir_all(&dest);}
    result
}

#[path = "krysta_transport.rs"]
pub mod transport;
