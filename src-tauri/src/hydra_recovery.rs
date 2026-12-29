// Read-only recovery from the original Hydra Cloud V2 protocol. No writes
// to the remote active snapshot or game save paths are permitted here.
use crate::{Backend,hydra::Hydra};
use serde::Serialize;
use serde_json::{json,Value};
use sha2::{Sha256,Digest};
use std::{collections::{BTreeMap,BTreeSet},path::{Path,PathBuf},io::Write};
use unicode_normalization::UnicodeNormalization;
type Result<T>=std::result::Result<T,String>;
const MAX_TOTAL:u64=1024*1024*1024;
const MAX_FILE:u64=256*1024*1024;
fn err(e:impl std::fmt::Display)->String{e.to_string()}
fn text<'a>(v:&'a Value,k:&str)->Result<&'a str>{
    v[k].as_str().filter(|s|!s.is_empty()&&s.len()<=4096&&!s.chars().any(char::is_control)).ok_or_else(||format!("Invalid Hydra snapshot {k}"))
}
fn number(v:&Value,k:&str)->Result<u64>{v[k].as_u64().ok_or_else(||format!("Invalid Hydra snapshot {k}"))}
fn hash<'a>(v:&'a Value,k:&str)->Result<&'a str>{
    let s=text(v,k)?;if s.len()!=64||!s.bytes().all(|c|c.is_ascii_digit()||(b'a'..=b'f').contains(&c)){return Err("Invalid Hydra checksum".into());}Ok(s)
}
fn date(v:&Value,k:&str)->Result<()>{
    chrono::DateTime::parse_from_rfc3339(text(v,k)?).map_err(|_|"Invalid Hydra timestamp".to_owned())?;Ok(())
}
fn array<'a>(v:&'a Value,k:&str)->Result<&'a Vec<Value>>{v[k].as_array().filter(|r|r.len()<=5000).ok_or("Invalid Hydra file list".into())}
fn validate_summary(v:&Value)->Result<()>{
    text(v,"id")?;date(v,"createdAt")?;date(v,"updatedAt")?;hash(v,"aggregateHash")?;
    if number(v,"version")?==0||number(v,"fileCount")?>5000||number(v,"totalSizeBytes")?>MAX_TOTAL{return Err("Hydra snapshot exceeds recovery limits".into());}Ok(())
}
async fn request(h:&Hydra,path:&str,params:Value,owner:&(u64,String))->Result<Value>{
    if h.owner_scope().await.as_ref()!=Some(owner){return Err("Hydra account changed".into());}
    let result=h.call(&json!({"method":"get","url":path,"params":params,"options":{"needsAuth":true,"needsSubscription":true}})).await?;
    if h.owner_scope().await.as_ref()!=Some(owner){return Err("Hydra account changed".into());}Ok(result)
}
async fn owner(state:&Backend)->Result<(u64,String)>{
    state.hydra.me().await?;
    state.hydra.owner_scope().await.ok_or("Sign in to Hydra Cloud".into())
}
async fn summary(state:&Backend,shop:&str,id:&str,owner:&(u64,String))->Result<Option<Value>>{
    if !["steam","epic"].contains(&shop){return Err("Hydra recovery supports Steam and Epic games only".into());}
    crate::library::key(shop,id)?;
    let v=request(&state.hydra,"/profile/cloud-saves/snapshots",json!({"shop":shop,"objectId":id}),owner).await?;
    let list=v.as_array().filter(|l|l.len()<=1).ok_or("Invalid active Hydra snapshot list")?;
    if let Some(first)=list.first(){validate_summary(first)?;Ok(Some(first.clone()))}else{Ok(None)}
}
pub async fn list(state:&Backend,shop:&str,id:&str)->Result<Value>{
    let owner=owner(state).await?;
    Ok(if let Some(s)=summary(state,shop,id,&owner).await?{json!([{"id":s["id"],"createdAt":s["updatedAt"],"files":s["fileCount"],"sizeBytes":s["totalSizeBytes"],"location":"cloud"}])}else{json!([])})
}
#[derive(Serialize)]
#[serde(rename_all="camelCase")]
struct Variant<'a>{variant_id:&'a str,kind:&'a str,#[serde(skip_serializing_if="Option::is_none")]steam_id64:Option<&'a str>,#[serde(skip_serializing_if="Option::is_none")]concrete_folder_id:Option<&'a str>}
#[derive(Serialize,PartialOrd,Ord,PartialEq,Eq)]
#[serde(rename_all="camelCase")]
struct FileSpec<'a>{variant_id:&'a str,raw_path:String,relative_path:String,hash:&'a str,size_bytes:u64}
#[derive(Serialize)]
#[serde(rename_all="camelCase")]
struct Canonical<'a>{snapshot_hash_version:u32,variants:Vec<Variant<'a>>,files:Vec<FileSpec<'a>>}
fn key(v:&Value)->Result<(String,String,String)>{
    Ok((hash(v,"variantId")?.to_owned(),text(v,"rawPath")?.to_owned(),text(v,"relativePath")?.to_owned()))
}
fn manifest_matches(m:&Value,s:&Value,shop:&str,id:&str)->Result<()>{
    if m["snapshot"]["id"]!=s["id"]||m["snapshot"]["version"]!=s["version"]||m["snapshot"]["shop"]!=shop||m["snapshot"]["objectId"]!=id{return Err("Hydra snapshot identity changed".into());}
    let vs=array(m,"variants")?;let fs=array(m,"files")?;
    if fs.len() as u64!=number(s,"fileCount")?{return Err("Hydra snapshot file count mismatch".into());}
    let mut variants=Vec::new();let mut known=BTreeSet::new();let mut defaults=0;
    for v in vs{
        let variant_id=hash(v,"variantId")?;if !known.insert(variant_id){return Err("Duplicate Hydra variant".into());}
        let kind=text(v,"kind")?;
        let (steam_id64,concrete_folder_id)=match kind{
            "default"=>{defaults+=1;if defaults>1{return Err("Duplicate default variant".into());}(None,None)},
            "steam-account" if shop=="steam"=>{let id=text(v,"steamId64")?;if id.len()!=17||!id.bytes().all(|b|b.is_ascii_digit()){return Err("Invalid Steam variant".into());}(Some(id),None)},
            "opaque-folder"=>{let x=text(v,"concreteFolderId")?;if x.len()>255||x=="."||x==".."||x.contains(['\\','/']){return Err("Invalid opaque variant".into());}(None,Some(x))},
            _=>return Err("Unsupported Hydra variant".into())
        };
        variants.push(Variant{variant_id,kind,steam_id64,concrete_folder_id});
    }
    variants.sort_by(|a,b|a.variant_id.cmp(b.variant_id));
    let mut files=Vec::new();let mut seen=BTreeSet::new();let mut used=BTreeSet::new();let mut total=0u64;
    for f in fs{
        let variant_id=hash(f,"variantId")?;let raw_path=text(f,"rawPath")?;let relative_path=text(f,"relativePath")?;
        // Emulator state metadata uses a separate hash version, not implemented.
        if !f["stateMetadata"].is_null()||!known.contains(variant_id)||raw_path.contains('\\')||relative_path.contains('\\')||relative_path.starts_with('/')||relative_path.contains(':')||relative_path.split('/').any(|p|p.is_empty()||p=="."||p==".."){return Err("Unsupported Hydra save path or metadata".into());}
        date(f,"lastModifiedAt")?;
        let size_bytes=number(f,"sizeBytes")?;if size_bytes>MAX_FILE{return Err("Hydra save exceeds file recovery limit".into());}
        total=total.checked_add(size_bytes).ok_or("Hydra size overflow")?;if total>MAX_TOTAL{return Err("Hydra save exceeds recovery limit".into());}
        let raw_path=raw_path.nfc().collect::<String>();let relative_path=relative_path.nfc().collect::<String>();
        if !seen.insert((variant_id,raw_path.clone(),relative_path.clone())){return Err("Duplicate Hydra file identity".into());}
        used.insert(variant_id);
        files.push(FileSpec{variant_id,raw_path,relative_path,hash:hash(f,"hash")?,size_bytes});
    }
    if total!=number(s,"totalSizeBytes")?||used!=known{return Err("Hydra manifest is incomplete".into());}
    files.sort();
    let canonical=Canonical{snapshot_hash_version:1,variants,files};
    let checksum=format!("{:x}",Sha256::digest(serde_json::to_vec(&canonical).map_err(err)?));
    if s["aggregateHash"].as_str()!=Some(checksum.as_str()){return Err("Hydra manifest checksum mismatch".into());}Ok(())
}
fn download_url(value:&Value)->Result<reqwest::Url>{
    let u=reqwest::Url::parse(text(value,"downloadUrl")?).map_err(|_|"Invalid Hydra blob URL")?;
    let host=u.host_str().ok_or("Invalid Hydra blob host")?;
    // Only public HTTPS object-storage endpoints. No bearer token or redirects.
    if u.scheme()!="https"||!u.username().is_empty()||u.password().is_some()||u.port().is_some()||u.fragment().is_some()||
        ![".amazonaws.com",".r2.cloudflarestorage.com",".blob.core.windows.net"].iter().any(|suffix|host.ends_with(*suffix)){return Err("Unsupported Hydra blob host".into());}
    Ok(u)
}
pub async fn download(state:&Backend,shop:&str,id:&str,version:&str,root:&Path)->Result<(PathBuf,(u64,String))>{
    let identity=owner(state).await?;
    let active=summary(state,shop,id,&identity).await?.ok_or("No active Hydra snapshot")?;
    if active["id"]!=version{return Err("Hydra snapshot has changed; reload history".into());}
    let m=request(&state.hydra,"/profile/cloud-saves/snapshot-restore-manifest",json!({"snapshotId":version}),&identity).await?;
    manifest_matches(&m,&active,shop,id)?;
    let urls=request(&state.hydra,"/profile/cloud-saves/snapshot-download-urls",json!({"snapshotId":version}),&identity).await?;
    let urls=urls.as_array().filter(|l|l.len()==m["files"].as_array().unwrap().len()).ok_or("Hydra download list mismatch")?;
    let mut by_key=BTreeMap::new();
    for row in urls{if by_key.insert(key(row)?,row).is_some(){return Err("Duplicate Hydra download URL".into());}}
    let client=reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).timeout(std::time::Duration::from_secs(120)).build().map_err(|_|"Cannot create download client")?;
    let stage=tempfile::tempdir_in(root).map_err(err)?;let mut export_entries=Vec::new();
    for (i,f) in array(&m,"files")?.iter().enumerate(){
        if state.hydra.owner_scope().await.as_ref()!=Some(&identity){return Err("Hydra account changed".into());}
        let row=by_key.get(&key(f)?).ok_or("Missing Hydra download URL")?;
        let mut metadata=(**row).clone();metadata.as_object_mut().ok_or("Invalid Hydra file metadata")?.remove("downloadUrl");
        if &metadata!=f{return Err("Hydra download metadata differs from verified manifest".into());}
        let url=download_url(row)?;let mut response=client.get(url).send().await.map_err(|_|"Hydra blob download failed")?;
        if !response.status().is_success(){return Err("Hydra blob HTTP error".into());}
        let size=number(f,"sizeBytes")?;let name=format!("{i:05}.saveblob");let mut out=std::fs::OpenOptions::new().create_new(true).write(true).open(stage.path().join(&name)).map_err(err)?;
        let mut sha=Sha256::new();let mut count=0u64;
        while let Some(chunk)=response.chunk().await.map_err(|_|"Hydra blob download interrupted")?{
            count=count.checked_add(chunk.len() as u64).ok_or("Hydra size overflow")?;if count>size{return Err("Hydra blob exceeds manifest size".into());}
            sha.update(&chunk);out.write_all(&chunk).map_err(err)?;
        }
        if count!=size||format!("{:x}",sha.finalize())!=hash(f,"hash")?{return Err("Hydra blob checksum mismatch".into());}
        out.sync_all().map_err(err)?;export_entries.push(json!({"name":name,"file":f}));
    }
    let final_snapshot=summary(state,shop,id,&identity).await?.ok_or("Hydra snapshot disappeared")?;
    if final_snapshot["id"]!=active["id"]||final_snapshot["version"]!=active["version"]||final_snapshot["aggregateHash"]!=active["aggregateHash"]{return Err("Hydra snapshot changed during recovery".into());}
    let export=json!({"format":"krysta-hydra-recovery-v1","summary":active,"manifest":m,"entries":export_entries});
    std::fs::write(stage.path().join("manifest.json"),serde_json::to_vec_pretty(&export).map_err(err)?).map_err(err)?;
    let dest=root.join(format!("Krysta-Hydra-Recovery-{}",uuid::Uuid::new_v4()));
    std::fs::rename(stage.path(),&dest).map_err(err)?;Ok((dest,identity))
}
pub async fn export(state:&Backend,shop:&str,id:&str,version:&str,root:&Path)->Result<Value>{
    download(state,shop,id,version,root).await?;Ok(json!(true))
}
pub async fn check_current(state:&Backend,shop:&str,id:&str,expected:&Value,identity:&(u64,String))->Result<()>{
    let active=summary(state,shop,id,identity).await?.ok_or("Hydra snapshot disappeared")?;
    if active["id"]!=expected["id"]||active["version"]!=expected["version"]||active["aggregateHash"]!=expected["aggregateHash"]{return Err("Hydra snapshot changed; reload history".into());}Ok(())
}
#[cfg(test)]mod tests{
    use super::*;
    #[test]fn untrusted_download_hosts_are_rejected(){
        assert!(download_url(&json!({"downloadUrl":"http://127.0.0.1/"})).is_err());
        assert!(download_url(&json!({"downloadUrl":"https://s3.amazonaws.com.evil.example/a"})).is_err());
        assert!(download_url(&json!({"downloadUrl":"https://bucket.s3.amazonaws.com/a?signature=example"})).is_ok());
    }
    #[test]fn remote_manifest_must_match_identity_and_original_hash(){
        let m=json!({"snapshot":{"id":"fixture","version":1,"shop":"steam","objectId":"620"},"variants":[],"files":[]});
        let digest=format!("{:x}",Sha256::digest(br#"{"snapshotHashVersion":1,"variants":[],"files":[]}"#));
        let s=json!({"id":"fixture","version":1,"fileCount":0,"totalSizeBytes":0,"aggregateHash":digest});
        assert!(manifest_matches(&m,&s,"steam","620").is_ok());
        assert!(manifest_matches(&m,&s,"steam","621").is_err());
        let mut bad=s;bad["aggregateHash"]=json!("a".repeat(64));assert!(manifest_matches(&m,&bad,"steam","620").is_err());
    }
}
