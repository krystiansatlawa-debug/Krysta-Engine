// Track only child processes actually launched by this Rust backend.
// Never terminate another application's PID or execute a command through a shell.
use crate::{library,store::Store};
use serde_json::{json,Value};
use std::{collections::BTreeMap,process::{Child,Command,Stdio},time::{Duration,Instant}};
type Result<T>=std::result::Result<T,String>;
const CHECKPOINT:Duration=Duration::from_secs(10);

pub fn parse_options(raw:&str)->Result<Vec<String>>{
    if raw.len()>4096||raw.contains('\0'){return Err("Invalid launch options".into());}
    let mut args=Vec::<String>::new();let mut token=String::new();
    let mut quote=None;let mut in_token=false;let mut chars=raw.chars().peekable();
    while let Some(ch)=chars.next(){
        if ch=='\\'&&quote!=Some('\'')&&chars.peek()==Some(&'"'){
            token.push(chars.next().unwrap());in_token=true;continue;
        }
        if ch=='"'||ch=='\''{
            if quote==Some(ch){quote=None;in_token=true;continue;}
            if quote.is_none(){quote=Some(ch);in_token=true;continue;}
        }
        if ch.is_whitespace()&&quote.is_none(){
            if in_token{args.push(std::mem::take(&mut token));in_token=false;}
        }else{token.push(ch);in_token=true;}
    }
    if quote.is_some(){return Err("Niedomknięty cudzysłów w opcjach uruchamiania".into());}
    if in_token{args.push(token);}
    if args.len()>128{return Err("Too many launch arguments".into());}
    // Forward arguments directly to the chosen executable. A leading Steam
    // placeholder is permitted, executable wrappers or shell commands are not.
    if args.first().is_some_and(|s|s=="%command%"){args.remove(0);}
    if args.iter().any(|a|a.contains("%command%")){return Err("Zewnętrzne polecenia uruchamiania nie są jeszcze przeniesione".into());}
    Ok(args)
}

