//! Opt-in Windows recorder prototype. Capture only the explicitly selected
//! tracked foreground game by default. Explicit fullscreen DXGI opt-in may
//! capture overlays on the game monitor; never switch monitors automatically.
//! A bounded writer and child watchdog prevent an encoder stall from
//! blocking the UI. Optional process-tree audio; no microphone or endpoint fallback.
#[cfg(windows)]
#[path = "krysta_recording_audio.rs"]
mod game_audio;
use gpui::{AnyElement,AppContext,Context,IntoElement,ParentElement,Styled,div,px,prelude::*};
use serde::{Deserialize,Serialize};
use std::{path::{Path,PathBuf},sync::atomic::{AtomicBool,Ordering},sync::{Mutex,Once,OnceLock},time::{Duration,Instant}};
use crate::{app::{self,tr},components::{button,ButtonTheme},theme::{self,hex}};
use hydra_db::Db;
const ENABLE:&str="krysta-recorder-enabled-v1";
const FPS:&str="krysta-recorder-fps-v1";
const DXGI:&str="krysta-recorder-dxgi-v1";
const AUDIO:&str="krysta-recorder-audio-v1";
const GPU:&str="krysta-recorder-gpu-v1";
const RECORDS:&str="krysta-recordings-v1";
static ACTIVE:AtomicBool=AtomicBool::new(false);
static STOP:AtomicBool=AtomicBool::new(false);
static QUIT:AtomicBool=AtomicBool::new(false);
static START:Once=Once::new();
#[cfg(windows)]
static HOTKEY_THREAD:OnceLock<std::thread::Thread>=OnceLock::new();
#[cfg(windows)]
static HOTKEY_ENABLED:AtomicBool=AtomicBool::new(false);

