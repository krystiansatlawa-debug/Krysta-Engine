//! Optional transport through a user-configured rclone remote. No OAuth
//! secrets are imported into Krysta. Only copy, never sync/delete/move.
use super::{LOCK, directory, broad, overlap, hash, valid_digest, read_manifest, verify, child_dir, root, ROOT, Ctx, GameId, media_enabled, media_manifest, verify_media_file};
use hydra_db::Db;
use serde::{Deserialize,Serialize};
use std::{fs,io::{Read,Write},path::{Path,PathBuf},process::{Command,Stdio},time::{Duration,Instant}};
pub(super) const KEY:&str="krysta-remote-transport-v1";
const STORE:&str="Krysta Cloud 1.0.77";
const MAX_OUTPUT:u64=1024*1024;
// Large recordings need much more than the save-snapshot deadline.
// All commands remain cancellable on game start, at 100ms polling.
const MEDIA_TIMEOUT:Duration=Duration::from_secs(3600);
#[derive(Clone,Debug,Serialize,Deserialize)]
pub struct Config {
    pub binary:PathBuf,pub cache:PathBuf,pub provider:String,
    #[serde(default)] pub managed_config:Option<PathBuf>,
}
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
pub fn bundled_binary()->Result<PathBuf,String>{
    let exe=std::env::current_exe().map_err(|_|"Cannot locate Krysta")?;
    let dir=exe.parent().ok_or("Cannot locate Krysta directory")?;
    let file=if cfg!(windows){"rclone.exe"}else{"rclone"};
    binary(&dir.join("rclone").join(file))
}
fn configured_command(config:&Config)->Result<Command,String>{
    let executable=if config.managed_config.is_some(){bundled_binary()?}else{binary(&config.binary)?};
    let mut cmd=Command::new(executable);
    if let Some(path)=&config.managed_config{
        // Ignore environment-injected Rclone settings for this private config.
        for (key,_) in std::env::vars_os(){
            if key.to_string_lossy().to_ascii_uppercase().starts_with("RCLONE_"){cmd.env_remove(key);}
        }
        cmd.arg("--config").arg(path);
    }
    Ok(cmd)
}
fn command(config:&Config,args:&[String],timeout:Duration,paused:&dyn Fn()->bool)->Result<Vec<u8>,String>{
    if timeout.is_zero()||paused()||hydra_core::test_mode::block("Krysta remote transport"){return Err("Cloud transport paused".into());}
    let mut cmd=configured_command(config)?;
    cmd.args(args).args(["--contimeout","5s","--timeout","15s","--retries","1","--low-level-retries","1","--log-level","ERROR"])
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(windows)] {use std::os::windows::process::CommandExt;cmd.creation_flags(0x08000000);}
    let mut child=cmd.spawn().map_err(|_|"Cannot start rclone")?;
    let Some(stdout)=child.stdout.take()else{
        let _=child.kill();let _=child.wait();
        return Err("Missing rclone output".into());
    };
    // Drain stdout without retaining more than a bounded amount.
    let reader=std::thread::Builder::new().name("krysta-rclone-output".into()).spawn(move||{
        let mut reader=stdout;let mut result=Vec::new();let mut buf=[0u8;8192];let mut overflow=false;
        loop {let n=reader.read(&mut buf)?;if n==0{break;}
            if result.len()+n>MAX_OUTPUT as usize{overflow=true;}else if !overflow{result.extend_from_slice(&buf[..n]);}}
        if overflow{Err(std::io::Error::other("rclone output limit"))}else{Ok(result)}
    });
    let reader=match reader{
        Ok(reader)=>reader,
        Err(_)=>{let _=child.kill();let _=child.wait();return Err("Cannot start rclone output reader".into());}
    };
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
    let config=Config{binary:binary(&exe)?,cache,provider:provider.into(),managed_config:None};
    let name=format!("{}:",config.remote()?);
    let list=command(&config,&["listremotes".into()],Duration::from_secs(10),&||false)?;
    if !String::from_utf8_lossy(&list).lines().any(|l|l.trim()==name){return Err("Configured rclone remote not found".into());}
    command(&config,&["lsd".into(),name,"--max-depth".into(),"1".into()],Duration::from_secs(15),&||false)?;
    let mut batch=hydra_db::Batch::default();
    batch.put(ROOT,&config.cache).map_err(|e|e.to_string())?;
    batch.put(KEY,&config).map_err(|e|e.to_string())?;
    ctx.db.write(batch).map_err(|e|e.to_string())
}

