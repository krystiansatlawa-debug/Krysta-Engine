//! Explicit migration or sign-in in Krysta's dedicated Ubisoft webview.
//! Read-only owned-library requests; no passwords or token logs.
//! Native encrypted session; refresh only on explicit library sync.
use hydra_db::{Db, keys};
use serde::{Deserialize, Serialize};
use serde_json::{Value,json};
use sha2::{Digest,Sha256};
use std::collections::{BTreeMap,HashSet};
use std::io::Read;
use std::sync::Mutex;
use std::time::Duration;

const MAX_SESSION: u64 = 4 * 1024 * 1024;
const MAX_RESPONSE: u64 = 8 * 1024 * 1024;
const ENDPOINT: &str = "https://public-ubiservices.ubi.com/v1/profiles/me/uplay/graphql";
const APP_ID: &str = "f68a4bb5-608a-4ff2-8123-be8ef797e0a6";
static SYNC: Mutex<()> = Mutex::new(());
const SESSION: &str = "krysta-ubisoft-session-v2";
pub const LOGIN_URL:&str="https://connect.ubisoft.com/login?appId=f68a4bb5-608a-4ff2-8123-be8ef797e0a6&genomeId=954e66a0-be1b-4aa0-9690-fb75201e4e9e&lang=en-US&nextUrl=https%3A%2F%2Fconnect.ubisoft.com%2F";
pub fn allowed_url(raw:&str)->bool{
    reqwest::Url::parse(raw).is_ok_and(|u|u.scheme()=="https"&&u.username().is_empty()
        &&u.password().is_none()&&u.port_or_known_default()==Some(443)
        &&u.host_str().is_some_and(|h|h=="ubisoft.com"||h.ends_with(".ubisoft.com")||h=="ubi.com"||h.ends_with(".ubi.com")))
}
const REFRESH: &str = "krysta-ubisoft-refresh-at-v2";