/// A parked worker is woken only by preferences, game lifecycle or shutdown.
pub fn on_running_changed(){
    #[cfg(windows)]
    if let Some(thread)=HOTKEY_THREAD.get(){thread.unpark();}
}
fn on_enabled_changed(value:bool){
    #[cfg(windows)]
    {
        HOTKEY_ENABLED.store(value,Ordering::Release);
        if !value{STOP.store(true,Ordering::Release);}
        on_running_changed();
    }
    #[cfg(not(windows))]
    let _=value;
}
static STATUS:Mutex<&'static str>=Mutex::new("krysta_recording_idle");
#[derive(Clone,Debug,Serialize,Deserialize)]
struct Clip {id:String,shop:String,object_id:String,title:String,path:PathBuf,created:i64,frames:u64,elapsed_ms:u64,target_fps:u32}
/// Restore a verified recording without inventing capture statistics.
pub(crate) fn recover_clip(ctx:&hydra_cloud_save::ctx::Ctx,id:&hydra_cloud_save::model::GameId,title:&str,
    item:&hydra_cloud_save::krysta_folder::RecoveryItem,paused:&dyn Fn()->bool)->Result<bool,String>{
    let ext=Path::new(item.name()).extension().and_then(|e|e.to_str()).unwrap_or("").to_ascii_lowercase();
    if item.category()!="recordings"||!matches!(ext.as_str(),"mkv"|"mp4"|"webm")||item.name().contains(".partial.")||item.size()==0{
        return Ok(false);
    }
    let key=format!("krysta-{}",item.id);
    let known:Vec<Clip>=ctx.db.values(RECORDS).map_err(|e|e.to_string())?;
    if known.iter().any(|c|c.id==key||(c.shop==id.shop&&c.object_id==id.object_id&&
        c.path.file_name().and_then(|n|n.to_str())==Some(item.name()))){return Ok(false);}
    let path=item.install(ctx,"Recordings",&ext,paused)?;
    let root=folder().ok_or("Recordings folder missing")?.canonicalize().map_err(|e|e.to_string())?;
    if !valid_clip(&path,&root)||paused(){return Err("Recovery paused or invalid recording".into());}
    let clip=Clip{id:key.clone(),shop:id.shop.clone(),object_id:id.object_id.clone(),
        title:title.to_owned(),path,created:chrono::Utc::now().timestamp_millis(),frames:0,elapsed_ms:0,target_fps:0};
    ctx.db.put_in(RECORDS,&key,&clip).map_err(|e|e.to_string())?;
    Ok(true)
}
fn enabled(db:&Db)->bool{db.get(ENABLE).unwrap_or(false)}
fn gpu_enabled(db:&Db)->bool{db.get(GPU).unwrap_or(false)}
fn audio_enabled(db:&Db)->bool{db.get(AUDIO).unwrap_or(false)}
fn dxgi_enabled(db:&Db)->bool{db.get(DXGI).unwrap_or(false)}
fn fps(db:&Db)->u32{if db.get::<u32>(FPS)==Some(60){60}else{30}}
fn state(s:&'static str){if let Ok(mut status)=STATUS.lock(){*status=s;}}
fn folder()->Option<PathBuf>{hydra_db::paths::native_user_data().map(|p|p.join("Recordings"))}
fn executable()->Option<PathBuf>{
    if !cfg!(windows){return None;}
    let exe=std::env::current_exe().ok()?.parent()?.join("ffmpeg.exe");
    std::fs::symlink_metadata(&exe).ok().filter(|m|m.is_file()&&!m.file_type().is_symlink()).map(|_|exe)
}
fn valid_clip(path:&Path,root:&Path)->bool{
    matches!(path.extension().and_then(|e|e.to_str()),Some("mkv"|"mp4"|"webm"))&&
        !path.file_name().and_then(|n|n.to_str()).is_some_and(|n|n.contains(".partial."))&&
        std::fs::symlink_metadata(path).is_ok_and(|m|m.is_file()&&!m.file_type().is_symlink()&&m.len()>0)&&
        path.canonicalize().is_ok_and(|p|p.parent()==Some(root))
}
fn clips(db:&Db, filter:Option<&[(String,String)]>)->Vec<Clip>{
    let Some(root)=folder().and_then(|p|p.canonicalize().ok())else{return Vec::new();};
    let mut clips:Vec<Clip>=db.values(RECORDS).unwrap_or_default();
    clips.retain(|c|filter.is_none_or(|games|games.iter().any(|(shop,id)|c.shop==*shop&&c.object_id==*id))&&valid_clip(&c.path,&root));
    clips.sort_by_key(|c|std::cmp::Reverse(c.created));clips
}
pub fn files_for_game(db:&Db,shop:&str,id:&str)->Vec<PathBuf>{
    clips(db,Some(&[(shop.to_owned(),id.to_owned())])).into_iter().map(|c|c.path).collect()
}
pub fn init(){
    #[cfg(windows)]
    START.call_once(||{
        if let Some(service)=super::service(){HOTKEY_ENABLED.store(enabled(&service.db),Ordering::Release);}
        let result=std::thread::Builder::new().name("krysta-recording-hotkey".into()).spawn(||{
            use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState,VK_F9};
            let _=HOTKEY_THREAD.set(std::thread::current());
            let mut held=false;
            let mut listening=false;
            while !QUIT.load(Ordering::Acquire){
                let service=super::service();
                if !HOTKEY_ENABLED.load(Ordering::Acquire)||!service.as_ref().is_some_and(|s|s.has_tracked_games_running()){
                    STOP.store(true,Ordering::Release);
                    listening=false;
                    std::thread::park();
                    continue;
                }
                let Some(service)=service else{continue;};
                let down=unsafe{GetAsyncKeyState(VK_F9 as i32)}<0;
                // A key already held when a game starts is not a new press.
                if !listening{held=down;listening=true;}
                if down&&!held{
                    // Avoid double binding F9 to screenshot and video.
                    let hotkey=service.resolved().hotkey;
                    if !ACTIVE.load(Ordering::Acquire)&&hotkey.key.eq_ignore_ascii_case("F9")&&!hotkey.ctrl&&!hotkey.alt&&!hotkey.shift{
                        state("krysta_recording_error");
                    }else{toggle();}
                }
                held=down;
                std::thread::sleep(Duration::from_millis(35));
            }
        });
        if let Err(error)=result{log::error!("Krysta recorder hotkey worker: {error}");}
    });
}
pub fn shutdown(){
    QUIT.store(true,Ordering::Release);STOP.store(true,Ordering::Release);
    on_running_changed();
    // Allow the encoder's bounded finalization to finish on explicit exit.
    let deadline=Instant::now()+Duration::from_secs(12);
    while ACTIVE.load(Ordering::Acquire)&&Instant::now()<deadline{std::thread::sleep(Duration::from_millis(50));}
}
#[cfg(windows)]
fn toggle(){
    if hydra_core::test_mode::block("Krysta recorder"){return;}
    if ACTIVE.swap(true,Ordering::AcqRel){STOP.store(true,Ordering::Release);return;}
    STOP.store(false,Ordering::Release);
    state("krysta_recording_active");
    if std::thread::Builder::new().name("krysta-recording".into()).spawn(||{
        // A panic must not leave the hotkey permanently in Recording state.
        let result=std::panic::catch_unwind(std::panic::AssertUnwindSafe(record))
            .unwrap_or_else(|_|Err("Recorder worker panicked; partial file may remain".into()));
        if let Err(e)=&result{log::warn!("Krysta recorder: {e}");}
        state(if result.is_ok(){"krysta_recording_idle"}else{"krysta_recording_error"});
        ACTIVE.store(false,Ordering::Release);
    }).is_err(){ACTIVE.store(false,Ordering::Release);state("krysta_recording_error");}
}
#[cfg(windows)]
enum RecordingStream {
    Window(hydra_capture::window_capture::WindowStream),
    Fullscreen(hydra_capture::desktop_duplication::FullscreenStream),
}
#[cfg(windows)]
impl RecordingStream {
    fn start(handle:&str, allow_dxgi:bool)->Result<Self,String>{
        if allow_dxgi {
            match hydra_capture::desktop_duplication::FullscreenStream::start(handle){
                Ok(Some(stream))=>{log::info!("Krysta recording backend: fullscreen DXGI");return Ok(Self::Fullscreen(stream));}
                Ok(None)=>{},
                Err(error)=>log::warn!("Krysta DXGI unavailable, trying WGC: {error}"),
            }
        }
        let stream=hydra_capture::window_capture::WindowStream::start(handle).map_err(|e|e.to_string())?;
        log::info!("Krysta recording backend: window WGC");
        Ok(Self::Window(stream))
    }
    fn next(&mut self, timeout:Duration)->Result<Option<hydra_capture::Frame>,String>{
        match self{
            Self::Window(stream)=>stream.next(timeout).map_err(|e|e.to_string()),
            Self::Fullscreen(stream)=>stream.next(timeout),
        }
    }
}
#[cfg(windows)]
fn record()->Result<(),String>{
    use std::{io::{Read,Write},process::{Command,Stdio},sync::{Arc,mpsc}};
    use std::os::windows::process::CommandExt;
    use super::{foreground::Lookup,capture::TriggerSource};
    let service=super::service().ok_or("Capture service unavailable")?;
    let Lookup::Resolved{target,foreground:Some(window),..}=super::foreground::resolve(&service,TriggerSource::Keyboard)else{return Err("No active tracked game".into());};
    let handle=window.window_handle.ok_or("No game window")?;
    let pid=window.process_id.ok_or("No game process")?;
    let still_game=||!STOP.load(Ordering::Acquire)&&!QUIT.load(Ordering::Acquire)&&service.is_running(&target.game_key)
        &&hydra_capture::foreground::foreground_window().is_some_and(|w|w.window_handle.as_deref()==Some(handle.as_str())&&w.process_id==Some(pid));
    if !still_game(){return Err("Game not active".into());}
    let exe=executable().ok_or("Bundled FFmpeg unavailable")?;
    let dir=folder().ok_or("Recordings folder unavailable")?;
    std::fs::create_dir_all(&dir).map_err(|e|e.to_string())?;
    let dir=dir.canonicalize().map_err(|e|e.to_string())?;
    let id=uuid::Uuid::new_v4().to_string();
    let partial=dir.join(format!("{id}.partial.mkv"));
    let final_path=dir.join(format!("{id}.mkv"));
    let target_fps=fps(&service.db);
    let audio_path=dir.join(format!("{id}.partial.pcm"));
    let muxed=dir.join(format!("{id}.audio.partial.mkv"));
    let (frames,capture_elapsed,audio_frames,capture_error)=if gpu_enabled(&service.db)&&!dxgi_enabled(&service.db){
        record_gpu(&handle,pid,&partial,&audio_path,target_fps,audio_enabled(&service.db),&still_game)?
    }else{
    let mut stream=RecordingStream::start(&handle,dxgi_enabled(&service.db))?;
    let startup_deadline=Instant::now()+Duration::from_secs(3);
    let first=loop{
        if !still_game(){return Err("Game lost focus during capture startup".into());}
        if Instant::now()>=startup_deadline{return Err("Recording stream timed out".into());}
        if let Some(frame)=stream.next(Duration::from_millis(100))?{break frame;}
    };
    if !still_game(){return Err("Game lost focus during capture startup".into());}
    let (width,height)=(first.width,first.height);
    let bytes=(width as usize).checked_mul(height as usize).and_then(|n|n.checked_mul(4)).ok_or("Invalid frame size")?;
    if width<2||height<2||width>3840||height>2160||first.pixels.len()!=bytes{return Err("Unsupported frame geometry".into());}
    let mut audio=if audio_enabled(&service.db){
        match game_audio::GameAudio::prepare(pid,&audio_path){
            Ok(audio)=>Some(audio),
            Err(error)=>{log::warn!("Krysta game audio unavailable; recording video only: {error}");None}
        }
    }else{None};
    if !still_game(){return Err("Game lost focus during encoder setup".into());}
    let mut cmd=Command::new(&exe);
    cmd.args(["-hide_banner","-loglevel","error","-nostats","-n","-f","rawvideo","-pixel_format","bgra","-video_size",&format!("{width}x{height}"),"-framerate",&target_fps.to_string(),"-use_wallclock_as_timestamps","1","-i","pipe:0","-an","-fps_mode","vfr","-vf","scale=trunc(iw/2)*2:trunc(ih/2)*2","-c:v","h264_nvenc","-preset","p4","-rc","vbr","-cq","23","-b:v","0","-f","matroska"])
        .arg(&partial).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped()).creation_flags(0x08000000);
    let mut child=cmd.spawn().map_err(|_|"Cannot start bundled encoder")?;
    let Some(mut pipe)=child.stdin.take()else{let _=child.kill();let _=child.wait();return Err("Encoder pipe unavailable".into());};
    let Some(mut stderr)=child.stderr.take()else{let _=child.kill();let _=child.wait();return Err("Encoder diagnostics pipe unavailable".into());};
    // Drain stderr concurrently, retaining only a bounded diagnostic tail.
    let diagnostics=std::thread::Builder::new().name("krysta-encoder-log".into()).spawn(move||{
        let mut tail=Vec::new();
        let mut buf=[0u8;1024];
        loop {
            match stderr.read(&mut buf){
                Ok(0)=>break,
                Ok(n)=>append_tail(&mut tail,&buf[..n],4096),
                Err(e) if e.kind()==std::io::ErrorKind::Interrupted=>continue,
                Err(_)=>break,
            }
        }
        String::from_utf8_lossy(&tail).trim().to_owned()
    });
    let diagnostics=match diagnostics{
        Ok(thread)=>thread,
        Err(e)=>{let _=child.kill();let _=child.wait();return Err(format!("Cannot start encoder diagnostics: {e}"));}
    };
    let (tx,rx)=mpsc::sync_channel::<Vec<u8>>(2);
    let written=Arc::new(std::sync::atomic::AtomicU64::new(0));
    let count=written.clone();
    let writer=std::thread::Builder::new().name("krysta-encoder-input".into()).spawn(move||->std::io::Result<()>{
        for pixels in rx{pipe.write_all(&pixels)?;count.fetch_add(1,Ordering::Relaxed);}
        pipe.flush()
    });
    let writer=match writer{
        Ok(thread)=>thread,
        Err(e)=>{let _=child.kill();let _=child.wait();let _=diagnostics.join();return Err(format!("Cannot start encoder writer: {e}"));}
    };
    if let Some(a)=audio.as_mut(){
        if let Err(error)=a.start(){log::warn!("Krysta game audio start failed: {error}");audio=None;}
    }
    let started=Instant::now();let interval=Duration::from_secs_f64(1.0/target_fps as f64);
    let mut next=started;let mut pending=Some(first);let mut consecutive=0u32;let mut capture_error=None;
    let mut dropped_frames=0u64;
    while still_game()&&started.elapsed()<Duration::from_secs(3600){
        if let Some(a)=audio.as_mut(){if let Err(error)=a.drain(){log::warn!("Krysta game audio interrupted: {error}");audio=None;}}
        if child.try_wait().map_or(true,|s|s.is_some()){break;}
        if writer.is_finished(){break;}
        let now=Instant::now();
        if now<next{std::thread::sleep((next-now).min(Duration::from_millis(10)));continue;}
        next=now+interval;
        let frame=match pending.take(){
            Some(f)=>Some(f),
            None=>match stream.next(interval){
                Ok(frame)=>frame,
                Err(e)=>{capture_error=Some(e.to_string());break;}
            }
        };
        if !still_game(){break;}
        // A static game need not produce a new frame at every tick.
        let Some(frame)=frame else{continue;};
        if frame.width!=width||frame.height!=height||frame.pixels.len()!=bytes{capture_error=Some("Recording window geometry changed".into());break;}
        match tx.try_send(frame.pixels){
            Ok(())=>consecutive=0,
            Err(mpsc::TrySendError::Full(_))=>{dropped_frames+=1;consecutive+=1;if consecutive>=120{capture_error=Some("Encoder could not keep up with capture".into());break;}},
            Err(mpsc::TrySendError::Disconnected(_))=>break,
        }
    }
    let capture_elapsed=started.elapsed();
    let audio_frames=audio.take().and_then(|a|match a.finish(){Ok(n)=>Some(n),Err(error)=>{log::warn!("Krysta game audio finalization: {error}");None}}).unwrap_or(0);
    drop(stream);
    drop(tx);
    let deadline=Instant::now()+Duration::from_secs(8);
    let success=loop{
        match child.try_wait(){
            Ok(Some(s))=>break s.success(),
            Ok(None) if Instant::now()<deadline=>std::thread::sleep(Duration::from_millis(50)),
            _=>{let _=child.kill();let _=child.wait();break false;}
        }
    };
    let writer_ok=writer.join().is_ok_and(|r|r.is_ok());
    let frames=written.load(Ordering::Relaxed);
    let diagnostic=diagnostics.join().unwrap_or_default();
    if !success||!writer_ok||frames==0||!std::fs::metadata(&partial).is_ok_and(|m|m.len()>0){
        return Err(if diagnostic.is_empty(){"Encoder failed; partial recording retained".into()}else{format!("Encoder failed; partial recording retained: {diagnostic}")});
    }
    if !diagnostic.is_empty(){log::warn!("Krysta encoder: {diagnostic}");}
        log::info!("Krysta recorder queue dropped {dropped_frames} frames");
        (frames,capture_elapsed,audio_frames,capture_error)
    };
    log::info!("Krysta recorder wrote {frames} frames in {:.2}s (target {target_fps} FPS)",capture_elapsed.as_secs_f64());
    // Mux AAC after capture, copying the NVENC video without re-encoding.
    // On any mux error keep the playable original video and the raw sidecar.
    let with_audio=if audio_frames>0&&!QUIT.load(Ordering::Acquire){
        match mux_audio(&exe,&partial,&audio_path,&muxed,capture_elapsed){
            Ok(())=>true,
            Err(error)=>{log::warn!("Krysta audio mux failed; retaining video only: {error}");false}
        }
    }else{false};
    if with_audio{
        std::fs::rename(&muxed,&final_path).map_err(|e|e.to_string())?;
        let _=std::fs::remove_file(&partial);
        let _=std::fs::remove_file(&audio_path);
    }else{
        std::fs::rename(&partial,&final_path).map_err(|e|e.to_string())?;
    }
    let clip=Clip{id:id.clone(),shop:target.shop.clone(),object_id:target.object_id.clone(),title:target.title,path:final_path,created:chrono::Utc::now().timestamp_millis(),frames,elapsed_ms:capture_elapsed.as_millis() as u64,target_fps};
    service.db.put_in(RECORDS,&id,&clip).map_err(|e|e.to_string())?;
    if let Some(error)=capture_error{log::warn!("Krysta recording finalized after capture error: {error}");}
    if let Some(ctx)=hydra_cloud_save::ctx::try_ctx(){
        crate::services::krysta_cloud::enqueue(&ctx,&hydra_cloud_save::model::GameId::new(&clip.shop,&clip.object_id));
    }
    Ok(())
}
/// The direct GPU backend is explicitly selected. A failed initialization
/// is reported instead of silently falling back to a different capture mode.
#[cfg(windows)]
fn record_gpu(handle:&str,pid:u32,path:&Path,audio_path:&Path,fps:u32,want_audio:bool,still_game:&impl Fn()->bool)
    ->Result<(u64,Duration,u64,Option<String>),String>{
    let mut stream=hydra_capture::window_capture::WindowStream::start(handle).map_err(|e|e.to_string())?;
    let mut audio=if want_audio{
        match game_audio::GameAudio::prepare(pid,audio_path){
            Ok(a)=>Some(a),Err(e)=>{log::warn!("Krysta GPU recording audio unavailable: {e}");None}
        }
    }else{None};
    let mut encoder:Option<hydra_media::nvenc_recording::Encoder>=None;
    let mut started=None::<Instant>;
    let mut issue=None;
    let interval=Duration::from_secs_f64(1.0/fps as f64);
    let deadline=Instant::now()+Duration::from_secs(3);
    let mut next=Instant::now();
    while still_game(){
        if started.is_none()&&Instant::now()>=deadline{return Err("GPU capture timed out".into());}
        if started.is_some_and(|s|s.elapsed()>=Duration::from_secs(3600)){break;}
        if let Some(a)=audio.as_mut(){
            if started.is_some(){if let Err(e)=a.drain(){log::warn!("GPU game audio interrupted: {e}");audio=None;}}
        }
        let now=Instant::now();
        if now<next{std::thread::sleep((next-now).min(Duration::from_millis(5)));continue;}
        next=now+interval;
        let result=stream.with_texture(interval,|device,texture,crop|{
            if !still_game(){return Err("Game lost focus during GPU capture".into());}
            if encoder.is_none(){
                encoder=Some(hydra_media::nvenc_recording::Encoder::open(device,crop.width,crop.height,fps,path)?);
                if !still_game(){return Err("Game lost focus during GPU encoder initialization".into());}
                if let Some(a)=audio.as_mut(){if let Err(e)=a.start(){log::warn!("GPU game audio start failed: {e}");audio=None;}}
                started=Some(Instant::now());
                log::info!("Krysta recording backend: WGC D3D11 NVENC (no CPU readback)");
            }
            let elapsed=started.ok_or("GPU recording clock unavailable")?.elapsed();
            encoder.as_mut().ok_or("GPU encoder unavailable")?.push(texture,crop.x,crop.y,crop.width,crop.height,elapsed.as_millis() as i64)
        });
        if let Err(e)=result{
            if started.is_none(){return Err(e);}
            issue=Some(e);
            break;
        }
    }
    let elapsed=started.ok_or("GPU recording cancelled before start")?.elapsed();
    let audio_frames=audio.take().and_then(|a|match a.finish(){Ok(n)=>Some(n),Err(e)=>{log::warn!("GPU game audio finalization: {e}");None}}).unwrap_or(0);
    // Keep the WGC apartment alive while flushing the D3D11 encoder.
    let frames=encoder.ok_or("GPU encoder unavailable")?.finish()?;
    drop(stream);
    if frames==0||!std::fs::metadata(path).is_ok_and(|m|m.len()>0){return Err("GPU encoder produced no video".into());}
    Ok((frames,elapsed,audio_frames,issue))
}
#[cfg(windows)]
fn mux_audio(exe:&Path,video:&Path,audio:&Path,out:&Path,elapsed:Duration)->Result<(),String>{
    use std::{process::{Command,Stdio},os::windows::process::CommandExt};
    let mut child=Command::new(exe).args(["-hide_banner","-loglevel","error","-nostats","-n","-i"]).arg(video)
        .args(["-f","s16le","-ar","44100","-ac","2","-i"]).arg(audio)
        .args(["-map","0:v:0","-map","1:a:0","-c:v","copy","-c:a","aac","-b:a","160k","-af","apad","-t",&format!("{:.3}",elapsed.as_secs_f64()),"-f","matroska"])
        .arg(out).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).creation_flags(0x08000000).spawn().map_err(|e|e.to_string())?;
    let deadline=Instant::now()+Duration::from_secs(120);
    loop{
        match child.try_wait(){
            Ok(Some(s)) if s.success()&&std::fs::metadata(out).is_ok_and(|m|m.len()>0)=>return Ok(()),
            Ok(Some(_))=>return Err("FFmpeg mux failed".into()),
            Ok(None) if !QUIT.load(Ordering::Acquire)&&Instant::now()<deadline=>std::thread::sleep(Duration::from_millis(100)),
            _=>{let _=child.kill();let _=child.wait();return Err("FFmpeg mux cancelled or timed out".into());}
        }
    }
}
#[cfg(any(windows,test))]
fn append_tail(tail:&mut Vec<u8>,bytes:&[u8],limit:usize){
    if bytes.len()>=limit{
        tail.clear();
        tail.extend_from_slice(&bytes[bytes.len()-limit..]);
        return;
    }
    let discard=tail.len().saturating_add(bytes.len()).saturating_sub(limit);
    if discard>0{tail.drain(..discard);}
    tail.extend_from_slice(bytes);
}
#[cfg(test)]
mod tests{
    use super::append_tail;
    #[test]
    fn diagnostic_tail_is_bounded(){
        let mut tail=Vec::new();
        append_tail(&mut tail,b"abcdef",4);
        assert_eq!(tail.as_slice(),b"cdef");
        append_tail(&mut tail,b"gh",4);
        assert_eq!(tail.as_slice(),b"efgh");
        append_tail(&mut tail,b"",0);
        assert!(tail.is_empty());
    }
}
fn open(path:&Path){
    if hydra_core::test_mode::block("Open recording folder"){return;}
    #[cfg(windows)] {let _=hydra_core::process::command("explorer").arg(path).spawn();}
}
pub fn panel(cx:&mut Context<crate::pages::settings::SettingsPage>)->AnyElement{
    let db=app::db();let ready=executable().is_some();
    let current=enabled(&db);let rate=fps(&db);let dxgi=dxgi_enabled(&db);let audio=audio_enabled(&db);let gpu=gpu_enabled(&db);
    let status=if !ready{"krysta_recording_unavailable"}else{*STATUS.lock().unwrap_or_else(|e|e.into_inner())};
    let mut d=div().flex().flex_col().gap(px(10.)).p(px(12.))
        .child(tr("settings.krysta_recording"))
        .child(div().text_size(px(theme::SMALL_SIZE)).text_color(hex(theme::MUTED)).child(tr("settings.krysta_recording_hint")))
        .child(tr(&format!("settings.{status}")))
        .child(button("krysta-record-enable",ButtonTheme::Outline).disabled(!ready).label(tr(if current{"settings.krysta_recording_disable"}else{"settings.krysta_recording_enable"})).on_click(cx.listener(|_,_,_,cx|{
            let db=app::db();let value=!enabled(&db);
            match db.put(ENABLE,&value){
                Ok(_)=>on_enabled_changed(value),
                Err(error)=>log::warn!("Krysta recorder preference: {error}"),
            }
            cx.notify();
        })))
        .child(tr("settings.krysta_recording_fps"))
        .child(button("krysta-record-fps",ButtonTheme::Outline).label(format!("{rate} FPS")).disabled(ACTIVE.load(Ordering::Acquire)).on_click(cx.listener(|_,_,_,cx|{
            let db=app::db();let value=if fps(&db)==60{30u32}else{60u32};let _=db.put(FPS,&value);cx.notify();
        })))
        .child(div().text_size(px(theme::SMALL_SIZE)).text_color(hex(theme::MUTED)).child(tr("settings.krysta_recording_dxgi_hint")))
        .child(button("krysta-record-dxgi",ButtonTheme::Outline).disabled(!ready||ACTIVE.load(Ordering::Acquire)).label(tr(if dxgi{"settings.krysta_recording_dxgi_disable"}else{"settings.krysta_recording_dxgi_enable"})).on_click(cx.listener(|_,_,_,cx|{
            if !ACTIVE.load(Ordering::Acquire){let db=app::db();let _=db.put(DXGI,&!dxgi_enabled(&db));cx.notify();}
        })))
        .child(div().text_size(px(theme::SMALL_SIZE)).text_color(hex(theme::MUTED)).child(tr("settings.krysta_recording_audio_hint")))
        .child(button("krysta-record-audio",ButtonTheme::Outline).disabled(!ready||ACTIVE.load(Ordering::Acquire)).label(tr(if audio{"settings.krysta_recording_audio_disable"}else{"settings.krysta_recording_audio_enable"})).on_click(cx.listener(|_,_,_,cx|{
            if !ACTIVE.load(Ordering::Acquire){let db=app::db();let _=db.put(AUDIO,&!audio_enabled(&db));cx.notify();}
        })))
        .child(div().text_size(px(theme::SMALL_SIZE)).text_color(hex(theme::MUTED)).child(tr("settings.krysta_recording_gpu_hint")))
        .child(button("krysta-record-gpu",ButtonTheme::Outline).disabled(!ready||dxgi||ACTIVE.load(Ordering::Acquire)).label(tr(if gpu{"settings.krysta_recording_gpu_disable"}else{"settings.krysta_recording_gpu_enable"})).on_click(cx.listener(|_,_,_,cx|{
            if !ACTIVE.load(Ordering::Acquire){let db=app::db();if !dxgi_enabled(&db){let _=db.put(GPU,&!gpu_enabled(&db));cx.notify();}}
        })))
        .child(button("krysta-record-folder",ButtonTheme::Outline).label(tr("settings.krysta_recording_folder")).on_click(cx.listener(|_,_,_,_|{if let Some(dir)=folder(){if std::fs::create_dir_all(&dir).is_ok(){open(&dir);}}})))
        .child(button("krysta-record-shots",ButtonTheme::Outline).label(tr("settings.krysta_recording_shots")).on_click(cx.listener(|_,_,_,_|super::open_screenshots_folder())))
        .child(button("krysta-record-refresh",ButtonTheme::Outline).label(tr("settings.krysta_recording_refresh")).on_click(cx.listener(|_,_,_,cx|cx.notify())))
        .child(tr("settings.krysta_recording_recent"));
    d=d.child(button("krysta-record-gallery",ButtonTheme::Outline)
        .label(tr("settings.krysta_recording_gallery"))
        .on_click(cx.listener(|_,_,_,cx|show_gallery(None,cx))));
    d.into_any_element()
}

