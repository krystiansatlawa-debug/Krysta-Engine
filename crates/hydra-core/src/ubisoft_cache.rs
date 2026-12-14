//! Read-only import of the older plaintext Ubisoft client catalogue.
//! This is catalogue metadata, not an authenticated ownership response.
//! Format reference: PlayniteExtensions UplayLibrary Models/LocalCache.cs
//! (wire schema only). No credential store, cookies or encrypted files read.
use prost::Message;
use std::collections::{BTreeMap, HashSet};
use std::io::Read;
use std::path::PathBuf;
const MAX_SIZE: usize = 32 * 1024 * 1024;

#[derive(Clone, PartialEq, Message)]
struct Cache {
    #[prost(message, repeated, tag="1")]
    games: Vec<CacheGame>,
}
#[derive(Clone, PartialEq, Message)]
struct CacheGame {
    #[prost(uint32, tag="1")]
    product: u32,
    #[prost(uint32, tag="2")]
    install: u32,
    #[prost(string, tag="3")]
    info: String,
}
#[derive(Debug, PartialEq, Eq)]
pub struct Game { pub id: u32, pub title: String }

fn scalar(input: &str) -> Option<String> {
    let v = input.trim();
    if v.is_empty() || matches!(v,"null"|"~"|"|"|">"|"{}"|"[]") { return None; }
    let s = if v.starts_with('"') {
        serde_json::from_str::<String>(v).ok()?
    } else if v.starts_with('\'') {
        v.strip_prefix('\'')?.strip_suffix('\'')?.replace("''","'")
    } else {
        if v.starts_with(['[','{','&','*','!','|','>']) || v.contains(" #") { return None; }
        v.to_owned()
    };
    (!s.trim().is_empty() && s.chars().count()<=250 && !s.chars().any(char::is_control)).then_some(s)
}

/// Only a conservative subset of the client's YAML metadata is accepted.
/// Unknown quoting, multiline values and uncertain game types are skipped.
fn product(info: &str) -> (Option<String>, HashSet<u32>) {
    if info.len()>1024*1024 { return (None,HashSet::new()); }
    let mut section="";
    let mut field_indent=None;
    let mut field="";
    let mut name=None;
    let mut launch=false;
    let mut blocked=false;
    let mut loc=BTreeMap::new();
    let mut dlc=HashSet::new();
    let mut loc_default_indent=None;
    for line in info.lines() {
        let trimmed=line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') { continue; }
        if line.contains('\t') { return (None,HashSet::new()); }
        let indent=line.len()-line.trim_start().len();
        let Some((key,value))=trimmed.split_once(':') else { continue; };
        let key=key.trim();
        let value=value.trim();
        if indent==0 {
            section=if matches!(key,"root"|"localizations") && value.is_empty() {key} else {""};
            field_indent=None;
            loc_default_indent=None;
            field="";
            continue;
        }
        if section=="root" {
            let base=*field_indent.get_or_insert(indent);
            if indent==base {
                field=key;
                match key {
                    "name"=>name=scalar(value),
                    "start_game"=>launch=value.is_empty() || value=="{}",
                    "third_party_platform"=>blocked|=!matches!(value,"null"|"~"),
                    "is_ulc"=>blocked|=!matches!(value,"false"|"False"|"0"|"null"|"~"),
                    _=>{}
                }
            } else if indent>base && field=="addons" && (key=="id"||key=="- id") {
                if let Ok(id)=value.parse::<u32>() { dlc.insert(id); }
            }
        } else if section=="localizations" {
            if key=="default" && value.is_empty() { loc_default_indent=Some(indent); continue; }
            if let Some(base)=loc_default_indent {
                if indent<=base { loc_default_indent=None; }
                else if let (Some(k),Some(v))=(scalar(key),scalar(value)) { loc.insert(k,v); }
            }
        }
    }
    let title=name.and_then(|n| {
        if let Some(v)=loc.get(&n) { return Some(v.clone()); }
        if n.starts_with(['$','@','{']) || n.starts_with("loc_") || n.starts_with("LOC_") { None } else { Some(n) }
    });
    (if launch && !blocked {title} else {None},dlc)
}
pub fn parse(bytes: &[u8]) -> Result<Vec<Game>,String> {
    if bytes.is_empty() || bytes.len()>MAX_SIZE {return Err("Unsupported catalogue size".into());}
    let cache=Cache::decode(bytes).map_err(|_|"Unsupported catalogue encoding".to_owned())?;
    if cache.games.len()>30000 {return Err("Catalogue too large".into());}
    let mut entries=BTreeMap::<u32,HashSet<String>>::new();
    let mut addons=HashSet::new();
    for row in cache.games {
        let (title,dlcs)=product(&row.info);
        addons.extend(dlcs);
        if row.product>0 {
            if let Some(title)=title {entries.entry(row.product).or_default().insert(title);}
        }
    }
    let out:Vec<Game>=entries.into_iter().filter_map(|(id,titles)| {
        if addons.contains(&id)||titles.len()!=1 {return None;}
        Some(Game{id,title:titles.into_iter().next()?})
    }).collect();
    if out.is_empty() { Err("No supported game metadata".into()) } else { Ok(out) }
}
pub fn read_local() -> Result<Vec<Game>,String> {
    if !cfg!(windows) {return Err("Windows only".into());}
    let mut paths=Vec::<PathBuf>::new();
    if let Some(base)=std::env::var_os("LOCALAPPDATA") {
        paths.push(PathBuf::from(base).join("Ubisoft Game Launcher/cache/configuration/configurations"));
    }
    for key in ["ProgramFiles(x86)","ProgramFiles"] {
        if let Some(base)=std::env::var_os(key) {
            paths.push(PathBuf::from(base).join("Ubisoft/Ubisoft Game Launcher/cache/configuration/configurations"));
        }
    }
    for path in paths {
        let Ok(file)=std::fs::File::open(path) else {continue;};
        let mut bytes=Vec::new();
        if file.take((MAX_SIZE+1) as u64).read_to_end(&mut bytes).is_ok() {
            if let Ok(games)=parse(&bytes) {return Ok(games);}
        }
    }
    Err("No supported plaintext Ubisoft catalogue".into())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn filters_dlc_and_external_platforms() {
        let rows=[
            (10,"root:\n  name: Game A\n  start_game:\n    online:\n      enabled: true\n  addons:\n    - id: 11"),
            (11,"root:\n  name: Extra\n  start_game:\n    online: {}"),
            (12,"root:\n  name: Steam copy\n  start_game:\n    online: {}\n  third_party_platform:\n    name: steam"),
            (13,"root:\n  name: $title\n  start_game:\n    online: {}\nlocalizations:\n  default:\n    $title: 'Game B'"),
        ];
        let bytes=Cache{games:rows.into_iter().map(|(product,info)|CacheGame{product,install:0,info:info.into()}).collect()}.encode_to_vec();
        let games=parse(&bytes).unwrap();
        assert_eq!(games,vec![Game{id:10,title:"Game A".into()},Game{id:13,title:"Game B".into()}]);
    }
    #[test]
    fn corrupt_input_rejected() {assert!(parse(b"not a protobuf").is_err());}
}
