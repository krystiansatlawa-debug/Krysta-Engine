// Process-specific Windows audio. Never open a microphone or the default
// output endpoint. No audio is written unless the render process was selected
// by the owned-game window capture path.
use std::{collections::VecDeque,sync::{Arc,Mutex,atomic::{AtomicBool,Ordering},mpsc},thread,time::Duration};
pub const RATE:u32=44_100;
const FRAME_BYTES:usize=4; // Signed 16-bit stereo PCM.
const LIMIT:usize=RATE as usize*FRAME_BYTES*2;
type Result<T>=std::result::Result<T,String>;
#[derive(Default)]
struct Queue{pcm:VecDeque<u8>,armed:bool,error:Option<String>}
pub struct Audio{queue:Arc<Mutex<Queue>>,stop:Arc<AtomicBool>}
impl Audio{
    pub fn start(pid:u32)->Result<Self>{
        if pid==0{return Err("No game process for audio capture".into());}
        let queue=Arc::new(Mutex::new(Queue::default()));let stop=Arc::new(AtomicBool::new(false));
        let result=Self{queue:queue.clone(),stop:stop.clone()};
        let (ready,rx)=mpsc::sync_channel(1);
        thread::Builder::new().name("krysta-game-audio".into()).spawn(move||{
            let run=(||->Result<()>{
                use wasapi::{AudioClient,Direction,SampleType,StreamMode,WaveFormat};
                windows_core::init_mta().map_err(|_|"Cannot initialize process audio")?;
                let format=WaveFormat::new(16,16,SampleType::Int,RATE as usize,2,None);
                let mut client=AudioClient::new_application_loopback_client(pid,false).join().map_err(|_|"Process audio is unavailable on this version of Windows")?;
                client.initialize_client(&format,Direction::Capture,StreamMode::EventsShared{autoconvert:true,buffer_duration_hns:200_000},None).map_err(|_|"Cannot initialize process audio format")?;
                let event=client.set_get_eventhandle().map_err(|_|"Cannot create process audio event")?;
                let capture=client.get_audiocaptureclient().map_err(|_|"Cannot open game audio capture")?;
                if stop.load(Ordering::Acquire){return Err("Audio capture cancelled".into());}
                client.start_stream().map_err(|_|"Cannot start game audio capture")?;
                if ready.send(Ok(())).is_err(){let _=client.stop_stream();return Ok(());}
                let cycle=(||->Result<()>{
                    let mut packet=VecDeque::new();
                    while !stop.load(Ordering::Acquire){
                        let _=event.wait_for_event(50);
                        for _ in 0..64{
                            let frames=capture.get_next_packet_size().map_err(|_|"Game audio read failed")?.unwrap_or(0);
                            if frames==0{break;}
                            if frames as usize>LIMIT/FRAME_BYTES{return Err("Game audio packet exceeds buffer".into());}
                            packet.clear();capture.read_from_device_to_deque(&mut packet).map_err(|_|"Game audio read failed")?;
                            if packet.len()%FRAME_BYTES!=0{return Err("Invalid game audio format".into());}
                            let mut q=queue.lock().map_err(|_|"Game audio buffer unavailable")?;
                            if q.pcm.len()+packet.len()>LIMIT{
                                if q.armed{return Err("Game audio fell behind video".into());}
                                q.pcm.clear();
                            }
                            q.pcm.append(&mut packet);
                        }
                    }
                    Ok(())
                })();
                let _=client.stop_stream();cycle
            })();
            if let Err(message)=run{
                if let Ok(mut q)=queue.lock(){q.error=Some(message.clone());}
                let _=ready.try_send(Err(message));
            }
        }).map_err(|_|"Cannot create audio capture thread")?;
        match rx.recv_timeout(Duration::from_secs(5)){
            Ok(Ok(()))=>Ok(result),Ok(Err(e))=>Err(e),Err(_)=>Err("Game audio startup timed out".into())
        }
    }
    pub fn arm(&self)->Result<()>{
        let mut q=self.queue.lock().map_err(|_|"Audio queue unavailable")?;
        if let Some(e)=&q.error{return Err(e.clone());}q.pcm.clear();q.armed=true;Ok(())
    }
    pub fn take(&self,frames:u64)->Result<Vec<u8>>{
        let bytes=usize::try_from(frames).ok().and_then(|n|n.checked_mul(FRAME_BYTES)).filter(|n|*n<=LIMIT).ok_or("Video frame gap exceeds game audio buffer")?;
        let mut q=self.queue.lock().map_err(|_|"Audio queue unavailable")?;
        if let Some(e)=&q.error{return Err(e.clone());}
        let len=bytes.min(q.pcm.len());
        let mut out=q.pcm.drain(..len).collect::<Vec<_>>();
        // A silent game or a scheduling gap still needs a continuous PCM
        // timeline. Never substitute microphone or unrelated endpoint audio.
        out.resize(bytes,0);Ok(out)
    }
    pub fn stop(&self){self.stop.store(true,Ordering::Release);}
}
impl Drop for Audio{fn drop(&mut self){self.stop();}}
pub fn samples_at(first:i64,current:i64)->u64{
    (current.saturating_sub(first).max(0) as u64).saturating_mul(RATE as u64)/10_000_000
}
#[cfg(test)]mod tests{
    use super::*;
    #[test]fn audio_clock_uses_video_time_in_100ns_units(){
        assert_eq!(samples_at(123,10_000_123),44_100);
        assert_eq!(samples_at(123,5_000_123),22_050);
        assert_eq!(samples_at(123,0),0);
    }
}