/// A fresh private config and cache are created automatically. Google uses
/// the browser OAuth flow; Synology uses Rclone's local interactive wizard.
/// No installed binary or global Rclone config is needed.
pub fn connect_bundled(ctx:&Ctx,provider:&str,paused:&dyn Fn()->bool)->Result<(),String>{
    let _guard=LOCK.try_lock().map_err(|_|"Storage busy")?;
    if config(&ctx.db).is_some(){return Err("Disconnect previous remote first".into());}
    if paused()||hydra_core::test_mode::block("Krysta cloud setup"){return Err("Close games first".into());}
    if !matches!(provider,"google"|"synology"){return Err("Unknown cloud provider".into());}
    let data=directory(&ctx.user_data)?;
    let parent=data.parent().ok_or("Missing application data parent")?;
    let cache_parent=child_dir(parent,"Krysta Cloud Cache")?;
    let setup=child_dir(&data,"krysta-rclone")?;
    let unique=uuid::Uuid::new_v4().to_string();
    let cache=child_dir(&cache_parent,&unique)?;
    let config_file=setup.join(format!("{provider}-{unique}.conf"));
    let c=Config{binary:bundled_binary()?,cache,provider:provider.into(),managed_config:Some(config_file.clone())};
    let result:Result<(),String>=(||{
        if provider=="google"{
            command(&c,&["config".into(),"create".into(),"krysta-google".into(),"drive".into(),
                "scope".into(),"drive.file".into(),"config_is_local".into(),"true".into(),"--no-output".into()],
                Duration::from_secs(300),paused)?;
        }else{
            // Rclone prompts for the HTTPS WebDAV URL, user and password.
            // No passwords in command arguments or launcher logs.
            #[cfg(windows)] {
                use std::os::windows::process::CommandExt;
                let mut cmd=configured_command(&c)?;
                cmd.arg("config").creation_flags(0x00000010);
                let mut child=cmd.spawn().map_err(|_|"Cannot open cloud setup")?;
                let start=Instant::now();
                loop{
                    match child.try_wait(){
                        Ok(Some(status)) if status.success()=>break,
                        Ok(Some(_))=>return Err("Cloud setup cancelled".into()),
                        Ok(None) if !paused()&&start.elapsed()<Duration::from_secs(600)=>std::thread::sleep(Duration::from_millis(200)),
                        _=>{let _=child.kill();let _=child.wait();return Err("Cloud setup cancelled".into());}
                    }
                }
            }
            #[cfg(not(windows))] {return Err("Bundled Synology setup is available on Windows".into());}
        }
        let name=c.remote()?;
        let remote=format!("{name}:");
        let list=command(&c,&["listremotes".into()],Duration::from_secs(15),paused)?;
        if !String::from_utf8_lossy(&list).lines().any(|l|l.trim()==remote){return Err("Cloud setup not completed".into());}
        let redacted=command(&c,&["config".into(),"redacted".into(),name.into()],Duration::from_secs(15),paused)?;
        let redacted=String::from_utf8(redacted).map_err(|_|"Invalid cloud configuration")?;
        if !redacted.lines().any(|l|l.split_once('=').is_some_and(|(k,v)|k.trim()=="type"&&v.trim()==if provider=="google"{"drive"}else{"webdav"})){
            return Err("Wrong provider type".into());
        }
        if provider=="synology"{
            let url=redacted.lines().find_map(|l|l.split_once('=').filter(|(k,_)|k.trim()=="url").map(|(_,v)|v.trim())).ok_or("Missing WebDAV URL")?;
            let url=reqwest::Url::parse(url).map_err(|_|"Invalid WebDAV URL")?;
            if url.scheme()!="https"||url.host_str().is_none()||!url.username().is_empty()||url.password().is_some()||url.query().is_some()||url.fragment().is_some(){
                return Err("Synology requires HTTPS WebDAV".into());
            }
        }
        command(&c,&["lsd".into(),remote,"--max-depth".into(),"1".into()],Duration::from_secs(20),paused)?;
        let mut batch=hydra_db::Batch::default();
        batch.put(ROOT,&c.cache).map_err(|e|e.to_string())?;
        batch.put(KEY,&c).map_err(|e|e.to_string())?;
        ctx.db.write(batch).map_err(|e|e.to_string())
    })();
    if result.is_err(){
        let _=fs::remove_file(&config_file);
        let _=fs::remove_dir(&c.cache);
    }
    result
}

