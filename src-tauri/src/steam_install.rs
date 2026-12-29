// Read-only Steam install manifests. The official Steam client performs installs,
// uninstalls and integrity verification; Krysta never deletes Steam files.
use std::{path::{Path,PathBuf},io::Read,collections::BTreeMap};
use serde_json::{json,Value};
type Result<T>=std::result::Result<T,String>;
const MAX_VDF:u64=4*1024*1024;
#[derive(Debug)]
enum Vdf{Text(String),Object(BTreeMap<String,Vdf>)}
impl Vdf{
    fn get(&self,key:&str)->Option<&Self>{if let Self::Object(v)=self{v.get(&key.to_ascii_lowercase())}else{None}}
    fn text(&self,key:&str)->Option<&str>{if let Some(Self::Text(s))=self.get(key){Some(s)}else{None}}
}
struct Parser<'a>{bytes:&'a[u8],i:usize,n:usize}
impl<'a> Parser<'a>{
    fn skip(&mut self){
        loop{
            while self.bytes.get(self.i).is_some_and(|c|c.is_ascii_whitespace()){self.i+=1;}
            if self.bytes.get(self.i..self.i+2)==Some(b"//"){while self.bytes.get(self.i).is_some_and(|c|*c!=b'\n'){self.i+=1;}}
            else{break;}
        }
    }
    fn quoted(&mut self)->Option<String>{
        self.skip();if self.bytes.get(self.i)!=Some(&b'"'){return None;}self.i+=1;let mut s=Vec::new();
        loop{
            let c=*self.bytes.get(self.i)?;self.i+=1;
            if c==b'"'{break;}
            if c==b'\\'{let next=*self.bytes.get(self.i)?;if next==b'\\'||next==b'"'{s.push(next);self.i+=1;}else{s.push(c);}}
            else{s.push(c);}
            if s.len()>16384{return None;}
        }
        String::from_utf8(s).ok()
    }
    fn object(&mut self,depth:u8,close:bool)->Option<Vdf>{
        if depth>16{return None;}let mut rows=BTreeMap::new();
        loop{
            self.skip();
            if self.i==self.bytes.len(){return (!close).then_some(Vdf::Object(rows));}
            if self.bytes[self.i]==b'}'{self.i+=1;return close.then_some(Vdf::Object(rows));}
            self.n+=1;if self.n>100_000{return None;}
            let key=self.quoted()?.to_ascii_lowercase();self.skip();
            let value=if self.bytes.get(self.i)==Some(&b'{'){self.i+=1;self.object(depth+1,true)?}else{Vdf::Text(self.quoted()?)};
            if rows.insert(key,value).is_some(){return None;}
        }
    }
}
fn parse(s:&str)->Option<Vdf>{Parser{bytes:s.trim_start_matches('\u{feff}').as_bytes(),i:0,n:0}.object(0,false)}
fn safe_meta(path:&Path,dir:bool)->Option<std::fs::Metadata>{
    let m=std::fs::symlink_metadata(path).ok()?;
    if m.file_type().is_symlink()||if dir{!m.is_dir()}else{!m.is_file()}{return None;}
    #[cfg(windows)]{use std::os::windows::fs::MetadataExt;if m.file_attributes()&0x400!=0{return None;}}
    Some(m)
}
fn read(path:&Path)->Option<Vdf>{
    if safe_meta(path,false)?.len()>MAX_VDF{return None;}
    let mut data=Vec::new();std::fs::File::open(path).ok()?.take(MAX_VDF+1).read_to_end(&mut data).ok()?;
    if data.len() as u64>MAX_VDF{return None;}parse(std::str::from_utf8(&data).ok()?)
}
pub fn app_id(id:&str)->bool{id.len()<=10&&id.bytes().all(|b|b.is_ascii_digit())&&id.parse::<u32>().is_ok_and(|v|v>0&&v.to_string()==id)}
#[cfg(windows)]
fn client_root()->Option<PathBuf>{
    use winreg::{RegKey,enums::HKEY_CURRENT_USER};
    let key=RegKey::predef(HKEY_CURRENT_USER).open_subkey("Software\\Valve\\Steam").ok()?;
    let path:String=key.get_value("SteamPath").ok()?;
    let root=std::fs::canonicalize(path).ok()?;
    safe_meta(&root,true)?;safe_meta(&root.join("steam.exe"),false)?;Some(root)
}
#[cfg(not(windows))]
fn client_root()->Option<PathBuf>{None}
fn folders(root:&Path)->Vec<PathBuf>{
    let mut dirs=vec![root.to_path_buf()];
    let Some(apps)=safe_meta(&root.join("steamapps"),true).and_then(|_|read(&root.join("steamapps").join("libraryfolders.vdf"))) else{return dirs;};
    if let Some(Vdf::Object(rows))=apps.get("libraryfolders"){
        for (k,v) in rows.iter().filter(|(k,_)|k.parse::<u32>().is_ok()).take(128){
            let _=k;
            let path=match v{Vdf::Text(p)=>Some(p.as_str()),Vdf::Object(_)=>v.text("path")};
            let Some(p)=path.map(PathBuf::from).filter(|p|p.is_absolute())else{continue;};
            #[cfg(windows)]{use std::path::{Component,Prefix};if !matches!(p.components().next(),Some(Component::Prefix(x)) if matches!(x.kind(),Prefix::Disk(_)|Prefix::VerbatimDisk(_))){continue;}}
            if safe_meta(&p,true).is_none(){continue;}let Ok(path)=std::fs::canonicalize(p)else{continue;};
            if !dirs.contains(&path){dirs.push(path);}
        }
    }
    dirs
}
fn install_name(name:&str)->bool{
    !name.is_empty()&&name.len()<=255&&!name.contains(['\\','/',':'])&&name!="."&&name!=".."&&!name.chars().any(char::is_control)&&!name.ends_with(['.',' '])
}
fn manifest_info(dir:&Path,id:&str)->Option<(PathBuf,Value)>{
    if !app_id(id){return None;}
    let apps=dir.join("steamapps");safe_meta(&apps,true)?;
    let v=read(&apps.join(format!("appmanifest_{id}.acf")))?;let app=v.get("appstate")?;
    if app.text("appid")?!=id{return None;}
    let flags=app.text("stateflags")?.parse::<u64>().ok()?;
    if flags&4==0{return None;}
    let name=app.text("installdir")?;if !install_name(name){return None;}
    let common=apps.join("common");safe_meta(&common,true)?;
    let path=common.join(name);safe_meta(&path,true)?;
    let actual=std::fs::canonicalize(&path).ok()?;let base=std::fs::canonicalize(common).ok()?;
    if actual==base||!actual.starts_with(base){return None;}
    let required=flags&2!=0;
    let percent=app.text("bytestodownload").and_then(|s|s.parse::<u64>().ok()).zip(app.text("bytesdownloaded").and_then(|s|s.parse::<u64>().ok())).and_then(|(total,done)|if required&&total>0&&done<=total{Some(((done as u128*100)/total as u128) as u64)}else{None});
    let build=app.text("buildid").filter(|s|!s.is_empty()&&s.len()<=20&&s.bytes().all(|c|c.is_ascii_digit()));
    Some((actual,json!({"buildId":build,"updateRequired":required,"downloadPercent":percent})))
}
fn installed(id:&str)->Option<(PathBuf,Value)>{
    let root=client_root()?;folders(&root).iter().find_map(|p|manifest_info(p,id))
}
pub fn executable_matches(id:&str,path:&str)->bool{
    let Some((dir,_))=installed(id)else{return false;};
    let Ok(exe)=crate::library::executable(path)else{return false;};
    exe!=dir&&exe.starts_with(&dir)
}
pub fn status(id:&str,exe:Option<&str>)->Option<Value>{
    let (dir,v)=installed(id)?;
    if let Some(path)=exe.filter(|s|!s.is_empty()){
        let p=crate::library::executable(path).ok()?;
        if p==dir||!p.starts_with(&dir){return None;}
    }
    Some(v)
}
pub fn action(id:&str,action:&str)->Result<()>{
    if !app_id(id)||!["install","uninstall","validate","details"].contains(&action){return Err("Invalid Steam app action".into());}
    if client_root().is_none(){return Err("Steam client not installed".into());}
    if ["validate","uninstall"].contains(&action)&&installed(id).is_none(){return Err("No matching Steam installation".into());}
    let url=if action=="details"{format!("steam://nav/games/details/{id}")}else{format!("steam://{action}/{id}")};
    open::that(url).map_err(|e|e.to_string())
}
pub fn inspect_executable(path:&str)->Result<Value>{
    use sha2::{Sha256,Digest};
    let path=crate::library::executable(path)?;
    let mut file=std::fs::File::open(&path).map_err(|e|e.to_string())?;
    let before=file.metadata().map_err(|e|e.to_string())?;
    if !before.is_file()||before.len()==0||before.len()>8*1024*1024*1024{return Err("Invalid executable size".into());}
    let mut sha=Sha256::new();let mut buf=vec![0u8;256*1024];let mut bytes=0u64;
    loop{let n=file.read(&mut buf).map_err(|e|e.to_string())?;if n==0{break;}bytes+=n as u64;if bytes>before.len(){return Err("Executable changed during verification".into());}sha.update(&buf[..n]);}
    let after=std::fs::metadata(&path).map_err(|e|e.to_string())?;
    if bytes!=before.len()||after.len()!=before.len()||before.modified().ok()!=after.modified().ok(){return Err("Executable changed during verification".into());}
    Ok(json!({"mode":"local","sha256":format!("{:x}",sha.finalize()),"size":bytes}))
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn manifest_reads_actual_installed_state_and_progress(){
        let t=tempfile::tempdir().unwrap();let apps=t.path().join("steamapps");std::fs::create_dir_all(apps.join("common").join("Portal 2")).unwrap();
        let data=r#""AppState" { "appid" "620" "StateFlags" "6" "installdir" "Portal 2" "buildid" "123" "BytesToDownload" "1000" "BytesDownloaded" "249" }"#;
        let f=apps.join("appmanifest_620.acf");std::fs::write(&f,data).unwrap();
        let (_,v)=manifest_info(t.path(),"620").unwrap();assert_eq!(v["updateRequired"],true);assert_eq!(v["downloadPercent"],24);assert_eq!(v["buildId"],"123");
        std::fs::write(&f,data.replace("Portal 2","../wrong")).unwrap();assert!(manifest_info(t.path(),"620").is_none());
        std::fs::write(&f,data.replace("\"6\"","\"2\"")).unwrap();assert!(manifest_info(t.path(),"620").is_none());
    }
    #[test]fn vdf_and_protocol_validation(){
        let v=parse(r#""libraryfolders" { "0" { "path" "C:\\Steam" "apps" { "620" "123" } } }"#).unwrap();
        assert_eq!(v.get("libraryfolders").unwrap().get("0").unwrap().text("path"),Some(r"C:\Steam"));
        assert!(parse(r#""a" "1" "A" "2""#).is_none());
        for id in ["0","0620","620/../../","1?x","4294967296",""]{assert!(!app_id(id));}
        assert!(app_id("620"));
    }
}