/// Load and validate the local recording index off the UI thread, once per
/// opening. No directory scan on every Settings render.
pub fn show_gallery(filter:Option<Vec<(String,String)>>,cx:&mut gpui::App){
    if hydra_core::test_mode::block("Open recording gallery"){return;}
    let db=app::db();
    crate::ui_thread::spawn("krysta-recording-gallery",move||clips(&db,filter.as_deref()),move|clips,cx|{
        let bounds=gpui::Bounds::centered(None,gpui::size(px(1040.),px(640.)),cx);
        let options=gpui::WindowOptions{
            window_bounds:Some(gpui::WindowBounds::Windowed(bounds)),
            titlebar:Some(gpui::TitlebarOptions{title:Some(tr("settings.krysta_recording_gallery")),appears_transparent:false,traffic_light_position:None}),
            window_min_size:Some(gpui::size(px(620.),px(420.))),
            app_id:Some(crate::services::taskbar_identity::APP_ID.into()),
            ..Default::default()
        };
        if let Err(error)=crate::services::taskbar_identity::open_window(cx,options,|_,cx|{
            cx.new(|_|RecordingGallery{clips,selected:None,player:None})
        }){
            log::error!("Krysta recording gallery: {error}");
            crate::components::toast::error(tr("settings.krysta_recording_error"),cx);
        }
    });
}

