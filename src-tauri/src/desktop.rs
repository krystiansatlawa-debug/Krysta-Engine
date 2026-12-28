// Native file chooser and process launch path grants for the trusted main UI.
use serde_json::{json,Value};
use std::{collections::HashSet,path::{Path,PathBuf}};
type Result<T>=std::result::Result<T,String>;
#[derive(Default)]
pub struct Selections{executables:HashSet<PathBuf>}
impl Selections{
    pub fn remember(&mut self,paths:&[String]){
        for path in paths{
            if let Ok(p)=crate::library::executable(path){
                if self.executables.len()>=2048{self.executables.clear();}
                self.executables.insert(p);
            }
        }
    }
    pub fn contains(&self,path:&str)->bool{
        crate::library::executable(path).is_ok_and(|p|self.executables.contains(&p))
    }
}
#[derive(Debug)]
struct Picker{directories:bool,multiple:bool,title:String,default:Option<PathBuf>,filters:Vec<(String,Vec<String>)>}
fn picker(options:&Value)->Result<Picker>{
    let obj=options.as_object().ok_or("Invalid dialog options")?;
    let props=obj.get("properties").and_then(Value::as_array).cloned().unwrap_or_default();
    let has=|p:&str|props.iter().any(|v|v.as_str()==Some(p));
    if has("openFile")&&has("openDirectory"){return Err("Wybierz osobno plik lub folder".into());}
    let directories=has("openDirectory");let multiple=has("multiSelections");
    let title=obj.get("title").and_then(Value::as_str).filter(|v|v.len()<=256).unwrap_or("Krysta — wybierz plik lub folder").to_owned();
    let default=obj.get("defaultPath").and_then(Value::as_str).filter(|v|v.len()<=32768).map(PathBuf::from).filter(|p|p.is_absolute());
    let mut filters=Vec::new();
    if let Some(items)=obj.get("filters").and_then(Value::as_array){
        if items.len()>20{return Err("Too many dialog filters".into());}
        for item in items{
            let name=item["name"].as_str().filter(|s|s.len()<=256).ok_or("Invalid filter name")?;
            let extensions=item["extensions"].as_array().ok_or("Invalid dialog extensions")?;
            if extensions.is_empty()||extensions.len()>100{return Err("Invalid dialog extensions".into());}
            let mut exts=Vec::new();
            for ext in extensions{
                let ext=ext.as_str().filter(|s|*s=="*"||(!s.is_empty()&&s.len()<=16&&s.bytes().all(|b|b.is_ascii_alphanumeric()))).ok_or("Invalid extension")?;
                exts.push(ext.to_owned());
            }
            filters.push((name.to_owned(),exts));
        }
    }
    Ok(Picker{directories,multiple,title,default,filters})
}
pub fn choose(window:tauri::WebviewWindow,options:Value)->Result<Vec<String>>{
    let options=picker(&options)?;
    #[cfg(not(windows))]
    {let _=(window,options);return Err("Native Windows dialog is unavailable on this system".into());}
    #[cfg(windows)]
    {
        let mut dialog=rfd::FileDialog::new().set_title(&options.title).set_parent(&window);
        if let Some(path)=&options.default{
            if path.is_dir(){dialog=dialog.set_directory(path);}
            else if let Some(parent)=path.parent().filter(|p|p.is_dir()){
                dialog=dialog.set_directory(parent);
                if let Some(file)=path.file_name().and_then(|s|s.to_str()){dialog=dialog.set_file_name(file);}
            }
        }
        if !options.directories{for (name,extensions) in &options.filters{dialog=dialog.add_filter(name,extensions);}}
        let selected=match (options.directories,options.multiple){
            (true,true)=>dialog.pick_folders(),
            (true,false)=>dialog.pick_folder().map(|p|vec![p]),
            (false,true)=>dialog.pick_files(),
            (false,false)=>dialog.pick_file().map(|p|vec![p]),
        };
        Ok(selected.unwrap_or_default().into_iter().map(|p|p.to_string_lossy().to_string()).collect())
    }
}
pub fn dialog_response(paths:&[String])->Value{json!({"canceled":paths.is_empty(),"filePaths":paths})}
pub fn reveal_executable(path:&str)->Result<()>{
    let p=Path::new(path);
    let canonical=crate::library::executable(path)?;
    #[cfg(not(windows))]
    {let _=(p,canonical);return Err("Native Windows file explorer is unavailable".into());}
    #[cfg(windows)]
    {
        // Use the system Explorer binary, not a shell or PATH-resolved command.
        let root=std::env::var_os("SystemRoot").map(PathBuf::from).ok_or("Windows directory unavailable")?;
        let dir=p.parent().ok_or("Game folder unavailable")?;
        let _=canonical;
        std::process::Command::new(root.join("explorer.exe")).arg(dir)
            .spawn().map_err(|e|format!("Nie można otworzyć folderu: {e}"))?;
        Ok(())
    }
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn picker_and_cancel_contract(){
        let o=picker(&json!({"properties":["openFile","multiSelections"],"filters":[{"name":"Executables","extensions":["exe"]}]})).unwrap();
        assert!(!o.directories&&o.multiple);assert_eq!(o.filters[0].1,vec!["exe"]);
        assert!(picker(&json!({"properties":["openFile","openDirectory"]})).is_err());
        assert_eq!(dialog_response(&[]),json!({"canceled":true,"filePaths":[]}));
        assert_eq!(dialog_response(&["game.exe".into()]),json!({"canceled":false,"filePaths":["game.exe"]}));
    }
}
