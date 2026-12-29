// Persist historic cloud UI preferences. Manual snapshots are explicitly
// selected, bounded, and copied into isolated staging before any upload.
use crate::{Backend,store::Store,google,desktop};
use serde_json::{json,Value};
use std::path::{Path,PathBuf};
use tauri::{Manager,WebviewWindow};
type Result<T>=std::result::Result<T,String>;
const NS:&str="nativeCloud";
const FOLDERS:&str="nativeCloudSaveFolders";
const KINDS:[&str;6]=["backupSaves","backupAchievements","backupScreenshots","backupRecordings","backupSouvenirs","backupArtwork"];
fn err(e:impl std::fmt::Display)->String{e.to_string()}
fn arg(args:&[Value],idx:usize)->Result<&str>{args.get(idx).and_then(Value::as_str).ok_or("Missing cloud argument".into())}
pub fn config(db:&Store)->Result<Value>{
    let value=db.get(NS,"config")?;
    Ok(if value.is_object(){value}else{json!({"provider":"hydra","autoBackup":false,"syncBeforeLaunch":false})})
}
fn selection(db:&Store,cfg:&Value,key:Option<&str>)->Result<Value>{
    let global=json!({"backupSaves":cfg["backupSaves"]!=false,"backupAchievements":cfg["backupAchievements"]!=false,"backupScreenshots":cfg["backupScreenshots"]==true,"backupRecordings":cfg["backupRecordings"]==true,"backupSouvenirs":cfg["backupSouvenirs"]!=false,"backupArtwork":false});
    let overrides=match key{Some(k)=>db.get("nativeCloudOverrides",k)?.as_object().cloned().unwrap_or_default(),None=>serde_json::Map::new()};
    let mut effective=global.clone();
    for(k,v)in &overrides{if (cfg["provider"]=="google"&&KINDS.contains(&k.as_str())||cfg["provider"]=="hydra"&&k=="backupSaves")&&v.is_boolean(){effective[k]=v.clone();}}
    effective["backupArtwork"]=json!(false);
    Ok(json!({"global":global,"overrides":overrides,"effective":effective}))
}
fn game(db:&Store,args:&[Value])->Result<(String,Value)>{
    let key=crate::library::key(arg(args,0)?,arg(args,1)?)?;
    let game=crate::library::game(db,&key)?;
    Ok((key,game))
}
fn keys(game:&Value,key:&str)->Vec<String>{
    use unicode_normalization::UnicodeNormalization;
    let title=game["title"].as_str().unwrap_or("").nfkc().collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    let mut keys=vec![];
    if !title.is_empty()&&game["shop"]!="launchbox"{keys.push(google::digest(format!("krysta-save-title-v1:{title}").as_bytes()));}
    let legacy=google::digest(key.as_bytes());if !keys.contains(&legacy){keys.push(legacy);}
    keys
}
fn normal_dir(path:&Path)->Result<PathBuf>{
    if !path.is_absolute(){return Err("Select an absolute folder".into());}
    let info=std::fs::symlink_metadata(path).map_err(err)?;
    if !info.is_dir()||unsafe_link(&info){return Err("Unsafe save folder".into());}
    let actual=std::fs::canonicalize(path).map_err(err)?;
    if actual.parent().is_none(){return Err("Select a game save folder, not a drive".into());}
    Ok(actual)
}
fn unsafe_link(info:&std::fs::Metadata)->bool{
    if info.file_type().is_symlink(){return true;}
    #[cfg(windows)]{use std::os::windows::fs::MetadataExt;if info.file_attributes()&0x400!=0{return true;}}
    false
}
fn save_dir(window:&WebviewWindow,path:&Path)->Result<PathBuf>{
    let actual=normal_dir(path)?;
    let mut roots=vec![window.path().home_dir(),window.path().document_dir(),window.path().data_dir(),window.path().local_data_dir(),window.path().app_data_dir(),window.path().desktop_dir(),window.path().download_dir()].into_iter().filter_map(|x|x.ok()).collect::<Vec<_>>();
    for v in ["SystemRoot","ProgramFiles","ProgramFiles(x86)","ProgramData"]{if let Some(p)=std::env::var_os(v){roots.push(PathBuf::from(p));}}
    for root in roots.into_iter().filter_map(|p|std::fs::canonicalize(p).ok()){
        if root.starts_with(&actual)||actual==root{return Err("Select a specific game save folder, not a profile or system folder".into());}
    }
    for p in [window.path().app_data_dir().ok(),std::env::var_os("SystemRoot").map(PathBuf::from),std::env::var_os("ProgramFiles").map(PathBuf::from),std::env::var_os("ProgramFiles(x86)").map(PathBuf::from)].into_iter().flatten(){
        if std::fs::canonicalize(p).is_ok_and(|root|actual.starts_with(root)){return Err("Unsafe save folder".into());}
    }
    Ok(actual)
}
fn scan(root:&Path)->Result<Vec<PathBuf>>{
    fn walk(root:&Path,dir:&Path,depth:u8,out:&mut Vec<PathBuf>,visits:&mut usize,total:&mut u64)->Result<()>{
        if depth>12{return Err("Save folder too deep".into());}
        for entry in std::fs::read_dir(dir).map_err(err)?{
            *visits+=1;if *visits>20_000{return Err("Save folder too broad".into());}
            let entry=entry.map_err(err)?;let path=entry.path();let info=std::fs::symlink_metadata(&path).map_err(err)?;
            if unsafe_link(&info){continue;}
            if !std::fs::canonicalize(&path).map_err(err)?.starts_with(root){return Err("File outside save folder".into());}
            if info.is_dir(){walk(root,&path,depth+1,out,visits,total)?;}
            else if info.is_file(){
                if info.len()>64*1024*1024||out.len()>=5000{return Err("Save folder exceeds snapshot limit".into());}
                *total+=info.len();if *total>5*1024*1024*1024{return Err("Snapshot exceeds 5 GB".into());}
                // Never upload executable modules from an accidentally broad save folder.
                if path.extension().and_then(|s|s.to_str()).is_some_and(|s|["exe","dll","sys","msi","bat","cmd","ps1","lnk"].contains(&s.to_ascii_lowercase().as_str())){return Err("Selected folder contains executable files; select only saves".into());}
                out.push(path);
            }
        }
        Ok(())
    }
    let mut paths=Vec::new();walk(root,root,0,&mut paths,&mut 0,&mut 0)?;paths.sort();Ok(paths)
}
fn now()->String{chrono::DateTime::<chrono::Utc>::from(std::time::SystemTime::now()).to_rfc3339()}
fn preview(window:&WebviewWindow,folder:&Path)->Result<Value>{
    let root=save_dir(window,folder)?;
    let files=scan(&root)?;
    Ok(json!({"folder":root.to_string_lossy(),"count":files.len(),"files":files.iter().take(100).map(|p|p.to_string_lossy()).collect::<Vec<_>>(),"at":now()}))
}
fn stage(window:&WebviewWindow,folder:&Path)->Result<(tempfile::TempDir,Value)>{
    let root=save_dir(window,folder)?;let files=scan(&root)?;
    if files.is_empty(){return Err("No save files in selected folder".into());}
    let temp=tempfile::tempdir().map_err(err)?;
    let mut entries=Vec::new();
    for (i,p) in files.iter().enumerate(){
        let before=std::fs::symlink_metadata(p).map_err(err)?;
        if !before.is_file()||unsafe_link(&before)||before.len()>64*1024*1024||!std::fs::canonicalize(p).map_err(err)?.starts_with(&root){return Err("Unsafe save file".into());}
        let data=std::fs::read(p).map_err(err)?;let after=std::fs::symlink_metadata(p).map_err(err)?;
        let hash=google::digest(&data);
        if before.len()!=data.len() as u64||before.modified().ok()!=after.modified().ok()||before.len()!=after.len()||hash!=google::digest(&std::fs::read(p).map_err(err)?){return Err("Save changed during snapshot".into());}
        let name=i.to_string();std::fs::write(temp.path().join(&name),&data).map_err(err)?;
        entries.push(json!({"name":name,"original":p.to_string_lossy(),"size":data.len(),"sha256":hash}));
    }
    let manifest=json!({"id":uuid::Uuid::new_v4().to_string(),"createdAt":now(),"kind":"manual","files":entries});
    Ok((temp,manifest))
}