pub fn disconnect(db:&Db)->Result<(),String>{
    let _guard=LOCK.lock().map_err(|_|"Storage busy")?;
    // Retain every cached file, but remove provider and root together.
    let mut batch=hydra_db::Batch::default();batch.delete(KEY);batch.delete(ROOT);
    db.write(batch).map_err(|e|e.to_string())
}
fn checked_config(ctx:&Ctx)->Result<Option<Config>,String>{
    let Some(c)=config(&ctx.db)else{return Ok(None);};
    if let Some(file)=&c.managed_config{
        let dir=directory(&ctx.user_data.join("krysta-rclone"))?;
        let parent=directory(file.parent().ok_or("Invalid configuration path")?)?;
        let meta=fs::symlink_metadata(file).map_err(|_|"Cloud configuration missing")?;
        if parent!=dir||!meta.is_file()||meta.file_type().is_symlink(){return Err("Invalid private cloud configuration".into());}
    }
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
    let mut versions:Vec<_>=list.lines().map(|s|s.trim_end_matches('/')).filter(|s|valid_digest(s)).collect();
    versions.sort_unstable();
    if versions.windows(2).any(|w|w[0]==w[1]){return Err("Duplicate remote snapshot names".into());}
    if versions.len()>10000{return Err("Too many remote snapshots".into());}
    let game=local_game(&c,id)?;
    let stage_root=child_dir(&c.cache,".krysta-incoming")?;
    let mut count=0;
    for version in versions{
        if paused()||remaining().is_zero(){return Err("Remote transfer paused".into());}
        // A manifest is the commit marker: a partial upload without one
        // is not a snapshot and cannot block the next retry.
        let files=command(&c,&["lsf".into(),format!("{remote}/{version}"),"--files-only".into(),"--max-depth".into(),"1".into()],remaining(),paused)?;
        if !String::from_utf8_lossy(&files).lines().any(|s|s=="manifest.json"){continue;}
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
        // Upload payloads first, then the manifest as the commit marker.
        let dest=format!("{remote}/{name}");
        command(&c,&["copy".into(),path_string(&path)?,dest.clone(),"--exclude".into(),"manifest.json".into(),
            "--immutable".into(),"--checksum".into(),"--transfers".into(),"1".into(),"--max-transfer".into(),"32G".into()],
            deadline.saturating_duration_since(Instant::now()),paused)?;
        copy_file(&c,&path_string(&path.join("manifest.json"))?,&format!("{dest}/manifest.json"),deadline.saturating_duration_since(Instant::now()),paused)?;
    }
    Ok(true)
}

