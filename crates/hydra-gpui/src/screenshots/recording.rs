//! Opt-in Windows game-window capture with one hardware encoder process.
//! F9 only works for a tracked foreground game. No desktop or CPU fallback.
use hydra_db::Db;
use std::path::{Path,PathBuf};
const ENABLED:&str="krysta-nvenc-enabled-v1";
const FFMPEG:&str="krysta-nvenc-ffmpeg-v1";
pub fn enabled(db:&Db)->bool{db.get::<bool>(ENABLED)==Some(true)}
pub fn configured_path(db:&Db)->Option<PathBuf>{db.get::<String>(FFMPEG).map(PathBuf::from).filter(|p|valid_path(p))}
fn valid_path(path:&Path)->bool{
    path.is_absolute()&&path.file_name().and_then(|v|v.to_str()).is_some_and(|s|s.eq_ignore_ascii_case("ffmpeg.exe"))
        &&std::fs::symlink_metadata(path).is_ok_and(|m|m.file_type().is_file())
}
pub fn set_path(db:&Db,path:&Path)->Result<(),String>{
    if !valid_path(path){return Err("invalid ffmpeg path".into());}
    db.put(ENABLED,&false).map_err(|e|e.to_string())?;
    db.put(FFMPEG,&path.to_str().ok_or("invalid path")?).map_err(|e|e.to_string())
}
pub fn set_enabled(db:&Db,value:bool)->Result<(),String>{
    if value&&(!cfg!(windows)||configured_path(db).is_none()){return Err("ffmpeg required".into());}
    db.put(ENABLED,&value).map_err(|e|e.to_string())
}
#[cfg(not(windows))]
pub(crate) fn init(_:std::sync::Arc<super::Service>){}
#[cfg(not(windows))]
pub fn finish_game(_: &str){}
#[cfg(not(windows))]
pub fn shutdown(){}

