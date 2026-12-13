//! Read-only verification of the account explicitly authorized in Krysta's
//! dedicated Rockstar webview. No access to other browser profiles, no
//! persistent bearer token, no alteration of native achievement hooks.
use serde_json::{Value,json};
use hydra_db::Db;
const PROFILE_KEY:&str="krysta-rockstar-verified-profile-v1";
use std::io::Read;
use std::time::Duration;

#[derive(Debug,PartialEq,Eq)]
pub enum Error { Invalid, Unauthorized, Network, Storage }
pub struct Profile { pub username:String, pub id:String }

pub fn allowed_host(host:&str)->bool {
    host=="rockstargames.com" || host.ends_with(".rockstargames.com")
}
pub fn allowed_url(raw:&str)->bool {
    reqwest::Url::parse(raw).is_ok_and(|url|url.scheme()=="https" && url.username().is_empty()
        && url.password().is_none() && url.host_str().is_some_and(allowed_host)
        && url.port_or_known_default()==Some(443))
}
fn parse(v:Value)->Result<Profile,Error>{
    let a=v.pointer("/accounts/0/rockstarAccount").ok_or(Error::Invalid)?;
    let id=match a.get("rockstarId") {
        Some(Value::String(s))=>s.clone(),
        Some(Value::Number(n))=>n.as_u64().ok_or(Error::Invalid)?.to_string(),
        _=>return Err(Error::Invalid),
    };
    if id.is_empty() || id.len()>20 || !id.bytes().all(|b|b.is_ascii_digit()){return Err(Error::Invalid);}
    let username=a.get("displayName").and_then(Value::as_str).unwrap_or_default()
        .chars().filter(|c|!c.is_control()).take(128).collect::<String>();
    if username.trim().is_empty(){return Err(Error::Invalid);}
    Ok(Profile{username,id})
}
pub fn verify(token:&str)->Result<Profile,Error>{
    if token.len()<20 || token.len()>8192 || token.chars().any(|c|c.is_control()){return Err(Error::Invalid);}
    let client=reqwest::blocking::Client::builder().redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15)).build().map_err(|_|Error::Network)?;
    let response=client.get("https://scapi.rockstargames.com/profile/getbasicprofile")
        .bearer_auth(token).header("Accept","application/json")
        .header("X-Requested-With","XMLHttpRequest").send().map_err(|_|Error::Network)?;
    if matches!(response.status().as_u16(),401|403){return Err(Error::Unauthorized);}
    if !response.status().is_success(){return Err(Error::Network);}
    let mut body=Vec::new();
    response.take(524289).read_to_end(&mut body).map_err(|_|Error::Network)?;
    if body.len()>524288{return Err(Error::Invalid);}
    parse(serde_json::from_slice(&body).map_err(|_|Error::Invalid)?)
}
/// Only a verified profile is persisted. Never store the bearer token.
pub fn verify_and_import(db:&Db,token:&str)->Result<(Profile,usize),Error>{
    let profile=verify(token)?;
    db.put(PROFILE_KEY,&json!({"username":profile.username,"id":profile.id,"verifiedAt":chrono::Utc::now().to_rfc3339()})).map_err(|_|Error::Storage)?;
    let count=crate::krysta_platforms::import(db,crate::krysta_platforms::Store::Rockstar).map_err(|_|Error::Storage)?;
    Ok((profile,count))
}
pub fn last_verified(db:&Db)->Option<String>{
    let record=db.get_value(PROFILE_KEY)?;
    let name=record.get("username")?.as_str()?;
    let time=record.get("verifiedAt")?.as_str()?;
    let parsed=chrono::DateTime::parse_from_rfc3339(time).ok()?;
    Some(format!("{} · {}",name,parsed.format("%Y-%m-%d %H:%M UTC")))
}
pub fn forget_profile(db:&Db)->Result<(),Error>{
    db.delete(PROFILE_KEY).map_err(|_|Error::Storage)
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn allowlist(){
        assert!(allowed_url("https://www.rockstargames.com/"));
        assert!(!allowed_url("https://rockstargames.com.example.org/"));
        assert!(!allowed_url("http://www.rockstargames.com/"));
        assert!(!allowed_url("https://user@rockstargames.com/"));
        assert!(!allowed_url("https://rockstargames.com:444/"));
    }
    #[test]fn profile_requires_valid_identity(){
        let v=serde_json::json!({"accounts":[{"rockstarAccount":{"rockstarId":123,"displayName":"Player"}}]});
        assert_eq!(parse(v).unwrap().id,"123");
        assert!(parse(serde_json::json!({"accounts":[]})).is_err());
    }
}