fn copy_file(c:&Config,src:&str,dst:&str,timeout:Duration,paused:&dyn Fn()->bool)->Result<(),String>{
    command(c,&["copyto".into(),src.into(),dst.into(),"--immutable".into(),"--checksum".into(),"--max-transfer".into(),"32G".into()],timeout,paused).map(|_|())
}
fn media_dirs(game:&Path)->Result<(PathBuf,PathBuf),String>{
    let media=child_dir(game,"media")?;
    Ok((child_dir(&media,"objects")?,child_dir(&media,"manifests")?))
}
fn manifest_name(s:&str)->bool{s.strip_suffix(".json").is_some_and(valid_digest)}
/// Runs only in the idle queue, not on the launch critical path.
pub fn sync_media(ctx:&Ctx,id:&GameId,paused:&dyn Fn()->bool)->Result<(),String>{
    let _guard=LOCK.try_lock().map_err(|_|"Storage busy")?;
    if !media_enabled(&ctx.db){return Ok(());}
    let Some(c)=checked_config(ctx)? else{return Ok(());};
    let game=local_game(&c,id)?;
    let (objects,records)=media_dirs(&game)?;
    let remote=format!("{}/media",c.remote_game(id)?);
    let deadline=Instant::now()+MEDIA_TIMEOUT;
    let remaining=||deadline.saturating_duration_since(Instant::now());
    command(&c,&["mkdir".into(),format!("{remote}/manifests")],remaining(),paused)?;
    let list=command(&c,&["lsf".into(),format!("{remote}/manifests"),"--files-only".into(),"--max-depth".into(),"1".into()],remaining(),paused)?;
    let list=String::from_utf8(list).map_err(|_|"Invalid media listing")?;
    let mut remote_names=std::collections::BTreeSet::new();
    for name in list.lines().filter(|s|manifest_name(s)){
        if !remote_names.insert(name.to_owned()){return Err("Duplicate remote media manifests".into());}
    }
    if remote_names.len()>10000{return Err("Too many remote media manifests".into());}
    // Check an immutable blob once per pass even if many histories refer
    // to it. Never reuse this in-memory verification across sync passes.
    let mut verified=std::collections::HashMap::<String,u64>::new();
    let incoming=child_dir(&c.cache,".krysta-incoming")?;
    // Download each manifest into a private staging folder. Its hash is the
    // filename, and each object's hash and size are independently checked.
    for name in &remote_names{
        if paused()||remaining().is_zero(){return Err("Media transfer paused".into());}
        let local=records.join(name);
        let stage=child_dir(&incoming,&uuid::Uuid::new_v4().to_string())?;
        let result:Result<(),String>=(||{
            let staged=stage.join(name);
            let source=if local.exists(){local.clone()}else{
                copy_file(&c,&format!("{remote}/manifests/{name}"),&path_string(&staged)?,remaining(),paused)?;
                staged.clone()
            };
            let data=media_manifest(&source,id)?;
            for f in &data.files{
                if let Some(size)=verified.get(&f.sha256){
                    if *size!=f.size{return Err("Inconsistent remote media size".into());}
                    continue;
                }
                if paused(){return Err("Media transfer paused".into());}
                let dest=objects.join(&f.sha256);
                if !dest.exists(){
                    let tmp=stage.join(&f.sha256);
                    copy_file(&c,&format!("{remote}/objects/{}",f.sha256),&path_string(&tmp)?,remaining(),paused)?;
                    verify_media_file(&tmp,f,paused)?;
                    if dest.exists(){verify_media_file(&dest,f,paused)?;}else{fs::rename(&tmp,&dest).map_err(|e|e.to_string())?;}
                }
                verify_media_file(&dest,f,paused)?;
                verified.insert(f.sha256.clone(),f.size);
            }
            if !local.exists(){fs::rename(&staged,&local).map_err(|e|e.to_string())?;}
            Ok(())
        })();
        let _=fs::remove_dir_all(&stage);
        result?;
    }
    // Upload locally generated media, blobs first. No upload of a file whose
    // manifest was not validated and no deletion of remote versions.
    let mut uploaded=0;
    let mut sent=std::collections::HashMap::<String,u64>::new();
    let mut entries=fs::read_dir(&records).map_err(|e|e.to_string())?
        .collect::<Result<Vec<_>,_>>().map_err(|e|e.to_string())?;
    entries.sort_by_key(|e|e.file_name());
    for item in entries{
        let name=item.file_name().to_string_lossy().into_owned();
        if !manifest_name(&name)||remote_names.contains(&name){continue;}
        if paused()||remaining().is_zero()||uploaded>=128{return Err("Media batch limit or pause".into());}
        let data=media_manifest(&item.path(),id)?;
        let mut seen=std::collections::HashSet::new();
        for f in &data.files{
            if !seen.insert(&f.sha256){continue;}
            if let Some(size)=sent.get(&f.sha256){
                if *size!=f.size{return Err("Inconsistent local media size".into());}
                continue;
            }
            let src=objects.join(&f.sha256);
            // Reverify immediately before uploading, independent of the
            // download pass, in case the cache changed externally.
            verify_media_file(&src,f,paused)?;
            copy_file(&c,&path_string(&src)?,&format!("{remote}/objects/{}",f.sha256),remaining(),paused)?;
            sent.insert(f.sha256.clone(),f.size);
        }
        copy_file(&c,&path_string(&item.path())?,&format!("{remote}/manifests/{name}"),remaining(),paused)?;
        uploaded+=1;
    }
    Ok(())
}

#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn fixed_provider_names(){
        let mut c=Config{binary:PathBuf::new(),cache:PathBuf::new(),provider:"google".into(),managed_config:None};
        assert_eq!(c.remote().unwrap(),"krysta-google");
        c.provider="synology".into();assert_eq!(c.remote().unwrap(),"krysta-synology");
        c.provider="remote:../../x".into();assert!(c.remote().is_err());
    }
}