// Target paths are independently enumerated from the confirmed local folder.
// No creation at a remote path, and every original is copied into a persistent
// safety snapshot before replacement. If any replace fails, restore originals.
fn restore_exact(window:&WebviewWindow,folder:&Path,source:&Path)->Result<()>{
    let root=save_dir(window,folder)?;
    let files=scan(&root)?;
    let manifest:Value=serde_json::from_slice(&std::fs::read(source.join("manifest.json")).map_err(err)?).map_err(err)?;
    let id=manifest["id"].as_str().ok_or("Missing restore ID")?;
    google::verify_manifest(&manifest,id)?;
    let mut plans=Vec::<(PathBuf,PathBuf,String)>::new();
    let mut seen=std::collections::HashSet::new();
    for row in manifest["files"].as_array().unwrap(){
        let original=row["original"].as_str().ok_or("Missing original path")?;
        let path=files.iter().find(|p|same_path(p,Path::new(original))).ok_or("Backup is from a different save folder or a missing file. Export recovery instead.")?;
        if !seen.insert(path.clone()){return Err("Duplicate restore target".into());}
        let media=source.join(row["name"].as_str().unwrap());
        let hash=google::digest(&std::fs::read(&media).map_err(err)?);
        if row["sha256"].as_str()!=Some(hash.as_str()){return Err("Invalid recovery checksum".into());}
        let original_hash=google::digest(&std::fs::read(path).map_err(err)?);
        if let Some(expected)=row["previousSha256"].as_str(){if expected!=original_hash{return Err("Local save changed during confirmation; retry restore".into());}}
        plans.push((path.clone(),media,original_hash));
    }
    let safety=window.path().app_data_dir().map_err(err)?.join("pre-restore-backups").join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&safety).map_err(err)?;
    let mut records=Vec::new();
    for (i,(dst,_,hash)) in plans.iter().enumerate(){
        let bytes=std::fs::read(dst).map_err(err)?;
        if google::digest(&bytes)!=*hash{return Err("Local save changed before restore".into());}
        std::fs::write(safety.join(i.to_string()),bytes).map_err(err)?;
        records.push(json!({"name":i.to_string(),"original":dst.to_string_lossy(),"sha256":hash}));
    }
    std::fs::write(safety.join("manifest.json"),json!({"kind":"before-restore","createdAt":now(),"files":records}).to_string()).map_err(err)?;
    let mut changed:Vec<usize>=Vec::new();
    let apply=(||->Result<()>{
        for (i,(dst,src,hash)) in plans.iter().enumerate(){
            let info=std::fs::symlink_metadata(dst).map_err(err)?;
            if unsafe_link(&info)||!info.is_file()||!std::fs::canonicalize(dst).map_err(err)?.starts_with(&root)||google::digest(&std::fs::read(dst).map_err(err)?)!=*hash{return Err("Local save changed before restore".into());}
            let parent=dst.parent().ok_or("Invalid restore destination")?;
            let mut temp=tempfile::NamedTempFile::new_in(parent).map_err(err)?;
            use std::io::Write;
            temp.write_all(&std::fs::read(src).map_err(err)?).map_err(err)?;
            temp.as_file().sync_all().map_err(err)?;
            temp.persist(dst).map_err(err)?;
            changed.push(i);
        }
        Ok(())
    })();
    if let Err(e)=apply{
        let mut rollback_ok=true;
        for i in changed.into_iter().rev(){
            let dst=&plans[i].0;
            let rollback=(||->Result<()>{
                if !std::fs::canonicalize(dst).map_err(err)?.starts_with(&root){return Err("Unsafe rollback target".into());}
                let mut temp=tempfile::NamedTempFile::new_in(dst.parent().ok_or("Missing rollback parent")?).map_err(err)?;
                use std::io::Write;
                temp.write_all(&std::fs::read(safety.join(i.to_string())).map_err(err)?).map_err(err)?;
                temp.as_file().sync_all().map_err(err)?;
                temp.persist(dst).map_err(err)?;Ok(())
            })();
            if rollback.is_err(){rollback_ok=false;}
        }
        return Err(format!("{e}. {} Safety backup: {}",if rollback_ok{"Previous saves restored."}else{"Rollback incomplete; use safety backup."},safety.display()));
    }
    Ok(())
}
// Map only single-root default Hydra snapshots onto existing files inside
// the game folder explicitly selected by the user. Never use a cloud rawPath
// as an OS destination, and never create/delete files during recovery.
fn hydra_targets(root:&Path,local:&[PathBuf],manifest:&Value)->Result<Vec<PathBuf>>{
    let variants=manifest["variants"].as_array().ok_or("Invalid Hydra variants")?;
    let rows=manifest["files"].as_array().filter(|v|!v.is_empty()).ok_or("No Hydra save files")?;
    if variants.len()!=1||variants[0]["kind"]!="default"{return Err("Hydra restore supports a single default save variant; export recovery for account-specific or multiple variants".into());}
    let raw=rows[0]["rawPath"].as_str().ok_or("Invalid Hydra save root")?;
    let mut matched=Vec::new();let mut seen=std::collections::HashSet::new();
    for row in rows{
        if row["rawPath"]!=raw||row["variantId"]!=variants[0]["variantId"]{return Err("Multiple Hydra save roots; export recovery instead".into());}
        let relative=row["relativePath"].as_str().ok_or("Invalid Hydra relative path")?;
        if relative.is_empty()||relative.contains(['\\',':'])||relative.split('/').any(|p|p.is_empty()||p=="."||p==".."){return Err("Unsafe Hydra relative path".into());}
        if row["sizeBytes"].as_u64().is_none_or(|v|v>64*1024*1024){return Err("Hydra file exceeds 64 MB restore limit; export recovery instead".into());}
        let mut candidates=local.iter().filter(|path|path.strip_prefix(root).ok().and_then(|p|p.to_str()).is_some_and(|p|{
            let p=p.replace('\\',"/");
            #[cfg(windows)]{p.eq_ignore_ascii_case(relative)}
            #[cfg(not(windows))]{p==relative}
        }));
        let dst=candidates.next().ok_or("Save destination not recognized: create local saves first, or export recovery")?;
        if candidates.next().is_some()||!seen.insert(dst.clone()){return Err("Ambiguous Hydra save destination".into());}
        matched.push(dst.clone());
    }
    Ok(matched)
}
fn hydra_restore_stage(window:&WebviewWindow,folder:&Path,source:&Path)->Result<(tempfile::TempDir,Value,String,usize)>{
    let root=save_dir(window,folder)?;let local=scan(&root)?;
    let export:Value=serde_json::from_slice(&std::fs::read(source.join("manifest.json")).map_err(err)?).map_err(err)?;
    if export["format"]!="krysta-hydra-recovery-v1"{return Err("Invalid Hydra recovery format".into());}
    let manifest=&export["manifest"];let targets=hydra_targets(&root,&local,manifest)?;
    let entries=export["entries"].as_array().filter(|v|v.len()==targets.len()).ok_or("Invalid Hydra recovery entries")?;
    let rows=manifest["files"].as_array().ok_or("Invalid Hydra recovery manifest")?;
    let stage=tempfile::tempdir().map_err(err)?;let mut files=Vec::new();
    for (i,dst) in targets.iter().enumerate(){
        let name=format!("{i:05}.saveblob");let row=&rows[i];
        if entries[i]["name"]!=name||entries[i]["file"]!=*row{return Err("Hydra recovery entry mismatch".into());}
        let data=std::fs::read(source.join(name)).map_err(err)?;
        let hash=google::digest(&data);
        if row["hash"]!=hash||row["sizeBytes"]!=data.len() as u64{return Err("Hydra recovery checksum mismatch".into());}
        let name=i.to_string();std::fs::write(stage.path().join(&name),data).map_err(err)?;
        let info=std::fs::symlink_metadata(dst).map_err(err)?;
        if unsafe_link(&info)||!info.is_file()||info.len()>64*1024*1024||!std::fs::canonicalize(dst).map_err(err)?.starts_with(&root){return Err("Unsafe local restore target".into());}
        let previous=google::digest(&std::fs::read(dst).map_err(err)?);
        files.push(json!({"name":name,"original":dst.to_string_lossy(),"size":row["sizeBytes"],"sha256":hash,"previousSha256":previous}));
    }
    let out=json!({"id":uuid::Uuid::new_v4().to_string(),"createdAt":now(),"files":files});
    std::fs::write(stage.path().join("manifest.json"),serde_json::to_vec(&out).map_err(err)?).map_err(err)?;
    Ok((stage,export["summary"].clone(),rows[0]["rawPath"].as_str().unwrap_or("").to_owned(),targets.len()))
}