struct RecordingGallery {
    clips:Vec<Clip>,
    selected:Option<usize>,
    player:Option<crate::game::media::Player>,
}

impl RecordingGallery {
    fn select(&mut self,index:usize,window:&mut gpui::Window){
        let Some(clip)=self.clips.get(index)else{return;};
        let Some(root)=folder().and_then(|p|p.canonicalize().ok())else{return;};
        if !valid_clip(&clip.path,&root){return;}
        let Ok(canonical)=clip.path.canonicalize()else{return;};
        let Some(path)=canonical.to_str()else{return;};
        if let Some(mut old)=self.player.take(){old.release(window);}
        let mut player=crate::game::media::Player::open(0,path.to_owned(),Vec::new(),0,true);
        player.looping=false;
        self.player=Some(player);
        self.selected=Some(index);
    }
}

impl gpui::Render for RecordingGallery {
    fn render(&mut self,window:&mut gpui::Window,cx:&mut Context<Self>)->impl IntoElement{
        let mut list=div().id("recording-gallery-list").flex().flex_col().gap(px(6.)).p(px(8.)).w(px(250.)).flex_none().overflow_y_scroll();
        if self.clips.is_empty(){list=list.child(tr("settings.krysta_recording_none"));}
        for (index,clip) in self.clips.iter().enumerate(){
            let actual=clip.frames as f64/(clip.elapsed_ms.max(1) as f64/1000.0);
            let seconds=clip.elapsed_ms/1000;
            let date=chrono::DateTime::from_timestamp_millis(clip.created).map(|t|t.with_timezone(&chrono::Local).format("%Y-%m-%d %H:%M").to_string()).unwrap_or_default();
            let text=if clip.target_fps==0{
                format!("{} • {}",clip.title,tr("settings.krysta_recording_recovered"))
            }else{format!("{} • {} • {:02}:{:02} • {:.1} FPS",clip.title,date,seconds/60,seconds%60,actual)};
            list=list.child(button(format!("recording-gallery-{index}"),ButtonTheme::Outline).label(text).on_click(cx.listener(move|this,_,window,cx|{this.select(index,window);cx.notify();})));
        }
        let mut screen=div().relative().flex_1().min_h(px(0.)).bg(hex(0x000000)).flex().items_center().justify_center();
        let mut controls=div().flex().items_center().gap(px(8.)).p(px(8.));
        if let Some(player)=self.player.as_mut(){
            player.tick();
            player.drop_retired(window);
            if player.playing{window.request_animation_frame();}
            if let Some(frame)=player.frame.clone(){
                let fit=player.fit.clone();
                screen=screen.child(gpui::canvas(|_,_,_|(),move|bounds,_,window,_|{
                    let s=frame.size();
                    let aspect=s.width.0 as f32/s.height.0.max(1) as f32;
                    let (bw,bh)=(f32::from(bounds.size.width),f32::from(bounds.size.height));
                    if bw<=0.||bh<=0.{return;}
                    let (w,h)=if bw/bh>aspect{(bh*aspect,bh)}else{(bw,bw/aspect)};
                    let rect=gpui::Bounds::new(gpui::point(bounds.origin.x+px((bw-w)/2.),bounds.origin.y+px((bh-h)/2.)),gpui::size(px(w),px(h)));
                    crate::game::media::paint_frame(window,bounds,rect,gpui::Corners::default(),frame.clone(),&fit);
                }).absolute().inset_0().size_full());
            }else{screen=screen.child(tr("settings.krysta_recording_loading"));}
            let playing=player.playing;
            let time=player.time;
            let duration=player.duration;
            controls=controls
                .child(button("recording-back",ButtonTheme::Outline).label("-10 s").on_click(cx.listener(|this,_,_,cx|{if let Some(p)=this.player.as_mut(){p.seek((p.time-10.).max(0.));}cx.notify();})))
                .child(button("recording-play",ButtonTheme::Outline).label(tr(if playing{"settings.krysta_recording_pause"}else{"settings.krysta_recording_play"})).on_click(cx.listener(|this,_,_,cx|{if let Some(p)=this.player.as_mut(){p.toggle();}cx.notify();})))
                .child(button("recording-forward",ButtonTheme::Outline).label("+10 s").on_click(cx.listener(|this,_,_,cx|{if let Some(p)=this.player.as_mut(){p.seek((p.time+10.).min(p.duration));}cx.notify();})))
                .child(format!("{:.0} / {:.0} s",time,duration));
        }else{screen=screen.child(tr("settings.krysta_recording_select"));}
        div().size_full().flex().bg(hex(theme::DARK_BACKGROUND)).text_color(hex(theme::BODY)).child(list)
            .child(div().flex().flex_col().flex_1().min_w(px(0.)).child(screen).child(controls))
    }
}