#[cfg(windows)]
mod platform{
    use super::*;
    use std::io::Write;
    use std::os::windows::process::CommandExt;
    use std::process::{Child,Stdio};
    use std::sync::{Arc,Mutex};
    use std::sync::atomic::{AtomicBool,Ordering};
    use std::time::{Duration,Instant};
    use serde_json::json;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState,VK_F9};
    use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
    static EXIT:AtomicBool=AtomicBool::new(false);
    static ACTIVE:Mutex<Option<Session>>=Mutex::new(None);
    static STARTED:AtomicBool=AtomicBool::new(false);
    struct Session{
        child:Child,key:String,hwnd:String,pid:u32,id:String,title:String,
        dir:PathBuf,started:Instant,created_at:String,
    }
    fn announce(key:&'static str,title:String){
        crate::ui_thread::invoke(move|cx|{
            let text=crate::app::tr(key).to_string();
            if key.ends_with("failed"){crate::components::toast::error(text.clone(),cx);}
            else{crate::components::toast::success(text.clone(),cx);}
            crate::services::notify::show_silent("Krysta Launcher".into(),format!("{text}: {title}"));
        });
    }
    fn args(hwnd:&str)->Vec<String>{
        ["-hide_banner","-loglevel","warning","-nostats","-n","-f","gdigrab","-framerate","60","-draw_mouse","0","-i"]
            .iter().map(|s|s.to_string()).chain(std::iter::once(format!("hwnd={hwnd}")))
            .chain(["-an","-vf","scale=trunc(iw/2)*2:trunc(ih/2)*2","-c:v","h264_nvenc","-preset","p4","-rc","vbr","-cq","23","-b:v","0","-pix_fmt","yuv420p","-t","1800","-fs","4294967296","-movflags","+frag_keyframe+empty_moov+default_base_moof","-f","mp4"].iter().map(|s|s.to_string())).collect()
    }
    fn start(service:&super::super::Service)->Result<Session,String>{
        let ffmpeg=configured_path(&service.db).ok_or("ffmpeg not configured")?;
        let root=hydra_db::paths::native_user_data().ok_or("missing data folder")?;
        let dir=root.join("recordings");
        std::fs::create_dir_all(&dir).map_err(|e|e.to_string())?;
        let dir=std::fs::canonicalize(dir).map_err(|e|e.to_string())?;
        let root=std::fs::canonicalize(root).map_err(|e|e.to_string())?;
        if !dir.starts_with(&root){return Err("invalid recordings directory".into());}
        let super::super::foreground::Lookup::Resolved{target,foreground:Some(foreground),..}=
            super::super::foreground::resolve(service,super::super::TriggerSource::Keyboard) else{return Err("no focused game".into());};
        let hwnd=foreground.window_handle.filter(|s|s.parse::<u64>().is_ok_and(|n|n>0)).ok_or("missing window")?;
        let pid=foreground.process_id.ok_or("missing pid")?;
        let id=uuid::Uuid::new_v4().to_string();
        let temp=dir.join(format!("{id}.partial.mp4"));
        let error_log=std::fs::OpenOptions::new().create_new(true).write(true).open(dir.join(format!("{id}.ffmpeg.log"))).map_err(|e|e.to_string())?;
        let child=hydra_core::process::command(&ffmpeg).args(args(&hwnd)).arg(&temp)
            .current_dir(ffmpeg.parent().ok_or("invalid ffmpeg path")?)
            .creation_flags(CREATE_NO_WINDOW).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::from(error_log)).spawn().map_err(|e|e.to_string())?;
        Ok(Session{child,key:target.game_key,hwnd,pid,id,title:target.title,dir,started:Instant::now(),created_at:chrono::Utc::now().to_rfc3339()})
    }
    fn same_focus(s:&Session)->bool{
        hydra_capture::foreground::foreground_window().is_some_and(|w|w.window_handle.as_deref()==Some(s.hwnd.as_str())&&w.process_id==Some(s.pid))
    }
    fn finish(mut s:Session){
        if s.child.try_wait().ok().flatten().is_none(){
            if let Some(mut stdin)=s.child.stdin.take(){let _=stdin.write_all(b"q\n");}
        }
        let deadline=Instant::now()+Duration::from_secs(8);
        let status=loop{
            match s.child.try_wait(){
                Ok(Some(status))=>break Some(status),
                Ok(None) if Instant::now()<deadline=>std::thread::sleep(Duration::from_millis(100)),
                _=>{let _=s.child.kill();let _=s.child.wait();break None;}
            }
        };
        let saved=(||->Result<(),String>{
            if !status.is_some_and(|s|s.success()){return Err("encoder stopped with error".into());}
            let src=s.dir.join(format!("{}.partial.mp4",s.id));
            let size=std::fs::metadata(&src).map_err(|e|e.to_string())?.len();
            if size<1024{return Err("empty capture".into());}
            let dest=s.dir.join(format!("{}.mp4",s.id));
            std::fs::hard_link(&src,&dest).map_err(|e|e.to_string())?;
            let metadata=json!({"id":s.id,"game":s.title,"gameKey":s.key,"format":"mp4","createdAt":s.created_at,"duration":s.started.elapsed().as_secs(),"audio":false,"size":size,"encoder":"h264_nvenc"});
            let mut out=std::fs::OpenOptions::new().create_new(true).write(true).open(s.dir.join(format!("{}.json",s.id))).map_err(|e|e.to_string())?;
            out.write_all(&serde_json::to_vec(&metadata).map_err(|e|e.to_string())?).and_then(|_|out.sync_all()).map_err(|e|e.to_string())?;
            let _=std::fs::remove_file(src);
            if let Some(ctx)=hydra_cloud_save::ctx::try_ctx(){
                if let Some((shop,id))=s.key.split_once(':'){
                    let _=hydra_cloud_save::krysta_media::refresh_recording_index(&ctx,&hydra_cloud_save::model::GameId::new(shop,id));
                }
            }
            Ok(())
        })();
        announce(if saved.is_ok(){"settings.krysta_rec_saved"}else{"settings.krysta_rec_failed"},s.title);
    }
    pub(crate) fn init(service:Arc<super::super::Service>){
        if STARTED.swap(true,Ordering::SeqCst)||hydra_core::test_mode::account_writes_blocked(){return;}
        std::thread::Builder::new().name("krysta-nvenc".into()).spawn(move||{
            let mut was_down=false;
            while !EXIT.load(Ordering::Acquire){
                let on=enabled(&service.db);
                let games=service.has_tracked_games_running();
                let down=on&&games&&(unsafe{GetAsyncKeyState(VK_F9 as i32)}<0);
                let edge=down&&!was_down;
                was_down=down;
                {
                    let mut active=ACTIVE.lock().unwrap_or_else(|e|e.into_inner());
                    if let Some(s)=active.as_mut(){
                        if edge||!on||!service.is_running(&s.key)||!same_focus(s)||s.started.elapsed().as_secs()>=1800||s.child.try_wait().map_or(true,|v|v.is_some()){
                            if let Some(s)=active.take(){finish(s);}
                        }
                    }else if edge&&!EXIT.load(Ordering::Acquire){
                        match start(&service){
                            Ok(s)=>{announce("settings.krysta_rec_started",s.title.clone());*active=Some(s);}
                            Err(e)=>{log::warn!("Krysta NVENC could not start: {e}");announce("settings.krysta_rec_failed",String::new());}
                        }
                    }
                }
                std::thread::sleep(if on&&games{Duration::from_millis(40)}else{Duration::from_millis(800)});
            }
        }).ok();
    }
    pub fn finish_game(key:&str){
        let mut active=ACTIVE.lock().unwrap_or_else(|e|e.into_inner());
        if active.as_ref().is_some_and(|s|s.key==key){if let Some(s)=active.take(){finish(s);}}
    }
    pub fn shutdown(){
        EXIT.store(true,Ordering::Release);
        let mut active=ACTIVE.lock().unwrap_or_else(|e|e.into_inner());
        if let Some(s)=active.take(){finish(s);}
    }
    #[cfg(test)]
    mod tests{
        use super::*;
        #[test]fn hardware_only_window(){
            let a=args("12345");
            assert!(a.contains(&"h264_nvenc".to_string()));
            assert!(a.contains(&"hwnd=12345".to_string()));
            assert!(!a.iter().any(|a|a=="desktop"||a=="libx264"));
        }
    }
}
#[cfg(windows)]
pub(crate) use platform::init;
#[cfg(windows)]
pub use platform::{finish_game,shutdown};