// Encode a user-selected profile folder in the original portable custom-path
// convention. No user name, drive path, store-account segment, or absolute
// location is sent to Hydra. Other roots require verified recovery export.
fn hydra_raw(window:&WebviewWindow,root:&Path)->Result<String>{
    use unicode_normalization::UnicodeNormalization;
    let mut bases=vec![
        ("<winDocuments>",window.path().document_dir()),
        ("<winLocalAppData>",window.path().local_data_dir()),
        ("<winAppData>",window.path().data_dir()),
        ("<home>",window.path().home_dir()),
    ].into_iter().filter_map(|(token,path)|Some((token,std::fs::canonicalize(path.ok()?).ok()?))).collect::<Vec<_>>();
    bases.sort_by_key(|(_,p)|std::cmp::Reverse(p.components().count()));
    for (token,base) in bases{
        let Ok(relative)=root.strip_prefix(&base)else{continue;};
        let suffix=relative.to_str().ok_or("Unsupported Hydra save path")?.replace('\\',"/").nfc().collect::<String>();
        if suffix.is_empty()||suffix.len()>1024||suffix.chars().any(char::is_control)||suffix.contains(['<','>',':','*','?','[',']','{','}'])||
            suffix.split('/').any(|p|p.is_empty()||p=="."||p==".."||p.ends_with(['.',' '])||p.eq_ignore_ascii_case("userdata")||(p.len()>=8&&p.bytes().all(|c|c.is_ascii_digit()))){
            return Err("Hydra first backup supports portable non-account-specific profile folders only".into());
        }
        // Reject reparse points instead of silently publishing an incomplete
        // initial snapshot. The ordinary bounded scan still verifies files.
        fn no_links(dir:&Path,depth:u8,visits:&mut usize)->Result<()>{
            if depth>12{return Err("Save folder too deep".into());}
            for entry in std::fs::read_dir(dir).map_err(err)?{
                *visits+=1;if *visits>20_000{return Err("Save folder too broad".into());}
                let path=entry.map_err(err)?.path();let meta=std::fs::symlink_metadata(&path).map_err(err)?;
                if unsafe_link(&meta){return Err("Hydra backup refuses linked files or folders".into());}
                if meta.is_dir(){no_links(&path,depth+1,visits)?;}
                else if !meta.is_file(){return Err("Unsupported save filesystem entry".into());}
            }Ok(())
        }
        no_links(root,0,&mut 0)?;
        return Ok(format!("<custom><windows>{token}/{suffix}"));
    }
    Err("Hydra first backup supports a dedicated folder within the user profile only".into())
}

fn same_path(a:&Path,b:&Path)->bool{
    // Path is compared as data, never used to open a file from the manifest.
    #[cfg(windows)]{let a=a.to_string_lossy();let b=b.to_string_lossy();a.trim_start_matches(r"\\?\").eq_ignore_ascii_case(b.trim_start_matches(r"\\?\"))}
    #[cfg(not(windows))]{a==b}
}

