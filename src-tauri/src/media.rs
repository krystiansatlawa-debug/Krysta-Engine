// Free private capture. Only a native game child in the foreground may
// trigger capture. No whole-desktop capture, global input logging, or upload.
use crate::{Backend,store::Store};
use serde_json::{json,Value};
use std::{path::{Path,PathBuf},sync::{Arc,atomic::{AtomicBool,Ordering}},time::{Duration,Instant}};
use tauri::{AppHandle,Emitter,Manager,WebviewWindow};
type Result<T>=std::result::Result<T,String>;
const SHOTS:&str="nativeScreenshots";
const CLIPS:&str="nativeRecordings";
#[derive(Default)]
pub struct Media{active:AtomicBool,recording:AtomicBool,manual:AtomicBool,stop:Arc<AtomicBool>,error:std::sync::Mutex<String>}
fn err(e:impl std::fmt::Display)->String{e.to_string()}
fn now()->u64{std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64}
fn config(db:&Store)->Result<Value>{
    let saved=db.get("nativeMedia","recordingSettings")?;
    let mut defaults=json!({"enabled":false,"seconds":15,"audio":false,"microphone":false,"preSeconds":0,"quality":1080,"fps":60,"codec":"auto","hardwareOnly":false,"hotkey":"F9","hotkeyVersion":1,"encoderPreferenceVersion":1,"controllerCombo":[]});
    if let Some(obj)=saved.as_object(){for(k,v)in obj{if defaults.get(k).is_some(){defaults[k]=v.clone();}}}
    Ok(defaults)
}
fn normalize(v:&Value)->Result<Value>{
    if !v.is_object(){return Err("Invalid recording settings".into());}
    let mut s=json!({});
    for k in ["enabled","audio","microphone","hardwareOnly"]{s[k]=json!(v[k].as_bool().ok_or("Invalid recording setting")?);}
    for (key,choices) in [("seconds",&[5,10,15,30,45,60][..]),("preSeconds",&[0,5,10,15,30,60,120,300][..]),("quality",&[720,1080,1440,2160][..]),("fps",&[30,60,120][..])]{
        let n=v[key].as_u64().filter(|n|choices.contains(n)).ok_or("Invalid recording value")?;s[key]=json!(n);
    }
    let codec=v["codec"].as_str().filter(|s|["auto","avc","hevc","av1"].contains(s)).ok_or("Invalid recording codec")?;
    let hotkey=v["hotkey"].as_str().filter(|s|["","F9","Alt+F9","Control+Shift+F9","Control+Shift+F8"].contains(s)).ok_or("Invalid recording shortcut")?;
    let combo=v["controllerCombo"].as_array().ok_or("Invalid controller combo")?;
    if !combo.is_empty()&&combo_mask(&v["controllerCombo"]).is_none(){return Err("Invalid controller combo".into());}
    if s["enabled"]==true&&(s["microphone"]==true||s["preSeconds"]!=0||s["hardwareOnly"]==true||codec=="av1"){
        return Err("Native capture currently supports H.264/HEVC clips with optional game-process audio; microphone, instant replay, AV1 and hardware-only selection are not verified".into());
    }
    s["codec"]=json!(codec);s["hotkey"]=json!(hotkey);s["controllerCombo"]=json!(combo);
    s["hotkeyVersion"]=json!(1);s["encoderPreferenceVersion"]=json!(1);Ok(s)
}
fn root(app:&AppHandle,video:bool)->Result<PathBuf>{
    let path=app.path().app_data_dir().map_err(err)?.join(if video{"recordings"}else{"screenshots"});
    std::fs::create_dir_all(&path).map_err(err)?;
    let st=std::fs::symlink_metadata(&path).map_err(err)?;
    if !st.is_dir()||st.file_type().is_symlink(){return Err("Unsafe private media folder".into());}
    #[cfg(windows)]{use std::os::windows::fs::MetadataExt;if st.file_attributes()&0x400!=0{return Err("Unsafe media folder".into());}}
    Ok(path)
}
fn valid_id(id:&str)->bool{uuid::Uuid::parse_str(id).is_ok_and(|v|v.to_string()==id)}
fn path_for(app:&AppHandle,id:&str,video:bool)->Result<PathBuf>{
    if !valid_id(id){return Err("Invalid media ID".into());}
    Ok(root(app,video)?.join(format!("{id}.{}",if video{"mp4"}else{"png"})))
}
fn safe_file(path:&Path)->bool{
    std::fs::symlink_metadata(path).is_ok_and(|m|m.is_file()&&!m.file_type().is_symlink()&&m.len()>0)
}
fn list(app:&AppHandle,db:&Store,video:bool,owner:Option<&str>)->Result<Vec<Value>>{
    let mut rows=Vec::new();
    for row in db.list(if video{CLIPS}else{SHOTS},false)?.as_array().into_iter().flatten(){
        if row["ownerId"].as_str()!=owner{continue;}
        let Some(id)=row[if video{"id"}else{"clientId"}].as_str().filter(|s|valid_id(s))else{continue};
        if let Ok(path)=path_for(app,id,video){
            if safe_file(&path){let mut row=row.clone();if !video{row["path"]=json!(path.to_string_lossy());}rows.push(row);}
        }
    }
    rows.sort_by(|a,b|if video{b["createdAt"].as_str().cmp(&a["createdAt"].as_str())}else{b["capturedAt"].as_u64().cmp(&a["capturedAt"].as_u64())});
    Ok(rows)
}
fn owner(state:&Backend)->Option<String>{state.hydra.current_owner()}
pub fn handle(window:&WebviewWindow,state:&Backend,channel:&str,args:&[Value])->Result<Value>{
    let app=window.app_handle();let owner=owner(state);
    let db=state.store.lock().map_err(err)?;
    match channel{
        "getScreenshotInputStatus"=>Ok(json!({"active":cfg!(windows)&&!state.processes.try_lock().ok().is_none_or(|p|p.rows().as_array().is_none_or(|a|a.is_empty())),"keyboardBackend":if cfg!(windows){"windows-key-state"}else{"unavailable"},"gamepadBackend":if cfg!(windows){"xinput"}else{"unavailable"},"hint":if cfg!(windows){Value::Null}else{json!("gamepad_unavailable")}})),
        "getScreenshotsFolderPath"|"getScreenshotsPath"=>Ok(json!(root(app,false)?.to_string_lossy())),
        "openScreenshotsFolder"=>{open::that(root(app,false)?).map_err(err)?;Ok(Value::Null)},
        "getLocalScreenshots"|"getLocalScreenshotsForGame"|"countLocalScreenshotFilesForGame"=>{
            let mut rows=list(app,&db,false,owner.as_deref())?;
            if channel!="getLocalScreenshots"{
                let shop=args.first().and_then(Value::as_str).ok_or("Missing shop")?;
                let id=args.get(1).and_then(Value::as_str).ok_or("Missing game")?;
                rows.retain(|r|r["shop"].as_str()==Some(shop)&&r["objectId"].as_str()==Some(id));
            }
            if channel=="countLocalScreenshotFilesForGame"{Ok(json!(rows.len()))}else{Ok(json!(rows))}
        }
        "krysta:game-media-status"=>{
            let shop=args.first().and_then(Value::as_str).ok_or("Missing shop")?;let id=args.get(1).and_then(Value::as_str).ok_or("Missing game")?;
            let key=crate::library::key(shop,id)?;
            let shots=list(app,&db,false,owner.as_deref())?.into_iter().filter(|r|r["shop"].as_str()==Some(shop)&&r["objectId"].as_str()==Some(id)).count();
            let clips=list(app,&db,true,owner.as_deref())?.into_iter().filter(|r|r["gameKey"].as_str()==Some(key.as_str())).collect::<Vec<_>>();
            Ok(json!({"screenshots":{"state":if shots==0{"empty"}else{"unavailable"},"total":shots,"synced":0},"recordings":{"state":if clips.is_empty(){"empty"}else{"unavailable"},"total":clips.len(),"synced":0},"clips":clips}))
        }
        "getPublishedScreenshotIdsForGame"=>Ok(json!([])),
        "krysta:recordings-state"=>{
            let clips=list(app,&db,true,owner.as_deref())?;
            Ok(json!({"supported":cfg!(windows),"settings":config(&db)?,"folder":root(app,true)?.to_string_lossy(),"recording":state.media.recording.load(Ordering::Acquire),"manualRecording":state.media.manual.load(Ordering::Acquire),"buffering":false,"shortcutError":false,"replayShortcutError":false,"lastError":state.media.error.lock().map_err(err)?.clone(),"usedBytes":clips.iter().filter_map(|r|r["size"].as_u64()).sum::<u64>(),"clips":clips}))
        }
        "krysta:recordings-settings"=>{let v=normalize(args.first().ok_or("Missing recording settings")?)?;db.put("nativeMedia","recordingSettings",&v)?;if v["enabled"]==false{state.media.stop.store(true,Ordering::Release);}Ok(Value::Null)},
        "krysta:recording-stop"=>{state.media.stop.store(true,Ordering::Release);Ok(Value::Null)},
        "krysta:recordings-folder"=>{open::that(root(app,true)?).map_err(err)?;Ok(Value::Null)},
        "krysta:recording-open"|"krysta:recording-delete"|"krysta:recording-read"|"deleteLocalScreenshot"=>{
            let video=channel!="deleteLocalScreenshot";
            let id=args.first().and_then(Value::as_str).filter(|s|valid_id(s)).ok_or("Invalid media identifier")?;
            let namespace=if video{CLIPS}else{SHOTS};
            let row=db.get(namespace,id)?;
            if !row.is_object()||row["ownerId"].as_str()!=owner.as_deref(){return Err("Media does not belong to this profile".into());}
            let path=path_for(app,id,video)?;
            if !safe_file(&path){return Err("Missing private media file".into());}
            if channel=="krysta:recording-open"{open::that(path).map_err(err)?;return Ok(Value::Null);}
            if channel=="krysta:recording-read"{
                if std::fs::metadata(&path).map_err(err)?.len()>128*1024*1024{return Err("Recording is too large for in-app preview; open in player".into());}
                return Ok(json!(std::fs::read(path).map_err(err)?));
            }
            std::fs::remove_file(path).map_err(err)?;db.del(namespace,id)?;
            if !video{let _=window.emit("on-local-screenshots-change",json!([list(app,&db,false,owner.as_deref())?]));}
            Ok(Value::Null)
        }
        _=>Err(format!("KRYSTA_NOT_MIGRATED: {channel}"))
    }
}
pub fn validate_preference(key:&str,v:&Value)->bool{
    match key{
        "screenshotsEnabled"|"achievementScreenshotEnabled"|"hideCommunityScreenshots"|"showSensitiveScreenshots"|"screenshotGamepadEnabled"=>v.is_boolean(),
        "screenshotGamepadCombo"=>combo_mask(v).is_some(),
        "screenshotHotkey"=>v.is_object()&&v["key"].as_str().is_some_and(|s|keycode(s).is_some())&&["ctrl","alt","shift"].iter().all(|k|v[*k].is_boolean()),
        "screenshotDefaultVisibility"=>v.as_str().is_some_and(|s|["PUBLIC","FRIENDS","PRIVATE"].contains(&s)),
        _=>false
    }
}
// The historic controller button identifiers map directly to XInput.
fn button_mask(name:&str)->Option<u32>{
    Some(match name{"a"=>0x1000,"b"=>0x2000,"x"=>0x4000,"y"=>0x8000,"lb"=>0x100,"rb"=>0x200,
        "lt"=>0x10000,"rt"=>0x20000,"back"=>0x20,"start"=>0x10,"ls"=>0x40,"rs"=>0x80,
        "dpadUp"=>1,"dpadDown"=>2,"dpadLeft"=>4,"dpadRight"=>8,_=>return None})
}
fn combo_mask(value:&Value)->Option<u32>{
    let list=value.as_array()?;
    if list.is_empty()||list.len()>16{return None;}
    let mut mask=0u32;
    for button in list{mask|=button_mask(button.as_str()?)?;}
    (mask.count_ones()<=4).then_some(mask)
}
fn pad_mask(buttons:u16,left:u8,right:u8)->u32{
    (buttons as u32 & 0xF3FF)|(if left>=128{0x10000}else{0})|(if right>=128{0x20000}else{0})
}
fn keycode(key:&str)->Option<i32>{
    if let Some(n)=key.strip_prefix('F').and_then(|s|s.parse::<i32>().ok()).filter(|n|(1..=24).contains(n)){return Some(0x6f+n);}
    if let Some(c)=key.strip_prefix("Key").filter(|s|s.len()==1).and_then(|s|s.bytes().next()).filter(|b|b.is_ascii_uppercase()){return Some(c as i32);}
    if let Some(c)=key.strip_prefix("Digit").filter(|s|s.len()==1).and_then(|s|s.bytes().next()).filter(|b|b.is_ascii_digit()){return Some(c as i32);}
    match key{"PrintScreen"=>Some(0x2c),"Insert"=>Some(0x2d),"Home"=>Some(0x24),"End"=>Some(0x23),"PageUp"=>Some(0x21),"PageDown"=>Some(0x22),_=>None}
}
#[cfg(windows)]
mod native{
    use super::*;
    use windows_capture::{capture::{Context,GraphicsCaptureApiHandler},encoder::{AudioSettingsBuilder,ContainerSettingsBuilder,ImageFormat,VideoEncoder,VideoSettingsBuilder,VideoSettingsSubType},frame::Frame,graphics_capture_api::InternalCaptureControl,settings::{ColorFormat,CursorCaptureSettings,DirtyRegionSettings,DrawBorderSettings,MinimumUpdateIntervalSettings,SecondaryWindowSettings,Settings},window::Window};
    type CaptureResult<T>=std::result::Result<T,Box<dyn std::error::Error+Send+Sync>>;
    struct Flags{path:PathBuf,shot:Option<PathBuf>,video:bool,seconds:u64,fps:u32,quality:u32,hevc:bool,audio:Option<crate::game_audio::Audio>,stop:Arc<AtomicBool>,done:Arc<AtomicBool>}
    struct Capture{flags:Flags,encoder:Option<VideoEncoder>,started:Instant,first_timestamp:Option<i64>,sent_samples:u64}
    impl Capture{
        fn finish(&mut self)->CaptureResult<()>{
            if let Some(audio)=&self.flags.audio{audio.stop();}
            if let Some(encoder)=self.encoder.take(){encoder.finish()?;self.flags.done.store(true,Ordering::Release);}
            Ok(())
        }
    }
    impl GraphicsCaptureApiHandler for Capture{
        type Flags=Flags;
        type Error=Box<dyn std::error::Error+Send+Sync>;
        fn new(ctx:Context<Flags>)->CaptureResult<Self>{Ok(Self{flags:ctx.flags,encoder:None,started:Instant::now(),first_timestamp:None,sent_samples:0})}
        fn on_frame_arrived(&mut self,frame:&mut Frame<'_>,control:InternalCaptureControl)->CaptureResult<()>{
            if !self.flags.video{
                frame.buffer()?.save_as_image(&self.flags.path,ImageFormat::Png)?;
                self.flags.done.store(true,Ordering::Release);control.stop();return Ok(());
            }
            if self.encoder.is_none(){
                if let Some(path)=self.flags.shot.take(){frame.buffer()?.save_as_image(path,ImageFormat::Png)?;}
                let frame_rate=self.flags.fps;
                let height=frame.height().min(self.flags.quality).max(2)&!1;
                let width=((frame.width() as u64*height as u64/frame.height().max(1) as u64) as u32).max(2)&!1;
                let video=VideoSettingsBuilder::new(width,height).frame_rate(frame_rate).sub_type(if self.flags.hevc{VideoSettingsSubType::HEVC}else{VideoSettingsSubType::H264});
                self.encoder=Some(VideoEncoder::new(video,AudioSettingsBuilder::default().sample_rate(crate::game_audio::RATE).channel_count(2).bit_per_sample(16).disabled(self.flags.audio.is_none()),ContainerSettingsBuilder::default(),&self.flags.path)?);
                self.started=Instant::now();
                if let Some(audio)=&self.flags.audio{audio.arm()?;self.first_timestamp=Some(frame.timestamp()?.Duration);}
            }
            self.encoder.as_mut().unwrap().send_frame(frame)?;
            if let (Some(audio),Some(first))=(&self.flags.audio,self.first_timestamp){
                let target=crate::game_audio::samples_at(first,frame.timestamp()?.Duration);
                let frames=target.saturating_sub(self.sent_samples);
                if frames>0{let pcm=audio.take(frames)?;self.encoder.as_mut().unwrap().send_audio_buffer(&pcm,0)?;self.sent_samples=target;}
            }
            if self.flags.stop.load(Ordering::Acquire)||self.started.elapsed().as_secs()>=self.flags.seconds{self.finish()?;control.stop();}
            Ok(())
        }
        fn on_closed(&mut self)->CaptureResult<()>{self.finish()}
    }
    fn capture(window:Window,flags:Flags)->Result<()>{
        let done=flags.done.clone();let stop=flags.stop.clone();let max=if flags.video{flags.seconds+5}else{5};
        let settings=Settings::new(window,CursorCaptureSettings::WithoutCursor,DrawBorderSettings::Default,SecondaryWindowSettings::Default,MinimumUpdateIntervalSettings::Default,DirtyRegionSettings::Default,ColorFormat::Bgra8,flags);
        let control=Capture::start_free_threaded(settings).map_err(|e|format!("Windows capture unavailable: {e:?}"))?;
        let start=Instant::now();
        while !control.is_finished()&&start.elapsed()<Duration::from_secs(max){
            if stop.load(Ordering::Acquire)&&start.elapsed()>Duration::from_secs(2)&&!done.load(Ordering::Acquire){break;}
            std::thread::sleep(Duration::from_millis(50));
        }
        if control.is_finished(){control.wait().map_err(|e|format!("Windows capture failed: {e:?}"))?;}else{control.stop().map_err(|e|format!("Windows capture stop failed: {e:?}"))?;}
        if !done.load(Ordering::Acquire){return Err("No complete media frame was captured".into());}
        Ok(())
    }
    fn pressed(vk:i32)->bool{unsafe{windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState(vk)<0}}
    fn hotkey(v:&Value)->bool{
        let key=v["key"].as_str().unwrap_or("F10");
        keycode(key).is_some_and(pressed)&&pressed(0x11)==(v["ctrl"]==true)&&pressed(0x12)==(v["alt"]==true)&&pressed(0x10)==(v["shift"]==true)
    }
    fn record_key(s:&str)->bool{
        if s.is_empty(){return false;}
        hotkey(&json!({"key":s.split('+').last().unwrap_or("F9"),"ctrl":s.contains("Control"),"alt":s.contains("Alt"),"shift":s.contains("Shift")}))
    }
    fn pads()->Vec<u32>{
        use windows_sys::Win32::UI::Input::XboxController::{XInputGetState,XINPUT_STATE};
        (0..4).filter_map(|index|{
            let mut state:XINPUT_STATE=unsafe{std::mem::zeroed()};
            if unsafe{XInputGetState(index,&mut state)}!=0{return None;}
            let p=state.Gamepad;
            Some(pad_mask(p.wButtons,p.bLeftTrigger,p.bRightTrigger))
        }).collect()
    }
    fn pad_pressed(pads:&[u32],combo:Option<u32>)->bool{
        combo.is_some_and(|mask|mask!=0&&pads.contains(&mask))
    }
    pub fn foreground(app:&AppHandle)->Option<(Window,String,Value)>{
        let win=Window::foreground().ok()?;
        if !win.is_valid(){return None;}
        let pid=win.process_id().ok()?;
        let state=app.state::<Backend>();
        let key=state.processes.lock().ok()?.key_for_pid(pid)?;
        let game=state.store.lock().ok()?.get("games",&key).ok()?;
        if !game.is_object()||game["isDeleted"]==true{return None;}
        Some((win,key,game))
    }
    pub fn launch(app:AppHandle,key:String,game:Value,video:bool,manual:bool,achievement:String){
        let state=app.state::<Backend>();
        if state.media.active.swap(true,Ordering::AcqRel){return;}
        state.media.stop.store(false,Ordering::Release);state.media.recording.store(video,Ordering::Release);state.media.manual.store(video&&manual,Ordering::Release);
        let owner=super::owner(&state);
        if owner.as_deref()==Some("__krysta_auth_busy"){state.media.recording.store(false,Ordering::Release);state.media.manual.store(false,Ordering::Release);state.media.active.store(false,Ordering::Release);return;}
        drop(state);
        std::thread::spawn(move||{
            let started=Instant::now();let state=app.state::<Backend>();
            let result=(||->Result<()>{
                // Recheck identity on the capture thread before opening the window.
                let (window,current,_)=foreground(&app).ok_or("No tracked game window in foreground")?;
                if current!=key{return Err("Game focus changed before capture".into());}
                let (settings,prefs)={let db=state.store.lock().map_err(err)?;(config(&db)?,db.get("","userPreferences")?)};
                let id=uuid::Uuid::new_v4().to_string();let path=path_for(&app,&id,video)?;
                let width=window.width().map_err(err)?;let height=window.height().map_err(err)?;
                let duration=if manual{300}else{settings["seconds"].as_u64().unwrap_or(15)};
                let extra=if video&&!manual&&prefs["achievementScreenshotEnabled"]==true&&prefs["screenshotsEnabled"]!=false{let id=uuid::Uuid::new_v4().to_string();Some((id.clone(),path_for(&app,&id,false)?))}else{None};
                let with_audio=video&&settings["audio"]==true;
                let initial_pid=window.process_id().map_err(err)?;
                let audio=if with_audio{
                    let pid=initial_pid;
                    Some(crate::game_audio::Audio::start(pid)?)
                }else{None};
                // Activation may take several seconds; check the same owned game again.
                let (window,current,_)=foreground(&app).ok_or("No tracked game window in foreground")?;
                if current!=key||window.process_id().map_err(err)?!=initial_pid{return Err("Game focus changed before capture".into());}
                let flags=Flags{path:path.clone(),shot:extra.as_ref().map(|(_,p)|p.clone()),video,seconds:duration,fps:settings["fps"].as_u64().unwrap_or(60) as u32,quality:settings["quality"].as_u64().unwrap_or(1080) as u32,hevc:settings["codec"]=="hevc",audio,stop:state.media.stop.clone(),done:Arc::new(AtomicBool::new(false))};
                if let Err(e)=capture(window,flags){let _=std::fs::remove_file(&path);if let Some((_,p))=&extra{let _=std::fs::remove_file(p);}return Err(e);}
                if !safe_file(&path){return Err("Capture produced no media file".into());}
                let size=std::fs::metadata(&path).map_err(err)?.len();
                let row=if video{json!({"id":id,"ownerId":owner,"game":game["title"],"gameKey":key,"achievement":achievement,"createdAt":chrono::DateTime::<chrono::Utc>::from(std::time::SystemTime::now()).to_rfc3339(),"duration":started.elapsed().as_secs_f64(),"audio":with_audio,"size":size,"format":"mp4","before":0})}
                else{json!({"clientId":id,"ownerId":owner,"shop":game["shop"],"objectId":game["objectId"],"gameTitle":game["title"],"customGameTitle":null,"path":path.to_string_lossy(),"capturedAt":now(),"width":width,"height":height,"state":"local","isSpoiler":false,"visibility":"PRIVATE","screenshotId":null,"moderationStatus":null,"moderationReason":null,"uploadProgress":null,"lastError":null,"gameSessionId":null})};
                let db=state.store.lock().map_err(err)?;db.put(if video{CLIPS}else{SHOTS},&id,&row)?;
                let mut changed=!video;
                if let Some((shot_id,shot_path))=extra{
                    if safe_file(&shot_path){
                        let shot=json!({"clientId":shot_id,"ownerId":owner,"shop":game["shop"],"objectId":game["objectId"],"gameTitle":game["title"],"customGameTitle":null,"path":shot_path.to_string_lossy(),"capturedAt":now(),"width":width,"height":height,"state":"local","isSpoiler":false,"visibility":"PRIVATE","screenshotId":null,"moderationStatus":null,"moderationReason":null,"uploadProgress":null,"lastError":null,"gameSessionId":null});
                        db.put(SHOTS,&shot_id,&shot)?;changed=true;
                    }
                }
                if changed{if let Some(win)=app.get_webview_window("main"){let _=win.emit("on-local-screenshots-change",json!([list(&app,&db,false,super::owner(&state).as_deref())?]));}}
                Ok(())
            })();
            if let Ok(mut error)=state.media.error.lock(){*error=result.err().unwrap_or_default();}
            state.media.recording.store(false,Ordering::Release);state.media.manual.store(false,Ordering::Release);state.media.active.store(false,Ordering::Release);
        });
    }
    pub fn run(app:AppHandle){
        std::thread::spawn(move||{
            let(mut prev_shot,mut prev_record)=(false,false);
            let mut last_game:Option<String>=None;
            loop{
                std::thread::sleep(Duration::from_millis(50));
                let state=app.state::<Backend>();
                let Some((_win,key,game))=foreground(&app)else{last_game=None;prev_shot=false;prev_record=false;continue;};
                let (prefs,record)=match state.store.lock(){Ok(db)=>(db.get("","userPreferences").unwrap_or(Value::Null),config(&db).unwrap_or(Value::Null)),Err(_)=>continue};
                let samples=pads();
                let screenshot_combo=if prefs["screenshotGamepadCombo"].is_null(){Some(0x20|0x40)}else{combo_mask(&prefs["screenshotGamepadCombo"])};
                let shot=prefs["screenshotsEnabled"]!=false&&(hotkey(&prefs["screenshotHotkey"])||prefs["screenshotGamepadEnabled"]!=false&&pad_pressed(&samples,screenshot_combo));
                let rec=record["enabled"]==true&&(record_key(record["hotkey"].as_str().unwrap_or("F9"))||pad_pressed(&samples,combo_mask(&record["controllerCombo"])));
                // Don't trigger if a previously-held binding enters foreground with the game.
                if last_game.as_deref()!=Some(key.as_str()){last_game=Some(key.clone());prev_shot=shot;prev_record=rec;continue;}
                if shot&&!prev_shot{launch(app.clone(),key.clone(),game.clone(),false,false,String::new());}
                if rec&&!prev_record&&!(shot&&!prev_shot){
                    if state.media.recording.load(Ordering::Acquire){state.media.stop.store(true,Ordering::Release);}
                    else{launch(app.clone(),key,game,true,true,"Manual recording".into());}
                }
                prev_shot=shot;prev_record=rec;
            }
        });
    }
}
pub fn start(app:AppHandle){if std::env::var_os("KRYSTA_SMOKE_REPORT_PATH").is_some(){return;}#[cfg(windows)]native::run(app);#[cfg(not(windows))]let _=app;}
pub fn on_achievement(app:AppHandle,key:&str,title:&str){
    #[cfg(windows)]{
        let Some((_,current,game))=native::foreground(&app)else{return;};if current!=key{return;}
        let state=app.state::<Backend>();
        let (prefs,record)=match state.store.lock(){Ok(db)=>(db.get("","userPreferences").unwrap_or(Value::Null),config(&db).unwrap_or(Value::Null)),Err(_)=>return};
        // If both preferences are enabled, save the first video frame as a
        // private screenshot too. Both achievement-capture options are opt-in.
        if record["enabled"]==true{native::launch(app.clone(),key.to_owned(),game,true,false,title.to_owned());}
        else if prefs["achievementScreenshotEnabled"]==true&&prefs["screenshotsEnabled"]!=false{native::launch(app.clone(),key.to_owned(),game,false,false,title.to_owned());}
    }
    #[cfg(not(windows))]let _=(app,key,title);
}
#[cfg(test)]mod tests{
    use super::*;
    #[test]fn gamepad_mapping_and_validation(){
        assert_eq!(combo_mask(&json!(["back","ls"])),Some(0x60));
        assert_eq!(combo_mask(&json!(["lt","rt","a"])),Some(pad_mask(0x1000,128,255)));
        assert_ne!(pad_mask(0x1000,127,255),0x31000);
        assert!(combo_mask(&json!(["a","b","x","y","lb"])).is_none());
        assert!(combo_mask(&json!(["unsupported"])).is_none());
        assert!(combo_mask(&json!([])).is_none());
    }
    #[test]fn capture_requires_supported_settings_and_explicit_keys(){
        assert_eq!(keycode("F10"),Some(0x79));assert!(keycode("Escape").is_none());
        let db=Store::test_memory().unwrap();let mut cfg=config(&db).unwrap();cfg["enabled"]=json!(true);
        assert!(normalize(&cfg).is_ok());cfg["audio"]=json!(true);assert!(normalize(&cfg).is_ok());cfg["microphone"]=json!(true);assert!(normalize(&cfg).is_err());
    }
}
