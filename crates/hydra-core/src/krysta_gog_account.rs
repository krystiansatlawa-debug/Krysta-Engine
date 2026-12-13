//! Read-only GOG owned-games import using the dedicated authorized GOG window.
//! Session cookies are used only for the fixed HTTPS library endpoint, never
//! logged or saved to the Krysta database. The website API is unofficial.
use hydra_db::{Db, Batch, keys};
use serde_json::{Value,json};
use std::collections::BTreeMap;
use std::io::Read;
use std::sync::Mutex;
use std::time::Duration;

pub const ENDPOINT:&str="https://www.gog.com/account/getFilteredProducts";
const MAX_BODY:u64=8*1024*1024;
static SYNC:Mutex<()>=Mutex::new(());
#[derive(Debug,PartialEq,Eq)]
pub enum Error { Invalid, Unauthorized, Network, Storage }
#[derive(Debug,PartialEq,Eq)]
struct Owned { id:String,title:String }
pub fn allowed_url(raw:&str)->bool{
    reqwest::Url::parse(raw).is_ok_and(|u|u.scheme()=="https"&&u.username().is_empty()
        &&u.password().is_none()&&u.port_or_known_default()==Some(443)
        &&u.host_str().is_some_and(|h|h=="gog.com"||h.ends_with(".gog.com")))
}
pub fn cookie_header(cookies:impl IntoIterator<Item=(String,String)>)->Option<String>{
    let mut parts=Vec::new();
    let mut length=0usize;
    for (name,value) in cookies {
        if name.is_empty()||!name.bytes().all(|b|b.is_ascii_alphanumeric()||b"_-.".contains(&b)) { continue; }
        if value.bytes().any(|b| !(0x21..=0x7e).contains(&b)||b==b';'||b==b','||b==b'"'||b==b'\\') {continue;}
        length=length.checked_add(name.len()+value.len()+3)?;
        if length>32768{return None;}
        parts.push(format!("{name}={value}"));
    }
    (!parts.is_empty()).then(||parts.join("; "))
}
fn uint(v:&Value)->Option<u64>{
    v.as_u64().or_else(||v.as_str()?.parse().ok())
}
fn id(v:&Value)->Option<String>{
    let s=match v {Value::String(s)=>s.clone(),Value::Number(n)=>n.as_u64()?.to_string(),_=>return None};
    (!s.is_empty()&&s.len()<=20&&s.bytes().all(|b|b.is_ascii_digit())).then_some(s)
}
fn parse_page(v:Value,expected:u64)->Result<(u64,Vec<Owned>),Error>{
    if v.get("page").and_then(uint)!=Some(expected){return Err(Error::Invalid);}
    let total=v.get("totalPages").and_then(uint).filter(|n|*n<=200).ok_or(Error::Invalid)?;
    let rows=v.get("products").and_then(Value::as_array).ok_or(Error::Invalid)?;
    if rows.len()>1000||(total==0&&!rows.is_empty())||(total>0&&expected>total){return Err(Error::Invalid);}
    let mut out=Vec::new();
    for row in rows {
        if row.get("isGame").and_then(Value::as_bool)!=Some(true)||row.get("isMovie").and_then(Value::as_bool)==Some(true){continue;}
        let id=row.get("id").and_then(id).ok_or(Error::Invalid)?;
        let title=row.get("title").and_then(Value::as_str)
            .filter(|s|!s.trim().is_empty()&&s.len()<=1024&&!s.chars().any(|c|c.is_control())).ok_or(Error::Invalid)?.to_owned();
        out.push(Owned{id,title});
    }
    Ok((total,out))
}
fn fetch(cookies:&str)->Result<Vec<Owned>,Error>{
    if cookies.is_empty()||cookies.len()>32768{return Err(Error::Invalid);}
    let header=reqwest::header::HeaderValue::from_str(cookies).map_err(|_|Error::Invalid)?;
    let client=reqwest::blocking::Client::builder().redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(25)).build().map_err(|_|Error::Network)?;
    let mut all=BTreeMap::new();
    let mut expected_total=None;
    for page in 1u64..=200 {
        let response=client.get(ENDPOINT).query(&[("mediaType","1".to_owned()),("page",page.to_string()),("sortBy","title".to_owned())])
            .header(reqwest::header::COOKIE,header.clone()).header("Accept","application/json")
            .send().map_err(|_|Error::Network)?;
        if matches!(response.status().as_u16(),301|302|303|307|308|401|403){return Err(Error::Unauthorized);}
        if !response.status().is_success(){return Err(Error::Network);}
        let mut bytes=Vec::new();
        response.take(MAX_BODY+1).read_to_end(&mut bytes).map_err(|_|Error::Network)?;
        if bytes.len() as u64>MAX_BODY{return Err(Error::Invalid);}
        let (total,rows)=parse_page(serde_json::from_slice(&bytes).map_err(|_|Error::Invalid)?,page)?;
        if expected_total.is_some_and(|n|n!=total){return Err(Error::Invalid);}
        expected_total=Some(total);
        for row in rows{
            if let Some(old)=all.insert(row.id.clone(),row.title.clone()){
                if old!=row.title{return Err(Error::Invalid);}
            }
        }
        if all.len()>20000{return Err(Error::Invalid);}
        if page>=total{return Ok(all.into_iter().map(|(id,title)|Owned{id,title}).collect());}
    }
    Err(Error::Invalid)
}
fn merge(db:&Db,owned:Vec<Owned>)->Result<usize,Error>{
    crate::library_actions::with_write_lock(||{
        let existing=db.entries::<Value>(keys::GAMES).map_err(|_|Error::Storage)?;
        let mut batch=Batch::default();
        let mut count=0usize;
        for g in owned{
            let oid=format!("gog-{}",g.id);
            let key=format!("custom:{oid}");
            let candidates:Vec<_>=existing.iter().filter(|(k,v)|k==&key||
                (v.get("krystaStore").and_then(Value::as_str)==Some("gog")&&v.get("krystaStoreId").and_then(Value::as_str)==Some(g.id.as_str()))).collect();
            if candidates.len()>1{continue;}
            if let Some((old_key,old))=candidates.first(){
                if old.get("isDeleted").and_then(Value::as_bool)==Some(true)||old.get("krystaGogOwned").and_then(Value::as_bool)==Some(true){continue;}
                let mut record=old.clone();
                let Some(obj)=record.as_object_mut() else {continue};
                obj.insert("krystaGogOwned".into(),json!(true));
                obj.insert("krystaStore".into(),json!("gog"));
                obj.insert("krystaStoreId".into(),json!(g.id));
                batch.put_in(keys::GAMES,old_key,&record).map_err(|_|Error::Storage)?;
            }else{
                let game=json!({"title":g.title,"shop":"custom","objectId":oid,"remoteId":null,"isDeleted":false,
                    "playTimeInMilliseconds":0,"lastTimePlayed":null,"addedToLibraryAt":crate::library_actions::now_iso(),
                    "executablePath":null,"favorite":false,"krystaStore":"gog","krystaStoreId":g.id,"krystaGogOwned":true});
                let assets=json!({"updatedAt":chrono::Utc::now().timestamp_millis(),"shop":"custom","objectId":oid,"title":g.title,
                    "iconUrl":null,"libraryImageUrl":"","coverImageUrl":"","libraryHeroImageUrl":"","logoImageUrl":"","downloadSources":[]});
                batch.put_in(keys::GAMES,&key,&game).map_err(|_|Error::Storage)?;
                batch.put_in(keys::GAME_SHOP_ASSETS,&key,&assets).map_err(|_|Error::Storage)?;
            }
            count+=1;
        }
        if !batch.is_empty(){db.write(batch).map_err(|_|Error::Storage)?;}
        Ok(count)
    })
}
pub fn sync(db:&Db,cookies:&str)->Result<usize,Error>{
    let _guard=SYNC.try_lock().map_err(|_|Error::Storage)?;
    merge(db,fetch(cookies)?)
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn allowlist(){
        assert!(allowed_url("https://login.gog.com/"));
        assert!(!allowed_url("https://gog.com.example.org/"));
        assert!(!allowed_url("https://gog.com:444/"));
    }
    #[test]fn cookies_are_bounded(){
        assert_eq!(cookie_header([("session".into(),"abc".into())]).as_deref(),Some("session=abc"));
        assert!(cookie_header([("session".into(),"bad;extra=1".into())]).is_none());
    }
    #[test]fn page_only_imports_games(){
        let v=json!({"page":1,"totalPages":1,"products":[{"id":123,"title":"Game","isGame":true},{"id":44,"title":"Movie","isGame":false,"isMovie":true}]});
        assert_eq!(parse_page(v,1).unwrap().1,vec![Owned{id:"123".into(),title:"Game".into()}]);
        assert!(parse_page(json!({"page":2,"totalPages":1,"products":[]}),1).is_err());
    }
}