#[derive(Debug,PartialEq,Eq)]
pub enum Error { Missing, Invalid, Expired, Transport, Storage, Encryption }
#[derive(Deserialize, Serialize)]
struct Saved { account: Account }
#[derive(Deserialize, Serialize)]
#[serde(rename_all="camelCase")]
struct Account {
    ticket: String, session_id: String, user_id: String, name_on_platform: String,
    #[serde(default, skip_serializing_if="Option::is_none")]
    remember_me_ticket: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct Owned { id: String, name: String, space_id: Option<String> }

fn valid(s:&str, limit:usize)->bool { !s.trim().is_empty() && s.len() <= limit && !s.chars().any(|c| c.is_control()) }
fn decode_session(plain:&str)->Result<Account,Error> {
    let a:Saved=serde_json::from_str(plain).map_err(|_|Error::Invalid)?;
    let a=a.account;
    if !valid(&a.ticket,32768)||!valid(&a.session_id,256)||!valid(&a.user_id,256)||!valid(&a.name_on_platform,512) { return Err(Error::Invalid); }
    if a.remember_me_ticket.as_ref().is_some_and(|s| !valid(s,32768)) { return Err(Error::Invalid); }
    Ok(a)
}
fn legacy_account()->Result<Account,Error> {
    let dir=hydra_db::paths::electron_user_data().ok_or(Error::Missing)?;
    let path=dir.join("ubisoft-session.enc");
    let meta=std::fs::symlink_metadata(&path).map_err(|_|Error::Missing)?;
    if !meta.file_type().is_file() || meta.len()>MAX_SESSION { return Err(Error::Invalid); }
    let mut bytes=Vec::new();
    std::fs::File::open(path).map_err(|_|Error::Storage)?.take(MAX_SESSION+1).read_to_end(&mut bytes).map_err(|_|Error::Storage)?;
    if bytes.len() as u64>MAX_SESSION || (cfg!(target_os="linux") && bytes.starts_with(b"v10")) { return Err(Error::Encryption); }
    let plain=hydra_safe_storage::decrypt_string(&bytes).map_err(|_|Error::Encryption)?;
    decode_session(&plain)
}
fn persist(db:&Db, account:&Account)->Result<(),Error>{
    let plain=serde_json::to_string(&json!({"account":account})).map_err(|_|Error::Invalid)?;
    let (value,encrypted)=hydra_safe_storage::seal(&plain).map_err(|_|Error::Encryption)?;
    if !encrypted { return Err(Error::Encryption); }
    db.put(SESSION,&json!({"value":value,"encrypted":true})).map_err(|_|Error::Storage)
}
fn load(db:&Db)->Result<Account,Error>{
    let Some(record)=db.get_value(SESSION) else { return legacy_account(); };
    if record.get("encrypted").and_then(Value::as_bool)!=Some(true){return Err(Error::Encryption);}
    let value=record.get("value").and_then(Value::as_str).ok_or(Error::Invalid)?;
    if value.len()>MAX_SESSION as usize*2{return Err(Error::Invalid);}
    let plain=hydra_safe_storage::open(value,true).ok_or(Error::Encryption)?;
    decode_session(&plain)
}
fn renew(db:&Db,account:&mut Account)->Result<(),Error>{
    let now=chrono::Utc::now().timestamp();
    let last=db.get_value(REFRESH).and_then(|v|v.as_i64()).unwrap_or(0);
    if now.saturating_sub(last)<60{return Err(Error::Expired);}
    db.put(REFRESH,&now).map_err(|_|Error::Storage)?;
    let client=reqwest::blocking::Client::builder().redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30)).build().map_err(|_|Error::Transport)?;
    let endpoint="https://public-ubiservices.ubi.com/v3/profiles/sessions";
    let request=if let Some(token)=&account.remember_me_ticket {
        client.post(endpoint).header("Authorization",format!("rm_v1 t={token}")).json(&json!({"rememberMe":true}))
    }else{
        client.put(endpoint).header("Authorization",format!("Ubi_v1 t={}",account.ticket))
    };
    let response=request.header("Ubi-AppId",APP_ID).header("Ubi-SessionId",&account.session_id)
        .header("Content-Type","application/json").send().map_err(|_|Error::Transport)?;
    if matches!(response.status().as_u16(),401|403){return Err(Error::Expired);}
    if !response.status().is_success(){return Err(Error::Transport);}
    let mut bytes=Vec::new();
    response.take(MAX_SESSION+1).read_to_end(&mut bytes).map_err(|_|Error::Transport)?;
    if bytes.len() as u64>MAX_SESSION{return Err(Error::Invalid);}
    let v:Value=serde_json::from_slice(&bytes).map_err(|_|Error::Invalid)?;
    if v.get("userId").and_then(Value::as_str)!=Some(account.user_id.as_str()){return Err(Error::Invalid);}
    let ticket=v.get("ticket").and_then(Value::as_str).filter(|s|valid(s,32768)).ok_or(Error::Invalid)?;
    let session=v.get("sessionId").and_then(Value::as_str).filter(|s|valid(s,256)).ok_or(Error::Invalid)?;
    account.ticket=ticket.to_owned();
    account.session_id=session.to_owned();
    if let Some(token)=v.get("rememberMeTicket").and_then(Value::as_str){
        if !valid(token,32768){return Err(Error::Invalid);}
        account.remember_me_ticket=Some(token.to_owned());
    }
    persist(db,account)
}
pub fn forget_native(db:&Db)->Result<(),Error>{
    let _guard=SYNC.lock().map_err(|_|Error::Storage)?;
    db.delete(SESSION).map_err(|_|Error::Storage)?;
    db.delete(REFRESH).map_err(|_|Error::Storage)?;
    Ok(())
}
fn parse_owned(value:Value)->Result<Vec<Owned>,Error>{
    if value.get("errors").and_then(Value::as_array).is_some_and(|a|!a.is_empty()) {
        return Err(if value["errors"].as_array().is_some_and(|a|a.iter().any(|e|e.pointer("/extensions/code").and_then(Value::as_str)==Some("INVALID_TICKET"))) {Error::Expired}else{Error::Invalid});
    }
    let nodes=value.pointer("/data/viewer/ownedGames/nodes").and_then(Value::as_array).ok_or(Error::Invalid)?;
    if nodes.len()>10000{return Err(Error::Invalid);}
    let mut out=BTreeMap::new();
    for node in nodes {
        let g:Owned=serde_json::from_value(node.clone()).map_err(|_|Error::Invalid)?;
        if !valid(&g.id,512)||!valid(&g.name,1024){return Err(Error::Invalid);}
        out.entry(g.id.clone()).or_insert(g);
    }
    Ok(out.into_values().collect())
}
fn fetch_owned(account:&Account)->Result<Vec<Owned>,Error>{
    let client=reqwest::blocking::Client::builder().redirect(reqwest::redirect::Policy::none()).timeout(Duration::from_secs(30)).build().map_err(|_|Error::Transport)?;
    let response=client.post(ENDPOINT)
        .header("Ubi-AppId",APP_ID).header("Ubi-SessionId",&account.session_id)
        .header("Ubi-LocaleCode","en-US").header("Authorization",format!("Ubi_v1 t={}",account.ticket))
        .json(&json!({"operationName":"AllGames","variables":{},"query":"query AllGames { viewer { ownedGames: games(filterBy: {isOwned: true}) { nodes { id name spaceId } } } }"}))
        .send().map_err(|_|Error::Transport)?;
    if matches!(response.status().as_u16(),401|403){return Err(Error::Expired);}
    if !response.status().is_success(){return Err(Error::Transport);}
    let mut bytes=Vec::new();
    response.take(MAX_RESPONSE+1).read_to_end(&mut bytes).map_err(|_|Error::Transport)?;
    if bytes.len() as u64>MAX_RESPONSE{return Err(Error::Invalid);}
    parse_owned(serde_json::from_slice(&bytes).map_err(|_|Error::Invalid)?)
}
fn object_id(user:&str,id:&str)->String{
    let hash=format!("{:x}",Sha256::digest(format!("{user}:{id}").as_bytes()));
    format!("ubi-owned-{}",&hash[..32])
}
fn normalized(s:&str)->String {
    use unicode_normalization::{UnicodeNormalization,char::is_combining_mark};
    s.nfkd().filter(|c|!is_combining_mark(*c)).flat_map(char::to_lowercase).filter(|c|c.is_alphanumeric()).collect()
}
fn merge(db:&Db,user:&str,owned:Vec<Owned>)->Result<usize,Error>{
    crate::library_actions::with_write_lock(||{
        let mut existing=db.entries::<Value>(keys::GAMES).map_err(|_|Error::Storage)?;
        let mut counts=BTreeMap::new();
        for g in &owned{*counts.entry(normalized(&g.name)).or_insert(0usize)+=1;}
        let mut linked=HashSet::new();
        let mut count=0;
        for g in owned {
            let oid=object_id(user,&g.id);
            let key=format!("custom:{oid}");
            let exact=existing.iter().position(|(k,_)|k==&key);
            let norm=normalized(&g.name);
            let candidates:Vec<_>=existing.iter().enumerate().filter(|(_,(_,v))|{
                v.get("isDeleted").and_then(Value::as_bool)!=Some(true)
                && v.get("krystaStore").and_then(Value::as_str)==Some("ubisoft")
                && v.get("krystaStoreId").and_then(Value::as_str).is_some()
                && v.get("krystaUbisoftOwner").is_none()
                && v.get("title").and_then(Value::as_str).is_some_and(|s|normalized(s)==norm)
            }).map(|(i,_)|i).collect();
            // Exact legacy identity first. Only link one unambiguous local
            // Ubisoft install, never a Steam/Epic record or another account.
            let index=exact.or_else(||(counts.get(&norm)==Some(&1)&&candidates.len()==1&&!linked.contains(&candidates[0])).then(||candidates[0]));
            if let Some(i)=index {
                let (k,v)=&mut existing[i];
                if v.get("isDeleted").and_then(Value::as_bool)==Some(true){continue;}
                let Some(obj)=v.as_object_mut() else {continue};
                obj.insert("krystaStore".into(),json!("ubisoft"));
                obj.insert("krystaUbisoftOwner".into(),json!(user));
                obj.insert("krystaUbisoftOwnedId".into(),json!(g.id));
                if let Some(space)=g.space_id{obj.insert("krystaUbisoftSpaceId".into(),json!(space));}
                db.put_in(keys::GAMES,k,v).map_err(|_|Error::Storage)?;
                linked.insert(i);count+=1;continue;
            }
            // Avoid adding a second account entry after a local installation
            // was linked in an earlier sync.
            if existing.iter().any(|(_,v)|v.get("krystaUbisoftOwner").and_then(Value::as_str)==Some(user)&&v.get("krystaUbisoftOwnedId").and_then(Value::as_str)==Some(g.id.as_str())){continue;}
            let game=json!({"title":g.name,"shop":"custom","objectId":oid,"remoteId":null,"isDeleted":false,"playTimeInMilliseconds":0,"lastTimePlayed":null,"addedToLibraryAt":crate::library_actions::now_iso(),"executablePath":null,"favorite":false,"krystaStore":"ubisoft","krystaUbisoftOwner":user,"krystaUbisoftOwnedId":g.id,"krystaUbisoftSpaceId":g.space_id});
            let assets=json!({"updatedAt":chrono::Utc::now().timestamp_millis(),"shop":"custom","objectId":oid,"title":g.name,"iconUrl":null,"libraryImageUrl":"","coverImageUrl":"","libraryHeroImageUrl":"","logoImageUrl":"","downloadSources":[]});
            db.put_in(keys::GAME_SHOP_ASSETS,&key,&assets).map_err(|_|Error::Storage)?;
            db.put_in(keys::GAMES,&key,&game).map_err(|_|Error::Storage)?;
            existing.push((key,game));count+=1;
        }
        Ok(count)
    })
}
/// Only called with the completed result of the user's dedicated official
/// Ubisoft sign-in window. Verify ownership before replacing the native session.
pub fn connect_and_sync(db:&Db, webview_result:&str)->Result<usize,Error>{
    let _guard=SYNC.try_lock().map_err(|_|Error::Storage)?;
    if webview_result.len()>MAX_SESSION as usize{return Err(Error::Invalid);}
    let raw:Value=serde_json::from_str(webview_result).map_err(|_|Error::Invalid)?;
    // WebView2 returns the JSON-encoded JS result.
    let plain=raw.as_str().ok_or(Error::Invalid)?;
    let v:Value=serde_json::from_str(plain).map_err(|_|Error::Invalid)?;
    let account=decode_session(&json!({"account":v}).to_string())?;
    if !hydra_safe_storage::is_encryption_available(){return Err(Error::Encryption);}
    let games=fetch_owned(&account)?;
    persist(db,&account)?;
    db.delete(REFRESH).map_err(|_|Error::Storage)?;
    merge(db,&account.user_id,games)
}
pub fn import_and_sync(db:&Db)->Result<usize,Error>{
    let _guard=SYNC.lock().map_err(|_|Error::Storage)?;
    let mut account=load(db)?;
    persist(db,&account)?;
    let games=match fetch_owned(&account){
        Ok(games)=>games,
        Err(Error::Expired)=>{renew(db,&mut account)?;fetch_owned(&account)?},
        Err(e)=>return Err(e),
    };
    merge(db,&account.user_id,games)
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn stable_id(){assert_eq!(object_id("user","game").len(),42);assert_ne!(object_id("user","game"),object_id("other","game"));}
    #[test]fn valid_owned_only(){
        let v=json!({"data":{"viewer":{"ownedGames":{"nodes":[{"id":"a","name":"Game"},{"id":"a","name":"Game"}]}}}});
        assert_eq!(parse_owned(v).unwrap().len(),1);
        assert!(matches!(parse_owned(json!({"errors":[{"extensions":{"code":"INVALID_TICKET"}}]})),Err(Error::Expired)));
        assert!(parse_owned(json!({})).is_err());
    }
    #[test]fn rejects_invalid_refresh_token(){
        let plain=r#"{"account":{"ticket":"t","sessionId":"s","userId":"u","nameOnPlatform":"n","rememberMeTicket":""}}"#;
        assert!(decode_session(plain).is_err());
    }
    #[test]fn official_login_origins(){
        assert!(allowed_url(LOGIN_URL));
        assert!(allowed_url("https://account.ubisoft.com/"));
        assert!(!allowed_url("https://ubisoft.com.example.org/"));
        assert!(!allowed_url("http://connect.ubisoft.com/"));
    }
    #[test]fn validates_old_session(){
        assert!(decode_session(r#"{"account":{"ticket":"t","sessionId":"s","userId":"u","nameOnPlatform":"n"}}"#).is_ok());
        assert!(decode_session("{}").is_err());
    }
}
