// Read only the active Steam account's librarycache; never modify Steam files.
use serde_json::{json,Value};
use std::collections::BTreeMap;
const MAX_BYTES:u64=4*1024*1024;
fn explicit(v:&Value)->bool{
    v.as_bool()==Some(true)||v.as_i64()==Some(1)||v.as_str().is_some_and(|s|s.trim().eq_ignore_ascii_case("true")||s.trim()=="1")
}
pub fn now_ms()->u64{std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64}
fn unlock_time(v:&Value)->Option<u64>{
    let value=v.as_u64().or_else(||v.as_str()?.parse().ok())?;
    if value==0{return None;}
    let time=if value>=1_000_000_000_000{value}else{value.checked_mul(1000)?};
    (time<=now_ms().saturating_add(5000)).then_some(time)
}
fn parse(input:&Value)->Option<Vec<Value>>{
    let mut blocks=Vec::new();
    if let Some(list)=input.as_array(){
        for entry in list{if entry.is_array()&&entry[0]=="achievements"{blocks.push(&entry[1]);}}
    }else if input.is_object(){blocks.push(input.get("achievements")?);}
    let mut rows=BTreeMap::new();let mut valid=false;
    for block in blocks{
        let data=block.get("data").unwrap_or(block);
        for list in ["vecHighlight","vecAchieved","vecAchievements"]{
            let Some(entries)=data[list].as_array()else{continue;};
            valid=true;
            for entry in entries{
                let Some(name)=entry["strID"].as_str().filter(|s|!s.trim().is_empty()&&s.len()<=512)else{continue;};
                if !explicit(&entry["bAchieved"]){continue;}
                let Some(time)=unlock_time(&entry["rtUnlocked"])else{continue;};
                let row=json!({"name":name,"unlockTime":time,"source":"steam","displayName":entry["strName"].as_str().filter(|s|!s.is_empty()).unwrap_or(name),"description":entry["strDescription"].as_str().unwrap_or("")});
                rows.entry(name.to_uppercase()).and_modify(|previous:&mut Value|{if previous["unlockTime"].as_u64().unwrap_or(u64::MAX)>time{*previous=row.clone();}}).or_insert(row);
            }
        }
    }
    valid.then(||rows.into_values().collect())
}
#[cfg(windows)]
fn steam()->Option<(u32,std::path::PathBuf)>{
    use winreg::{RegKey,enums::HKEY_CURRENT_USER};
    let key=RegKey::predef(HKEY_CURRENT_USER).open_subkey("Software\\Valve\\Steam").ok()?;
    let active=key.open_subkey("ActiveProcess").ok()?;
    let user:u32=active.get_value("ActiveUser").ok()?;
    if user==0{return None;}
    let path:String=key.get_value("SteamPath").ok()?;
    let root=std::fs::canonicalize(path).ok()?;
    if !root.is_dir()||!root.join("steam.exe").is_file(){return None;}
    Some((user,root))
}
pub fn active_user()->Option<u32>{
    #[cfg(windows)]{steam().map(|(id,_)|id)}
    #[cfg(not(windows))]{None}
}
pub fn read(app:&str,expected:u32)->Option<Vec<Value>>{
    #[cfg(windows)]{
        use std::{io::Read,os::windows::fs::MetadataExt};
        if app.is_empty()||app.len()>10||!app.bytes().all(|c|c.is_ascii_digit()){return None;}
        let (id,root)=steam()?;
        if expected!=id{return None;}
        let cache=root.join("userdata").join(id.to_string()).join("config").join("librarycache").join(format!("{app}.json"));
        // Reject reparse points for all cache path components and bound the read.
        let mut current=root.clone();
        for part in ["userdata",&id.to_string(),"config","librarycache"]{
            current.push(part);let meta=std::fs::symlink_metadata(&current).ok()?;
            if !meta.is_dir()||meta.file_attributes()&0x400!=0{return None;}
        }
        let meta=std::fs::symlink_metadata(&cache).ok()?;
        if !meta.is_file()||meta.file_attributes()&0x400!=0||meta.len()>MAX_BYTES{return None;}
        if !std::fs::canonicalize(&cache).ok()?.starts_with(std::fs::canonicalize(&current).ok()?){return None;}
        let mut data=Vec::new();std::fs::File::open(&cache).ok()?.take(MAX_BYTES+1).read_to_end(&mut data).ok()?;
        if data.len() as u64>MAX_BYTES||steam()!=Some((id,root)){return None;}
        let v:Value=serde_json::from_slice(&data).ok()?;
        parse(&v)
    }
    #[cfg(not(windows))]{let _=(app,expected);None}
}
#[cfg(test)]mod tests{
    use super::*;
    #[test]fn only_explicit_steam_awards_with_valid_times(){
        let v=json!([["achievements",{"data":{"vecHighlight":[{"strID":"A","bAchieved":true,"rtUnlocked":1700000000},{"strID":"B","rtUnlocked":1700000000},{"strID":"C","bAchieved":false,"rtUnlocked":1700000000},{"strID":"D","bAchieved":true,"rtUnlocked":0},{"strID":"E","bAchieved":true,"rtUnlocked":9999999999999u64}],"vecAchieved":[{"strID":"a","bAchieved":"true","rtUnlocked":1700000000000u64}]}}]]);
        let rows=parse(&v).unwrap();assert_eq!(rows.len(),1);assert_eq!(rows[0]["unlockTime"],1700000000000u64);
    }
    #[test]fn missing_or_partial_cache_is_not_an_empty_snapshot(){
        assert!(parse(&json!([["other",{}]])).is_none());
        assert!(parse(&json!({"achievements":{"data":{}}})).is_none());
        assert_eq!(parse(&json!({"achievements":{"vecAchieved":[]}})),Some(vec![]));
    }
}