struct Session{child:Child,started:Instant,checkpoint:Instant,wall_started:String}
#[derive(Default)]
pub struct Processes{sessions:BTreeMap<String,Session>}
impl Processes{
    pub fn running(&self,key:&str)->bool{self.sessions.contains_key(key)}
    pub fn key_for_pid(&mut self,pid:u32)->Option<String>{self.sessions.iter_mut().find_map(|(key,s)|if s.child.id()==pid&&s.child.try_wait().ok()==Some(None){Some(key.clone())}else{None})}
    pub fn owned_games(&self)->Vec<(String,u32)>{self.sessions.iter().map(|(key,s)|(key.clone(),s.child.id())).collect()}
    pub fn rows(&self)->Value{
        let now=Instant::now();
        json!(self.sessions.iter().map(|(key,s)|json!({"id":key,"sessionDurationInMillis":now.saturating_duration_since(s.started).as_millis() as u64})).collect::<Vec<_>>())
    }
    pub fn statuses(&self,key:&str)->Value{
        if self.running(key){json!([{"gameKey":key,"status":"game_started","detail":null}])}else{json!([])}
    }
    // Returns whether the persistent library changed (checkpoint or final exit).
    pub fn refresh(&mut self,store:&Store,force:bool)->Result<bool>{
        let now=Instant::now();
        let mut finished=Vec::new();let mut changed=false;
        for (key,s) in &mut self.sessions{
            let exited=s.child.try_wait().map_err(|e|format!("Nie można sprawdzić procesu gry: {e}"))?.is_some();
            let elapsed=now.saturating_duration_since(s.checkpoint);
            if exited||force||elapsed>=CHECKPOINT{
                let mut row=store.get("games",key)?;
                if row.is_object()&&row["isDeleted"].as_bool()!=Some(true){
                    let delta=elapsed.as_millis().min(u64::MAX as u128) as u64;
                    row["playTimeInMilliseconds"]=json!(library::millis(&row["playTimeInMilliseconds"]).saturating_add(delta));
                    row["lastTimePlayed"]=json!(s.wall_started);
                    store.put("games",key,&row)?;
                    changed=true;
                }
                s.checkpoint=now;
            }
            if exited{finished.push(key.clone());}
        }
        for key in finished{self.sessions.remove(&key);}
        Ok(changed)
    }
    pub fn start(&mut self,store:&Store,key:&str,requested_path:&str,requested_options:Option<&str>)->Result<()>{
        self.refresh(store,false)?;
        if self.running(key){return Err("Gra jest już uruchomiona".into());}
        let row=library::game(store,key)?;
        library::check_launchable(&row)?;
        let saved=row["executablePath"].as_str().ok_or("Najpierw wybierz plik EXE gry")?;
        if !library::same_path(saved,requested_path){return Err("Ścieżka gry nie odpowiada zapisanej w bibliotece".into());}
        let path=library::executable(saved)?;
        let options=row["launchOptions"].as_str().unwrap_or("");
        let args=parse_options(options)?;
        if let Some(requested)=requested_options{
            if parse_options(requested)?!=args{return Err("Najpierw zapisz zmienione opcje uruchamiania".into());}
        }
        #[cfg(not(windows))]
        {let _=(path,args);return Err("Uruchamianie gier w tej migracji obsługuje Windows".into());}
        #[cfg(windows)]
        {
            let parent=path.parent().ok_or("Brak folderu gry")?;
            let mut command=Command::new(&path);
            command.args(args).current_dir(parent).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
            let child=command.spawn().map_err(|e|format!("Nie można uruchomić gry: {e}"))?;
            let started=Instant::now();let wall_started=library::timestamp();
            self.sessions.insert(key.to_owned(),Session{child,started,checkpoint:started,wall_started:wall_started.clone()});
            let mut row=row;row["lastTimePlayed"]=json!(wall_started);
            store.put("games",key,&row)?;
            Ok(())
        }
    }
    pub fn close(&mut self,store:&Store,key:&str)->Result<()>{
        self.refresh(store,false)?;
        let Some(s)=self.sessions.get_mut(key) else{return Err("Krysta nie uruchomiła tego procesu. Zamknij grę w jej własnym oknie.".into());};
        // Child handle belongs to this process; avoid taskkill by image/PID.
        s.child.kill().map_err(|e|format!("Nie można zamknąć gry: {e}"))?;
        s.child.wait().map_err(|e|format!("Nie można potwierdzić zamknięcia gry: {e}"))?;
        self.refresh(store,true)?;
        Ok(())
    }
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn options_are_forwarded_as_arguments_not_shell(){
        assert_eq!(parse_options(r#"--fullscreen --name "Test Game" 'test mode'"#).unwrap(),vec!["--fullscreen","--name","Test Game","test mode"]);
        assert_eq!(parse_options(r#"%command% --path "C:\Games\Demo""#).unwrap(),vec!["--path",r#"C:\Games\Demo"#]);
        assert_eq!(parse_options("a & b").unwrap(),vec!["a","&","b"]);
        assert!(parse_options("cmd /c %command%").is_err());
        assert!(parse_options("\"missing").is_err());
    }
    #[cfg(windows)]
    #[test]
    #[ignore="separate process fixture invoked by owned_child_lifecycle"]
    fn child_wait_fixture(){std::thread::sleep(Duration::from_secs(15));}
    #[cfg(windows)]
    #[test]fn owned_child_lifecycle(){
        let db=Store::test_memory().unwrap();
        let executable=std::env::current_exe().unwrap();
        let path=executable.to_str().unwrap();
        let opts="--ignored --exact processes::tests::child_wait_fixture";
        let key="custom:fixture";
        db.put("games",key,&json!({"shop":"custom","objectId":"fixture","executablePath":path,"launchOptions":opts,"playTimeInMilliseconds":0})).unwrap();
        let mut processes=Processes::default();
        assert!(processes.start(&db,key,r"C:\not-the-selected-game.exe",None).is_err());
        processes.start(&db,key,path,Some(opts)).unwrap();
        assert!(processes.start(&db,key,path,Some(opts)).is_err());
        assert_eq!(processes.rows()[0]["id"],key);
        std::thread::sleep(Duration::from_millis(100));
        assert!(processes.refresh(&db,true).unwrap());
        assert!(library::millis(&db.get("games",key).unwrap()["playTimeInMilliseconds"])>0);
        processes.close(&db,key).unwrap();
        assert!(processes.rows().as_array().unwrap().is_empty());
        assert!(processes.close(&db,key).is_err());
    }
}