fn manifests_equal(a:&Value,b:&Value)->bool{
    let (Some(a),Some(b))=(a["files"].as_array(),b["files"].as_array())else{return false;};
    !a.is_empty()&&a.len()==b.len()&&a.iter().all(|l|l["sha256"].as_str().is_some()&&b.iter().any(|r|l["original"]==r["original"]&&l["size"]==r["size"]&&l["sha256"]==r["sha256"]))
}
async fn latest(state:&Backend,keys:&[String])->Result<Option<Value>>{
    let mut snapshots=Vec::new();
    for key in keys{snapshots.extend(state.google.snapshots(key).await?);}
    snapshots.sort_by(|a,b|b["createdAt"].as_str().cmp(&a["createdAt"].as_str()));
    Ok(snapshots.into_iter().next())
}
fn receipt_key(identity:&str,key:&str)->String{format!("{identity}:{key}")}
fn set_receipt(state:&Backend,key:&str,manifest:&Value)->Result<()>{
    let identity=state.google.identity()?;let db=state.store.lock().map_err(err)?;
    db.put("nativeCloudReceipts",&receipt_key(&identity,key),&manifest["id"])
}
// Hydra receipts are scoped to a verified account, game and local folder.
// They are never inferred from timestamps. Only verified matching snapshots
// or explicitly committed updates can establish a baseline.
fn hydra_receipt_key(identity:&str,key:&str,root:&Path)->String{
    google::digest(format!("hydra-receipt-v1\0{identity}\0{key}\0{}",root.to_string_lossy()).as_bytes())
}
fn put_hydra_receipt(state:&Backend,identity:&str,key:&str,root:&Path,head:&Value)->Result<()>{
    let db=state.store.lock().map_err(err)?;
    db.put("nativeHydraReceipts",&hydra_receipt_key(identity,key,root),&json!({"id":head["id"],"version":head["version"],"aggregateHash":head["aggregateHash"]}))
}
fn get_hydra_receipt(state:&Backend,identity:&str,key:&str,root:&Path)->Result<Value>{
    let db=state.store.lock().map_err(err)?;
    db.get("nativeHydraReceipts",&hydra_receipt_key(identity,key,root))
}
fn hydra_backup_dir(window:&WebviewWindow)->Result<PathBuf>{
    let app=window.path().app_data_dir().map_err(err)?;
    std::fs::create_dir_all(&app).map_err(err)?;
    let app=normal_dir(&app)?;
    let backup=app.join("pre-cloud-update-backups");std::fs::create_dir_all(&backup).map_err(err)?;
    let backup=normal_dir(&backup)?;
    if !backup.starts_with(&app)||backup==app{return Err("Unsafe Hydra backup folder".into());}Ok(backup)
}
#[derive(Debug,PartialEq,Eq)]
enum HydraPlan{Same,Push,Pull,Conflict}
fn hydra_plan(receipt:&Value,active:&Value,local_hash:&Value)->HydraPlan{
    if local_hash.as_str().is_none()||active["aggregateHash"].as_str().is_none(){return HydraPlan::Conflict;}
    if local_hash==&active["aggregateHash"]{return HydraPlan::Same;}
    if receipt["aggregateHash"].as_str().is_none()||receipt["id"].as_str().is_none()||receipt["id"]!=active["id"]{return HydraPlan::Conflict;}
    let (Some(old),Some(current))=(receipt["version"].as_u64(),active["version"].as_u64())else{return HydraPlan::Conflict;};
    if old==0||current<old{return HydraPlan::Conflict;}
    if current==old&&receipt["aggregateHash"]==active["aggregateHash"]{return HydraPlan::Push;}
    if current>old&&local_hash==&receipt["aggregateHash"]{return HydraPlan::Pull;}
    HydraPlan::Conflict
}
async fn stage_hydra(window:&WebviewWindow,folder:&str)->Result<(PathBuf,String,tempfile::TempDir,Value)>{
    let win=window.clone();let folder=folder.to_owned();
    tauri::async_runtime::spawn_blocking(move||{
        let root=save_dir(&win,Path::new(&folder))?;let raw=hydra_raw(&win,&root)?;let (temp,manifest)=stage(&win,&root)?;
        Ok((root,raw,temp,manifest))
    }).await.map_err(err)?
}
async fn hydra_auto(window:&WebviewWindow,state:&Backend,key:&str,game:&Value,folder:&str,before:bool)->Result<&'static str>{
    use crate::hydra_recovery as hydra;
    let shop=game["shop"].as_str().ok_or("Missing game shop")?;let id=game["objectId"].as_str().ok_or("Missing game id")?;
    if !["steam","epic"].contains(&shop){return Ok("skipped");}
    state.hydra.me().await?;
    let identity=state.hydra.owner_scope().await.ok_or("Sign in to Hydra Cloud")?;
    let Some((head,remote))=hydra::metadata_owned(state,shop,id,&identity).await? else{return Ok("skipped");};
    let (root,raw,staged,local)=stage_hydra(window,folder).await?;
    let (proposal,_,_)=hydra::build_proposal(shop,id,&raw,&root,staged.path(),&local).await?;
    let names=proposal["files"].as_array().ok_or("Invalid local Hydra files")?.iter().filter_map(|v|v["relativePath"].as_str().map(str::to_owned)).collect::<Vec<_>>();
    if !hydra::replacement_eligible(&head,&remote,shop,id,&raw,&names){return Err("SAVE_CONFLICT: Hydra save layout requires manual recovery".into());}
    let receipt=get_hydra_receipt(state,&identity.1,key,&root)?;
    match hydra_plan(&receipt,&head,&proposal["snapshotHash"]){
        HydraPlan::Same=>{
            hydra::check_current(state,shop,id,&head,&identity).await?;
            put_hydra_receipt(state,&identity.1,key,&root,&head)?;Ok("skipped")
        }
        HydraPlan::Push if !before=>{
            no_game_running(state)?;
            let backup=hydra_backup_dir(window)?;
            let (committed,path)=hydra::upload_update(state,shop,id,&raw,&root,staged.path(),&local,identity.clone(),&head,&backup).await?;
            put_hydra_receipt(state,&identity.1,key,&root,&committed)?;
            Ok(if path.is_some(){"saved"}else{"skipped"})
        }
        HydraPlan::Pull if before=>{
            if names.len()!=remote["files"].as_array().map(Vec::len).unwrap_or(0){return Err("SAVE_CONFLICT: Hydra file set changed; restore manually".into());}
            let temp=tempfile::tempdir().map_err(err)?;let version=head["id"].as_str().ok_or("Invalid Hydra snapshot")?;
            let (source,download_identity)=hydra::download(state,shop,id,version,temp.path()).await?;
            if download_identity!=identity{return Err("Hydra account changed".into());}
            let win=window.clone();let folder_owned=folder.to_owned();
            let (restore,downloaded,_,_)=tauri::async_runtime::spawn_blocking(move||hydra_restore_stage(&win,Path::new(&folder_owned),&source)).await.map_err(err)??;
            hydra::selected_head(&downloaded,&head)?;
            let (current_root,current_raw,current_stage,current_local)=stage_hydra(window,folder).await?;
            let (current,_,_)=hydra::build_proposal(shop,id,&current_raw,&current_root,current_stage.path(),&current_local).await?;
            if current_root!=root||current["snapshotHash"]!=proposal["snapshotHash"]{return Err("SAVE_CONFLICT: Local saves changed during download".into());}
            hydra::check_current(state,shop,id,&head,&identity).await?;
            no_game_running(state)?;
            let win=window.clone();let folder_owned=folder.to_owned();
            tauri::async_runtime::spawn_blocking(move||restore_exact(&win,Path::new(&folder_owned),restore.path())).await.map_err(err)??;
            let (actual_root,actual_raw,actual_stage,actual_local)=stage_hydra(window,folder).await?;
            let (actual,_,_)=hydra::build_proposal(shop,id,&actual_raw,&actual_root,actual_stage.path(),&actual_local).await?;
            if actual_root!=root||actual["snapshotHash"]!=head["aggregateHash"]{return Err("Hydra restore could not be verified; local safety backup retained".into());}
            hydra::check_current(state,shop,id,&head,&identity).await?;
            put_hydra_receipt(state,&identity.1,key,&root,&head)?;
            Ok("restored")
        }
        _=>Err("SAVE_CONFLICT: Hydra local and cloud saves require manual comparison or backup/restore".into())
    }
}

