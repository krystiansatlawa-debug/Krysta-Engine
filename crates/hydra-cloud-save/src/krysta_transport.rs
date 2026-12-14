//! Optional transport through a user-configured rclone remote. No OAuth
//! secrets are imported into Krysta. Only copy, never sync/delete/move.
use super::{LOCK, directory, broad, overlap, hash, valid_digest, read_manifest, verify, child_dir, root, ROOT, Ctx, GameId};
use hydra_db::Db;
use serde::{Deserialize,Serialize};
use std::{fs,io::{Read,Write},path::{Path,PathBuf},process::{Command,Stdio},time::{Duration,Instant}};
pub(super) const KEY:&str="krysta-remote-transport-v1";
const STORE:&str="Krysta Cloud 1.0.77";
const MAX_OUTPUT:u64=1024*1024;
#[derive(Clone,Debug,Serialize,Deserialize)]
pub struct Config {pub binary:PathBuf,pub cache:PathBuf,pub provider:String}
impl Config {
    fn remote(&self)->Result<&'static str,String>{
        match self.provider.as_str(){"google"=>Ok("krysta-google"),"synology"=>Ok("krysta-synology"),_=>Err("Unknown cloud provider".into())}
    }
    fn remote_game(&self,id:&GameId)->Result<String,String>{Ok(format!("{}:{STORE}/{}",self.remote()?,hash(&id.level_key())))}
}
pub fn config(db:&Db)->Option<Config>{db.get(KEY)}
fn binary(path:&Path)->Result<PathBuf,String>{
    let name=path.file_name().and_then(|v|v.to_str()).unwrap_or_default();
    if !(name.eq_ignore_ascii_case("rclone.exe")||name=="rclone"){return Err("Select the installed rclone executable".into());}
    let meta=fs::symlink_metadata(path).map_err(|e|e.to_string())?;
    if !path.is_absolute()||!meta.is_file()||meta.file_type().is_symlink(){return Err("Invalid executable".into());}
    path.canonicalize().map_err(|e|e.to_string())
}
fn command(config:&Config,args:&[String],timeout:Duration,paused:&dyn Fn()->bool)->Result<Vec<u8>,String>{
    if paused()||hydra_core::test_mode::block("Krysta remote transport"){return Err("Cloud transport paused".into());}
    let mut cmd=Command::new(binary(&config.binary)?);
    cmd.args(args).args(["--contimeout","5s","--timeout","15s","--retries","1","--low-level-retries","1","--log-level","ERROR"])
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(windows)] {use std::os::windows::process::CommandExt;cmd.creation_flags(0x08000000);}
    let mut child=cmd.spawn().map_err(|_|"Cannot start rclone")?;
    let stdout=child.stdout.take().ok_or("Missing rclone output")?;
    // Drain stdout without retaining more than a bounded amount.
    let reader=std::thread::spawn(move||{
        let mut reader=stdout;let mut result=Vec::new();let mut buf=[0u8;8192];let mut overflow=false;
        loop {let n=reader.read(&mut buf)?;if n==0{break;}
            if result.len()+n>MAX_OUTPUT as usize{overflow=true;}else if !overflow{result.extend_from_slice(&buf[..n]);}}
        if overflow{Err(std::io::Error::other("rclone output limit"))}else{Ok(result)}
    });
    let started=Instant::now();
    loop{
        match child.try_wait(){
            Ok(Some(status))=>{
                let bytes=reader.join().map_err(|_|"rclone output error")?.map_err(|_|"rclone output error")?;
                if status.success(){return Ok(bytes);}
                return Err(format!("rclone failed (exit {})",status.code().unwrap_or(-1)));
            }
            Ok(None) if started.elapsed()<timeout&&!paused()=>std::thread::sleep(Duration::from_millis(100)),
            _=>{let _=child.kill();let _=child.wait();let _=reader.join();return Err("Remote transfer paused or timed out".into());}
        }
    }
}
pub fn connect(ctx:&Ctx,exe:PathBuf,cache:PathBuf,provider:&str)->Result<(),String>{
    let _guard=LOCK.lock().map_err(|_|"Storage busy")?;
    if config(&ctx.db).is_some(){return Err("Disconnect previous remote first".into());}
    let cache=directory(&cache)?;
    if broad(&cache)||ctx.user_data.canonicalize().is_ok_and(|p|overlap(&cache,&p))
        ||fs::read_dir(&cache).map_err(|e|e.to_string())?.next().is_some(){return Err("Choose a new empty dedicated cache folder".into());}
    let config=Config{binary:binary(&exe)?,cache,provider:provider.into()};
    let name=format!("{}:",config.remote()?);
    let list=command(&config,&["listremotes".into()],Duration::from_secs(10),&||false)?;
    if !String::from_utf8_lossy(&list).lines().any(|l|l.trim()==name){return Err("Configured rclone remote not found".into());}
    command(&config,&["lsd".into(),name,"--max-depth".into(),"1".into()],Duration::from_secs(15),&||false)?;
    let mut batch=hydra_db::Batch::default();
    batch.put(ROOT,&config.cache).map_err(|e|e.to_string())?;
    batch.put(KEY,&config).map_err(|e|e.to_string())?;
    ctx.db.write(batch).map_err(|e|e.to_string())
}
pub fn disconnect(db:&Db)->Result<(),String>{
    let _guard=LOCK.lock().map_err(|_|"Storage busy")?;
    // Retain every cached file, but remove provider and root together.
    let mut batch=hydra_db::Batch::default();batch.delete(KEY);batch.delete(ROOT);
    db.write(batch).map_err(|e|e.to_string())
}
fn checked_config(ctx:&Ctx)->Result<Option<Config>,String>{
    let Some(c)=config(&ctx.db)else{return Ok(None);};
    let actual=directory(&c.cache)?;
    if root(&ctx.db).as_ref()!=Some(&c.cache)||actual!=c.cache||broad(&actual)
        ||ctx.user_data.canonicalize().is_ok_and(|p|overlap(&actual,&p)){return Err("Remote cache binding changed".into());}
    Ok(Some(c))
}
fn copy(c:&Config,src:&str,dst:&str,timeout:Duration,paused:&dyn Fn()->bool)->Result<(),String>{
    command(c,&["copy".into(),src.into(),dst.into(),"--immutable".into(),"--checksum".into(),"--transfers".into(),"1".into(),"--checkers".into(),"2".into(),
        "--max-transfer".into(),"32G".into(),"--exclude".into(),".stage-*/**".into(),"--exclude".into(),".stage-*".into()],timeout,paused).map(|_|())
}
fn path_string(p:&Path)->Result<String,String>{p.to_str().map(str::to_owned).ok_or("Non-UTF8 cache path".into())}
fn local_game(c:&Config,id:&GameId)->Result<PathBuf,String>{
    let store=child_dir(&c.cache,STORE)?;
    child_dir(&store,&hash(&id.level_key()))
}
/// Pull only complete, verified immutable save snapshots. A remote manifest is
/// never used as an absolute local path. Incomplete/invalid remote versions
/// fail closed and remain outside the actual cache.
pub fn pull(ctx:&Ctx,id:&GameId,timeout:Duration,paused:&dyn Fn()->bool)->Result<bool,String>{
    let _guard=LOCK.try_lock().map_err(|_|"Storage busy")?;
    let Some(c)=checked_config(ctx)? else{return Ok(false);};
    if paused(){return Err("Sync paused".into());}
    let remote=c.remote_game(id)?;
    let deadline=Instant::now()+timeout;
    let remaining=||deadline.saturating_duration_since(Instant::now());
    command(&c,&["mkdir".into(),remote.clone()],remaining(),paused)?;
    let listing=command(&c,&["lsf".into(),remote.clone(),"--dirs-only".into(),"--max-depth".into(),"1".into()],remaining(),paused)?;
    let list=String::from_utf8(listing).map_err(|_|"Invalid remote listing")?;
    let versions:Vec<_>=list.lines().map(|s|s.trim_end_matches('/')).filter(|s|valid_digest(s)).collect();
    if versions.len()>10000{return Err("Too many remote snapshots".into());}
    let game=local_game(&c,id)?;
    let stage_root=child_dir(&c.cache,".krysta-incoming")?;
    let mut count=0;
    for version in versions{
        if paused()||remaining().is_zero(){return Err("Remote transfer paused".into());}
        let dest=game.join(version);
        if dest.exists(){
            let manifest=read_manifest(&dest,id)?;verify(&dest,&manifest,paused)?;continue;
        }
        let stage_parent=child_dir(&stage_root,&uuid::Uuid::new_v4().to_string())?;
        let stage=child_dir(&stage_parent,version)?;
        let result:Result<(),String>=(||{
            copy(&c,&format!("{remote}/{version}"),&path_string(&stage)?,remaining(),paused)?;
            let manifest=read_manifest(&stage,id)?;
            verify(&stage,&manifest,paused)?;
            // Reject extraneous entries before moving to the trusted cache.
            let expected:std::collections::HashSet<_>=manifest.files.iter().map(|f|hash(&f.key)).chain(std::iter::once("manifest.json".into())).collect();
            for entry in fs::read_dir(&stage).map_err(|e|e.to_string())?{
                let entry=entry.map_err(|e|e.to_string())?;
                if !entry.file_type().map_err(|e|e.to_string())?.is_file()||!expected.contains(&entry.file_name().to_string_lossy().into_owned()){return Err("Unexpected snapshot payload".into());}
            }
            if dest.exists(){return Err("Snapshot cache changed".into());}
            fs::rename(&stage,&dest).map_err(|e|e.to_string())
        })();
        let _=fs::remove_dir_all(&stage_parent);
        result?;count+=1;
        if count>64{return Err("Transfer batch limit reached; retry".into());}
    }
    Ok(true)
}
/// Push verified save snapshots only. No deletes or replacing remote files.
/// Completion here means rclone reported success, not an independent remote
/// hash audit on providers without a supported checksum.
pub fn push(ctx:&Ctx,id:&GameId,paused:&dyn Fn()->bool)->Result<bool,String>{
    let _guard=LOCK.try_lock().map_err(|_|"Storage busy")?;
    let Some(c)=checked_config(ctx)?else{return Ok(false);};
    let game=local_game(&c,id)?;
    let remote=c.remote_game(id)?;
    let deadline=Instant::now()+Duration::from_secs(180);
    let mut versions=0;
    for e in fs::read_dir(&game).map_err(|e|e.to_string())?{
        let e=e.map_err(|e|e.to_string())?;
        let name=e.file_name().to_string_lossy().into_owned();
        if !valid_digest(&name){continue;}
        versions+=1;if versions>10000||paused()||Instant::now()>=deadline{return Err("Transfer batch limit or pause".into());}
        let path=e.path();let manifest=read_manifest(&path,id)?;
        verify(&path,&manifest,paused)?;
        let expected:std::collections::HashSet<_>=manifest.files.iter().map(|f|hash(&f.key)).chain(std::iter::once("manifest.json".into())).collect();
        for entry in fs::read_dir(&path).map_err(|e|e.to_string())?{
            let entry=entry.map_err(|e|e.to_string())?;
            if !entry.file_type().map_err(|e|e.to_string())?.is_file()||!expected.contains(&entry.file_name().to_string_lossy().into_owned()){return Err("Unexpected local snapshot payload".into());}
        }
        copy(&c,&path_string(&path)?,&format!("{remote}/{name}"),deadline.saturating_duration_since(Instant::now()),paused)?;
    }
    Ok(true)
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn fixed_provider_names(){
        let mut c=Config{binary:PathBuf::new(),cache:PathBuf::new(),provider:"google".into()};
        assert_eq!(c.remote().unwrap(),"krysta-google");
        c.provider="synology".into();assert_eq!(c.remote().unwrap(),"krysta-synology");
        c.provider="remote:../../x".into();assert!(c.remote().is_err());
    }
}