pub async fn before_launch(window:&WebviewWindow,state:&Backend,key:&str)->Result<()>{
    let (cfg,game,folder,enabled)={let db=state.store.lock().map_err(err)?;let cfg=config(&db)?;let game=crate::library::game(&db,key)?;let folder=db.get(FOLDERS,key)?;let enabled=selection(&db,&cfg,Some(key))?["effective"]["backupSaves"]==true;(cfg,game,folder,enabled)};
    if !["google","hydra"].contains(&cfg["provider"].as_str().unwrap_or(""))||cfg["syncBeforeLaunch"]!=true||!enabled{return Ok(());}
    let Some(folder)=folder.as_str().map(str::to_owned)else{return Ok(());};
    if cfg["provider"]=="hydra"{hydra_auto(window,state,key,&game,&folder,true).await?;return Ok(());}
    let win=window.clone();let (_temp,local)=tauri::async_runtime::spawn_blocking(move||stage(&win,Path::new(&folder))).await.map_err(err)??;
    if let Some(remote)=latest(state,&keys(&game,key)).await?{
        if !manifests_equal(&local,&remote){return Err("SAVE_CONFLICT: Lokalne i zdalne zapisy są różne. Wybierz kopię ręcznie przed uruchomieniem gry.".into());}
        set_receipt(state,key,&remote)?;
    }
    Ok(())
}
async fn auto_exit(window:&WebviewWindow,state:&Backend,key:&str)->Result<&'static str>{
    let _guard=state.cloud_busy.try_lock().map_err(|_|"Cloud operation already running")?;
    no_game_running(state)?;
    let (cfg,game,folder,enabled)={let db=state.store.lock().map_err(err)?;let cfg=config(&db)?;let game=crate::library::game(&db,key)?;let folder=db.get(FOLDERS,key)?;let enabled=selection(&db,&cfg,Some(key))?["effective"]["backupSaves"]==true;(cfg,game,folder,enabled)};
    if !["google","hydra"].contains(&cfg["provider"].as_str().unwrap_or(""))||cfg["autoBackup"]!=true||!enabled{return Ok("skipped");}
    let Some(folder)=folder.as_str().map(str::to_owned)else{return Ok("skipped");};
    if cfg["provider"]=="hydra"{return hydra_auto(window,state,key,&game,&folder,false).await;}
    let win=window.clone();let (staged,manifest)=tauri::async_runtime::spawn_blocking(move||stage(&win,Path::new(&folder))).await.map_err(err)??;
    let keys=keys(&game,key);
    if let Some(remote)=latest(state,&keys).await?{
        if manifests_equal(&manifest,&remote){set_receipt(state,key,&remote)?;return Ok("skipped");}
        let identity=state.google.identity()?;
        let expected={let db=state.store.lock().map_err(err)?;db.get("nativeCloudReceipts",&receipt_key(&identity,key))?};
        if expected!=remote["id"]{return Err("SAVE_CONFLICT: Google Drive changed independently; choose a version manually".into());}
    }
    no_game_running(state)?;
    state.google.upload_snapshot(&keys[0],game["title"].as_str().unwrap_or("Game"),&manifest,staged.path()).await?;
    set_receipt(state,key,&manifest)?;
    Ok("saved")
}
pub fn start_worker(app:tauri::AppHandle){
    if std::env::var_os("KRYSTA_SMOKE_REPORT_PATH").is_some(){return;}
    tauri::async_runtime::spawn(async move{
        let mut previous=std::collections::HashSet::<String>::new();
        let mut pending=std::collections::HashSet::<String>::new();
        loop{
            tokio::time::sleep(std::time::Duration::from_secs(3)).await;
            let state=app.state::<Backend>();
            let current=match state.processes.lock(){Ok(p)=>p.owned_games().into_iter().map(|(key,_)|key).collect::<std::collections::HashSet<_>>(),Err(_)=>continue};
            let auto=match state.store.lock(){Ok(db)=>config(&db).is_ok_and(|c|["google","hydra"].contains(&c["provider"].as_str().unwrap_or(""))&&c["autoBackup"]==true),Err(_)=>false};
            if auto{pending.extend(previous.difference(&current).cloned());}else{pending.clear();}
            previous=current;
            if !previous.is_empty()||!auto{continue;}
            let Some(key)=pending.iter().next().cloned()else{continue;};
            let Some(window)=app.get_webview_window("main")else{continue;};
            let status=match auto_exit(&window,&state,&key).await{
                Ok(code)=>json!({"state":code,"at":now()}),
                Err(e) if e=="Cloud operation already running"=>continue,
                Err(e)=>json!({"state":"error","at":now(),"message":e})
            };
            pending.remove(&key);
            if let Ok(db)=state.store.lock(){let _=db.put("nativeCloudAutoStatus",&key,&status);};
        }
    });
}
fn history_row(m:&Value,location:&str)->Value{
    let files=m["files"].as_array().expect("verified manifest");
    json!({"id":m["id"],"createdAt":m["createdAt"],"files":files.len(),"sizeBytes":files.iter().filter_map(|f|f["size"].as_u64()).sum::<u64>(),"kind":m["kind"],"location":location})
}
fn no_game_running(state:&Backend)->Result<()>{
    let processes=state.processes.lock().map_err(err)?;
    if processes.rows().as_array().is_some_and(|r|!r.is_empty()){return Err("Close running games before backing up saves".into());}
    Ok(())
}
pub async fn handle(window:&WebviewWindow,state:&Backend,channel:&str,args:&[Value])->Result<Value>{
    let _guard=state.cloud_busy.try_lock().map_err(|_|"Cloud operation already running")?;
    match channel{
        "krysta:cloud-account-status"=>state.google.status(),
        "krysta:cloud-google-connect"|"krysta:cloud-google-connect-json"=>state.google.connect(window.clone(),channel.ends_with("-json")).await,
        "krysta:cloud-google-test"=>state.google.test().await,
        "krysta:cloud-account-disconnect" if arg(args,0)?=="google"=>state.google.disconnect().await,
        "krysta:cloud-config"=>{let db=state.store.lock().map_err(err)?;config(&db)},
        "krysta:cloud-provider"=>{
            let provider=arg(args,0)?;
            if !["hydra","google","local","synology"].contains(&provider){return Err("Invalid cloud provider".into());}
            let db=state.store.lock().map_err(err)?;let old=config(&db)?;
            if old["provider"]==provider{return Ok(old);}
            let next=json!({"provider":provider,"autoBackup":false,"syncBeforeLaunch":false});
            db.put(NS,"config",&next)?;Ok(next)
        }
        "krysta:cloud-selection"|"krysta:cloud-game-selection"=>{
            let db=state.store.lock().map_err(err)?;let cfg=config(&db)?;
            let key=if args.first().and_then(Value::as_str).is_some(){Some(game(&db,args)?.0)}else{None};
            if channel=="krysta:cloud-game-selection"{
                let key=key.as_deref().ok_or("Missing game")?;let kind=arg(args,2)?;
                if !(cfg["provider"]=="google"&&KINDS.contains(&kind)||cfg["provider"]=="hydra"&&kind=="backupSaves"){return Err("Invalid cloud sync selection".into());}
                let value=args.get(3).ok_or("Missing sync selection")?;
                let mut overrides=db.get("nativeCloudOverrides",key)?.as_object().cloned().unwrap_or_default();
                if value.is_null(){overrides.remove(kind);}else if value.is_boolean(){overrides.insert(kind.to_owned(),value.clone());}else{return Err("Invalid sync selection".into());}
                db.put("nativeCloudOverrides",key,&json!(overrides))?;
            }
            selection(&db,&cfg,key.as_deref())
        }
        "krysta:cloud-media"|"krysta:cloud-auto"|"krysta:cloud-sync-before-launch"=>{
            let (field,val)=if channel=="krysta:cloud-media"{(arg(args,0)?,args.get(1))}else if channel=="krysta:cloud-auto"{("autoBackup",args.first())}else{("syncBeforeLaunch",args.first())};
            let enabled=val.and_then(Value::as_bool).ok_or("Invalid cloud preference")?;
            if !KINDS.contains(&field)&&field!="autoBackup"&&field!="syncBeforeLaunch"{return Err("Invalid cloud preference".into());}
            if enabled&&["autoBackup","syncBeforeLaunch"].contains(&field){
                let current={let db=state.store.lock().map_err(err)?;config(&db)?};
                if current["provider"]=="hydra"{
                    if state.hydra.me().await?.is_null()||state.hydra.owner_scope().await.is_none(){return Err("Sign in to Hydra Cloud first".into());}
                    let win=window.clone();
                    let message=if field=="autoBackup"{"Włączyć automatyczne kopie Hydra po zakończeniu śledzonej gry? Tylko po ręcznym utworzeniu lub porównaniu zgodnej kopii. Krysta zachowa poprzednią kopię lokalnie i przerwie operację przy konflikcie."}else{"Włączyć synchronizację Hydra przed uruchomieniem gry? Krysta przywróci tylko zgodny zestaw plików, jeśli lokalne zapisy nie zmieniły się od potwierdzonej kopii. Przy konflikcie wstrzyma uruchomienie. Zamknij gry uruchomione poza Krystą."};
                    if !tauri::async_runtime::spawn_blocking(move||confirm(win,message.into())).await.map_err(err)?{return Ok(current);}
                }else if current["provider"]!="google"||state.google.status()?["google"]!=true{return Err("Connect Google Drive first".into());}
                else if field=="autoBackup"{
                    let win=window.clone();
                    let approved=tauri::async_runtime::spawn_blocking(move||confirm(win,"Włączyć automatyczne kopie wybranych folderów zapisów gier po zakończeniu rozgrywki? Krysta zachowa historię i zatrzyma się przy konflikcie. Kopie multimediów i osiągnięć nie są jeszcze automatyczne.".into())).await.map_err(err)?;
                    if !approved{return Ok(current);}
                }
            }
            let db=state.store.lock().map_err(err)?;let mut cfg=config(&db)?;
            if KINDS.contains(&field)&&cfg["provider"]!="google"{return Err("Select Google Drive".into());}
            cfg[field]=json!(enabled);db.put(NS,"config",&cfg)?;Ok(cfg)
        }
        "krysta:cloud-auto-status"=>{let db=state.store.lock().map_err(err)?;let (key,_)=game(&db,args)?;db.get("nativeCloudAutoStatus",&key)}
        "krysta:cloud-indicator"=>{
            let db=state.store.lock().map_err(err)?;let cfg=config(&db)?;
            let (key,_)=game(&db,args)?;
            let enabled=selection(&db,&cfg,Some(&key))?["effective"]["backupSaves"]==true;
            Ok(json!({"provider":cfg["provider"],"state":if !enabled{"disabled"}else{"unavailable"},"reason":"automatic-sync-not-verified"}))
        }
        "krysta:save-folder-status"=>{
            let db=state.store.lock().map_err(err)?;let (key,_)=game(&db,args)?;
            Ok(json!({"folder":db.get(FOLDERS,&key)?,"preview":db.get("nativeCloudSavePreviews",&key)?}))
        }
        "krysta:save-folder-change"=>{
            no_game_running(state)?;
            let (key,old)={let db=state.store.lock().map_err(err)?;let(k,_)=game(&db,args)?;let old=db.get(FOLDERS,&k)?;(k,old)};
            let action=arg(args,2)?;
            let value=if action=="reset"{Value::Null}else if action=="choose"{
                let win=window.clone();let paths=tauri::async_runtime::spawn_blocking(move||desktop::choose(win,json!({"title":"Wybierz wyłącznie folder zapisów tej gry","properties":["openDirectory"],"defaultPath":old}))).await.map_err(err)??;
                let Some(path)=paths.first()else{let db=state.store.lock().map_err(err)?;return Ok(json!({"folder":db.get(FOLDERS,&key)?}));};
                let folder=save_dir(window,Path::new(path))?;
                let details=preview(window,&folder)?;
                let win=window.clone();let msg=format!("Wybrany folder: {}\nWykryte pliki: {}\nPliki mogą zostać wysłane do wybranej chmury. Czy użyć tego folderu?",folder.display(),details["count"]);
                let approved=tauri::async_runtime::spawn_blocking(move||confirm(win,msg)).await.map_err(err)?;
                if !approved{let db=state.store.lock().map_err(err)?;return Ok(json!({"folder":db.get(FOLDERS,&key)?}));}
                json!(folder.to_string_lossy())
            }else{return Err("Invalid save folder action".into());};
            let db=state.store.lock().map_err(err)?;db.put(FOLDERS,&key,&value)?;db.del("nativeCloudSavePreviews",&key)?;
            Ok(json!({"folder":value}))
        }
        "krysta:save-folder-open"=>{
            let folder=PathBuf::from(arg(args,2)?);let db=state.store.lock().map_err(err)?;let (key,_)=game(&db,args)?;
            let preview=db.get("nativeCloudSavePreviews",&key)?;
            let allowed=preview["files"].as_array().is_some_and(|files|files.iter().filter_map(Value::as_str).any(|s|Path::new(s).parent().is_some_and(|p|same_path(p,&folder))));
            if !allowed{return Ok(json!(false));}
            let actual=normal_dir(&folder)?;open::that(actual).map_err(err)?;Ok(json!(true))
        }
        "krysta:save-folder-scan"=>{
            no_game_running(state)?;
            let (key,folder)={let db=state.store.lock().map_err(err)?;let(k,_)=game(&db,args)?;let folder=db.get(FOLDERS,&k)?.as_str().map(str::to_owned).ok_or("Choose the game's save folder first")?;(k,folder)};
            let win=window.clone();let result=tauri::async_runtime::spawn_blocking(move||preview(&win,Path::new(&folder))).await.map_err(err)??;
            let db=state.store.lock().map_err(err)?;db.put("nativeCloudSavePreviews",&key,&result)?;Ok(result)
        }
        "krysta:cloud-restore"=>{
            no_game_running(state)?;
            let (key,game,cfg,folder)={let db=state.store.lock().map_err(err)?;let(k,g)=game(&db,args)?;let cfg=config(&db)?;let f=db.get(FOLDERS,&k)?;(k,g,cfg,f)};
            let folder=folder.as_str().ok_or("Choose the game's save folder first")?.to_owned();
            let id=arg(args,2)?.to_owned();let temp=tempfile::tempdir().map_err(err)?;
            if cfg["provider"]=="hydra"{
                let shop=arg(args,0)?;let object_id=arg(args,1)?;
                let (source,identity)=crate::hydra_recovery::download(state,shop,object_id,&id,temp.path()).await?;
                let win=window.clone();let target=folder.clone();
                let (staged,summary,raw,count)=tauri::async_runtime::spawn_blocking(move||hydra_restore_stage(&win,Path::new(&target),&source)).await.map_err(err)??;
                let win=window.clone();
                let msg=format!("Przywrócić {count} istniejących plików zapisów Hydra Cloud?\\nFolder źródłowy w kopii: {raw}\\nWybrany folder lokalny: {folder}\\nZamknij grę przed kontynuacją. Krysta zachowa lokalną kopię bezpieczeństwa. Inne pliki nie zostaną zmienione.");
                if !tauri::async_runtime::spawn_blocking(move||confirm(win,msg)).await.map_err(err)?{return Ok(json!(false));}
                crate::hydra_recovery::check_current(state,shop,object_id,&summary,&identity).await?;
                no_game_running(state)?;
                let win=window.clone();tauri::async_runtime::spawn_blocking(move||restore_exact(&win,Path::new(&folder),staged.path())).await.map_err(err)??;
                return Ok(json!(true));
            }
            if cfg["provider"]!="google"{return Err("Select Google Drive or Hydra Cloud".into());}
            state.google.export_snapshot(&keys(&game,&key),&id,temp.path()).await?;
            let source=temp.path().join(format!("Krysta-Recovery-{id}"));
            let win=window.clone();let msg="Przywrócić zapisy z tej kopii Google Drive? Zmienione pliki zostaną zastąpione wyłącznie w wybranym folderze zapisów. Krysta zachowa lokalną kopię bezpieczeństwa.".to_owned();
            if !tauri::async_runtime::spawn_blocking(move||confirm(win,msg)).await.map_err(err)?{return Ok(json!(false));}
            no_game_running(state)?;
            let win=window.clone();tauri::async_runtime::spawn_blocking(move||{let _temp=temp;restore_exact(&win,Path::new(&folder),&source)}).await.map_err(err)??;
            set_receipt(state,&key,&json!({"id":id}))?;
            Ok(json!(true))
        }
        "krysta:cloud-recovery-export"=>{
            no_game_running(state)?;
            let (key,game,cfg)={let db=state.store.lock().map_err(err)?;let(k,g)=game(&db,args)?;(k,g,config(&db)?)};
            if !["google","hydra"].contains(&cfg["provider"].as_str().unwrap_or("")){return Err("Select Google Drive or Hydra Cloud".into());}
            let id=arg(args,2)?.to_owned();let win=window.clone();
            let paths=tauri::async_runtime::spawn_blocking(move||desktop::choose(win,json!({"title":"Wybierz folder odzyskiwania zapisów","properties":["openDirectory","createDirectory"]}))).await.map_err(err)??;
            let Some(path)=paths.first()else{return Ok(json!(false));};
            let root=normal_dir(Path::new(path))?;
            if cfg["provider"]=="hydra"{return crate::hydra_recovery::export(state,arg(args,0)?,arg(args,1)?,&id,&root).await;}
            state.google.export_snapshot(&keys(&game,&key),&id,&root).await
        }
        "krysta:cloud-compare"=>{
            no_game_running(state)?;
            let (key,game,cfg,folder)={let db=state.store.lock().map_err(err)?;let(k,g)=game(&db,args)?;let cfg=config(&db)?;let f=db.get(FOLDERS,&k)?;(k,g,cfg,f)};
            if cfg["provider"]=="hydra"{
                let folder=folder.as_str().ok_or("Choose the game's save folder first")?.to_owned();
                state.hydra.me().await?;
                let identity=state.hydra.owner_scope().await.ok_or("Sign in to Hydra Cloud")?;
                let shop=arg(args,0)?.to_owned();let id=arg(args,1)?.to_owned();
                let remote=crate::hydra_recovery::metadata_owned(state,&shop,&id,&identity).await?;
                let win=window.clone();let shop_copy=shop.clone();let id_copy=id.clone();
                let (result,root,head)=tauri::async_runtime::spawn_blocking(move||{
                    let root=save_dir(&win,Path::new(&folder))?;let files=scan(&root)?;
                    let Some((summary,manifest))=remote else{return Ok((json!({"state":"no-backup","localFiles":files.len(),"cloudFiles":0}),root,Value::Null));};
                    let rows=manifest["files"].as_array().ok_or("Invalid Hydra manifest")?;
                    let comparison=match hydra_targets(&root,&files,&manifest){
                        Ok(targets)=>{
                            let mut equal=targets.len()==files.len();
                            for (i,p) in targets.iter().enumerate(){
                                let metadata=std::fs::symlink_metadata(p).map_err(err)?;
                                if unsafe_link(&metadata)||!metadata.is_file()||metadata.len()>64*1024*1024||!std::fs::canonicalize(p).map_err(err)?.starts_with(&root){return Err("Unsafe local save file".into());}
                                let bytes=std::fs::read(p).map_err(err)?;
                                if rows[i]["hash"]!=google::digest(&bytes)||rows[i]["sizeBytes"]!=bytes.len() as u64{equal=false;}
                            }
                            if equal{"same"}else{"different"}
                        },
                        Err(_)=>"unavailable",
                    };
                    let names=files.iter().map(|p|crate::hydra_recovery::relative_name(&root,p)).collect::<Result<Vec<_>>>();
                    let eligible=if let (Ok(raw),Ok(names))=(hydra_raw(&win,&root),names){crate::hydra_recovery::replacement_eligible(&summary,&manifest,&shop_copy,&id_copy,&raw,&names)}else{false};
                    let head=json!({"id":summary["id"],"version":summary["version"],"aggregateHash":summary["aggregateHash"]});
                    Ok::<_,String>((json!({"state":comparison,"localFiles":files.len(),"cloudFiles":rows.len(),"version":summary["id"],"createdAt":summary["updatedAt"],"hydraHead":head,"replacementAllowed":eligible}),root,summary))
                }).await.map_err(err)??;
                if !head.is_null(){crate::hydra_recovery::check_current(state,&shop,&id,&head,&identity).await?;}
                if result["state"]=="same"&&result["replacementAllowed"]==true{
                    put_hydra_receipt(state,&identity.1,&key,&root,&head)?;
                }
                return Ok(result);
            }
            if cfg["provider"]!="google"{return Err("Select Google Drive or Hydra Cloud".into());}
            let folder=folder.as_str().ok_or("Choose the game's save folder first")?.to_owned();
            let win=window.clone();let (_staged,local)=tauri::async_runtime::spawn_blocking(move||stage(&win,Path::new(&folder))).await.map_err(err)??;
            let mut snapshots=Vec::new();
            for key in keys(&game,&key){snapshots.extend(state.google.snapshots(&key).await?);}
            snapshots.sort_by(|a,b|b["createdAt"].as_str().cmp(&a["createdAt"].as_str()));
            let files=local["files"].as_array().unwrap();
            let Some(remote)=snapshots.first()else{return Ok(json!({"state":"no-backup","localFiles":files.len(),"cloudFiles":0}));};
            let remote_files=remote["files"].as_array().unwrap();
            // Compare by full path + size + hash. Never infer equality from a
            // filename on a different PC, a timestamp, or an incomplete hash.
            let equal=manifests_equal(&local,remote);
            if equal{set_receipt(state,&key,remote)?;}
            Ok(json!({"state":if equal{"same"}else{"different"},"version":remote["id"],"createdAt":remote["createdAt"],"localFiles":files.len(),"cloudFiles":remote_files.len()}))
        }
        "krysta:cloud-replace"=>{
            no_game_running(state)?;
            let (key,_game,cfg,folder)={let db=state.store.lock().map_err(err)?;let(k,g)=game(&db,args)?;let cfg=config(&db)?;let f=db.get(FOLDERS,&k)?;(k,g,cfg,f)};
            if cfg["provider"]!="hydra"{return Err("Select Hydra Cloud".into());}
            let shop=arg(args,0)?;let id=arg(args,1)?;
            let expected=args.get(2).filter(|v|v.is_object()).ok_or("Compare Hydra saves first")?;
            state.hydra.me().await?;
            let identity=state.hydra.owner_scope().await.ok_or("Sign in to Hydra Cloud")?;
            let (head,_)=crate::hydra_recovery::metadata_owned(state,shop,id,&identity).await?.ok_or("No active Hydra snapshot")?;
            crate::hydra_recovery::selected_head(&head,expected)?;
            let folder=folder.as_str().ok_or("Choose the game's save folder first")?;
            let (root,raw,staged,manifest)=stage_hydra(window,folder).await?;
            let backup=hydra_backup_dir(window)?;
            let win=window.clone();
            let msg=format!("Zastąpić aktywną kopię Hydra Cloud (wersja {}) zapisami z wybranego folderu {}?\\nKrysta najpierw pobierze i zweryfikuje pełną poprzednią kopię w folderze {}. Jeśli brakuje choć jednego pliku z chmury albo jej wersja zmieni się, operacja zostanie przerwana.",head["version"],root.display(),backup.display());
            if !tauri::async_runtime::spawn_blocking(move||confirm(win,msg)).await.map_err(err)?{return Ok(json!({"updated":false}));}
            no_game_running(state)?;
            let (committed,path)=crate::hydra_recovery::upload_update(state,shop,id,&raw,&root,staged.path(),&manifest,identity.clone(),&head,&backup).await?;
            put_hydra_receipt(state,&identity.1,&key,&root,&committed)?;
            Ok(json!({"updated":path.is_some(),"backupFolder":path.map(|p|p.to_string_lossy().to_string())}))
        }
        "krysta:cloud-list"|"krysta:cloud-backup"=>{
            let (key,game,cfg,folder)={let db=state.store.lock().map_err(err)?;let(k,g)=game(&db,args)?;let cfg=config(&db)?;let f=db.get(FOLDERS,&k)?;(k,g,cfg,f)};
            if cfg["provider"]=="hydra"&&channel=="krysta:cloud-list"{return crate::hydra_recovery::list(state,arg(args,0)?,arg(args,1)?).await;}
            if cfg["provider"]=="hydra"&&channel=="krysta:cloud-backup"{
                no_game_running(state)?;
                let shop=arg(args,0)?;let object_id=arg(args,1)?;
                if !["steam","epic"].contains(&shop){return Err("Hydra first backup supports Steam and Epic only".into());}
                state.hydra.me().await?;
                let identity=state.hydra.owner_scope().await.ok_or("Sign in to Hydra Cloud")?;
                let folder=folder.as_str().ok_or("Choose the game's save folder first")?.to_owned();
                let win=window.clone();let (root,raw,staged,manifest)=tauri::async_runtime::spawn_blocking(move||{
                    let root=save_dir(&win,Path::new(&folder))?;let raw=hydra_raw(&win,&root)?;let (temp,manifest)=stage(&win,&root)?;
                    Ok::<_,String>((root,raw,temp,manifest))
                }).await.map_err(err)??;
                let win=window.clone();
                let msg=format!("Utworzyć pierwszą kopię Hydra Cloud z {} plików w folderze {}?\\nWybrane pliki zostaną przesłane do konta Hydra. Jeśli istnieje już kopia, operacja zostanie przerwana; Krysta nie nadpisze istniejącej kopii.",manifest["files"].as_array().unwrap().len(),root.display());
                if !tauri::async_runtime::spawn_blocking(move||confirm(win,msg)).await.map_err(err)?{return Ok(json!(false));}
                no_game_running(state)?;
                let committed=crate::hydra_recovery::upload_first(state,shop,object_id,&raw,&root,staged.path(),&manifest,identity.clone()).await?;
                put_hydra_receipt(state,&identity.1,&key,&root,&committed)?;
                return Ok(json!(true));
            }
            if cfg["provider"]!="google"{return Err("Select Google Drive or Hydra Cloud".into());}
            let keys=keys(&game,&key);
            if channel=="krysta:cloud-list"{
                let mut rows=Vec::new();let mut seen=std::collections::HashSet::new();
                for k in keys{for m in state.google.snapshots(&k).await?{if seen.insert(m["id"].as_str().unwrap_or("").to_owned()){rows.push(history_row(&m,"cloud"));}}}
                rows.sort_by(|a,b|b["createdAt"].as_str().cmp(&a["createdAt"].as_str()));return Ok(json!(rows));
            }
            no_game_running(state)?;
            let folder=folder.as_str().ok_or("Choose the game's save folder first")?.to_owned();
            let win=window.clone();let (staged,manifest)=tauri::async_runtime::spawn_blocking(move||stage(&win,Path::new(&folder))).await.map_err(err)??;
            let win=window.clone();let msg=format!("Utworzyć nową kopię {} plików zapisów gry na Google Drive? Dotychczasowe kopie nie zostaną usunięte.",manifest["files"].as_array().unwrap().len());
            if !tauri::async_runtime::spawn_blocking(move||confirm(win,msg)).await.map_err(err)?{return Ok(json!(false));}
            no_game_running(state)?;
            state.google.upload_snapshot(&keys[0],game["title"].as_str().unwrap_or("Game"),&manifest,staged.path()).await?;
            set_receipt(state,&key,&manifest)?;
            Ok(json!(true))
        }
        _=>Err(format!("KRYSTA_NOT_MIGRATED: {channel}"))
    }
}
fn confirm(window:WebviewWindow,msg:String)->bool{
    #[cfg(windows)]{rfd::MessageDialog::new().set_title("Krysta — Chmura").set_description(msg).set_parent(&window).set_buttons(rfd::MessageButtons::YesNo).show()==rfd::MessageDialogResult::Yes}
    #[cfg(not(windows))]{let _=(window,msg);false}
}
#[cfg(test)]mod tests{
    use super::*;
    #[test]fn hydra_auto_never_overwrites_divergent_or_unknown_baselines(){
        let base=json!({"id":"same","version":1,"aggregateHash":"old"});
        let next=json!({"id":"same","version":2,"aggregateHash":"new"});
        assert_eq!(hydra_plan(&Value::Null,&base,&json!("old")),HydraPlan::Same);
        assert_eq!(hydra_plan(&Value::Null,&base,&json!("changed")),HydraPlan::Conflict);
        assert_eq!(hydra_plan(&base,&base,&json!("changed")),HydraPlan::Push);
        assert_eq!(hydra_plan(&base,&next,&json!("old")),HydraPlan::Pull);
        assert_eq!(hydra_plan(&base,&next,&json!("changed")),HydraPlan::Conflict);
        let mut other=next.clone();other["id"]=json!("other");assert_eq!(hydra_plan(&base,&other,&json!("old")),HydraPlan::Conflict);
    }
    #[test]fn config_and_game_overrides_are_persistent(){
        let db=Store::test_memory().unwrap();assert_eq!(config(&db).unwrap()["provider"],"hydra");
        let cfg=json!({"provider":"google","backupScreenshots":true});db.put(NS,"config",&cfg).unwrap();
        db.put("nativeCloudOverrides","steam:620",&json!({"backupScreenshots":false,"backupArtwork":true})).unwrap();
        let s=selection(&db,&config(&db).unwrap(),Some("steam:620")).unwrap();
        assert_eq!(s["global"]["backupScreenshots"],true);assert_eq!(s["effective"]["backupScreenshots"],false);assert_eq!(s["effective"]["backupArtwork"],false);
    }
    #[test]fn comparison_requires_exact_identity_and_checksum(){
        let a=json!({"files":[{"original":"C:/game/save","size":1,"sha256":"abc"}]});
        assert!(manifests_equal(&a,&a));
        assert!(!manifests_equal(&a,&json!({"files":[{"original":"D:/game/save","size":1,"sha256":"abc"}]})));
        assert!(!manifests_equal(&a,&json!({"files":[{"original":"C:/game/save","size":1}]})));
    }
    #[test]fn hydra_restore_maps_only_existing_single_root_default_files(){
        let root=Path::new("root");let local=vec![root.join("slot").join("save.dat"),root.join("other.dat")];
        let mut m=json!({"variants":[{"kind":"default","variantId":"v"}],"files":[{"rawPath":"remote/path","relativePath":"slot/save.dat","variantId":"v","sizeBytes":4}]});
        assert_eq!(hydra_targets(root,&local,&m).unwrap(),vec![local[0].clone()]);
        m["files"][0]["relativePath"]=json!("../other.dat");assert!(hydra_targets(root,&local,&m).is_err());
        m["files"][0]["relativePath"]=json!("missing.dat");assert!(hydra_targets(root,&local,&m).is_err());
        m["files"][0]["relativePath"]=json!("slot/save.dat");m["variants"][0]["kind"]=json!("steam-account");assert!(hydra_targets(root,&local,&m).is_err());
        m["variants"][0]["kind"]=json!("default");let mut other=m["files"][0].clone();other["rawPath"]=json!("different/root");m["files"].as_array_mut().unwrap().push(other);
        assert!(hydra_targets(root,&local,&m).is_err());
    }
    #[test]fn bounded_scan_rejects_executables(){
        let temp=tempfile::tempdir().unwrap();let root=std::fs::canonicalize(temp.path()).unwrap();
        std::fs::write(root.join("save.dat"),b"save").unwrap();assert_eq!(scan(&root).unwrap().len(),1);
        std::fs::write(root.join("app.exe"),b"fixture").unwrap();assert!(scan(&root).is_err());
    }
}
