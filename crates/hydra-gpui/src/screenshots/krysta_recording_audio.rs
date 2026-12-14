//! Experimental Windows application-tree WASAPI loopback. No microphone or
//! endpoint-wide fallback. Keep all audio interfaces on the recording thread.
use std::{fs::{File,OpenOptions},io::{BufWriter,Write},path::Path,sync::mpsc,time::Duration};
use windows::core::{implement,Interface,Ref,IUnknown,HRESULT};
use windows::Win32::{
    Foundation::{CloseHandle,HANDLE},
    Media::Audio::*,
    System::{
        Com::{CoInitializeEx,CoUninitialize,CoTaskMemAlloc,COINIT_MULTITHREADED,BLOB,IAgileObject,IAgileObject_Impl},
        Com::StructuredStorage::{PROPVARIANT,PROPVARIANT_0,PROPVARIANT_0_0,PROPVARIANT_0_0_0},
        Variant::VT_BLOB,
        Threading::CreateEventW,
    },
};
const RATE:u32=44100;
const ALIGN:usize=4;
#[implement(IActivateAudioInterfaceCompletionHandler, IAgileObject)]
struct Completion(mpsc::SyncSender<()>);
impl IAgileObject_Impl for Completion_Impl {}
impl IActivateAudioInterfaceCompletionHandler_Impl for Completion_Impl {
    fn ActivateCompleted(&self,_operation:Ref<'_,IActivateAudioInterfaceAsyncOperation>)->windows::core::Result<()>{
        let _=self.0.try_send(());
        Ok(())
    }
}
struct Apartment;
impl Drop for Apartment {fn drop(&mut self){unsafe{CoUninitialize()}}}
struct Event(HANDLE);
impl Drop for Event {fn drop(&mut self){let _=unsafe{CloseHandle(self.0)};}}
fn err(e:impl std::fmt::Display)->String{e.to_string()}

pub struct GameAudio {
    capture:IAudioCaptureClient,
    client:IAudioClient,
    _event:Event,
    _apartment:Apartment,
    file:BufWriter<File>,
    frames:u64,
    first_position:Option<u64>,
    started:bool,
}
impl GameAudio {
    pub fn prepare(pid:u32,path:&Path)->Result<Self,String>{
        unsafe{CoInitializeEx(None,COINIT_MULTITHREADED).ok()}.map_err(err)?;
        let apartment=Apartment;
        let params=AUDIOCLIENT_ACTIVATION_PARAMS{
            ActivationType:AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            Anonymous:AUDIOCLIENT_ACTIVATION_PARAMS_0{ProcessLoopbackParams:AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS{
                TargetProcessId:pid,ProcessLoopbackMode:PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
            }},
        };
        // PROPVARIANT owns a COM-allocated copy; never hand it a stack pointer.
        let ptr=unsafe{CoTaskMemAlloc(std::mem::size_of_val(&params))}.cast::<AUDIOCLIENT_ACTIVATION_PARAMS>();
        if ptr.is_null(){return Err("Audio activation allocation failed".into());}
        unsafe{ptr.write(params);}
        let variant=PROPVARIANT{Anonymous:PROPVARIANT_0{Anonymous:std::mem::ManuallyDrop::new(PROPVARIANT_0_0{
            vt:VT_BLOB,wReserved1:0,wReserved2:0,wReserved3:0,
            Anonymous:PROPVARIANT_0_0_0{blob:BLOB{cbSize:std::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,pBlobData:ptr.cast()}},
        })}};
        let (tx,rx)=mpsc::sync_channel(1);
        let handler:IActivateAudioInterfaceCompletionHandler=Completion(tx).into();
        let operation=unsafe{ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,&IAudioClient::IID,Some(&variant),&handler)}.map_err(err)?;
        rx.recv_timeout(Duration::from_secs(2)).map_err(|_|"Game audio activation timed out")?;
        let mut status=HRESULT(0);
        let mut interface:Option<IUnknown>=None;
        unsafe{operation.GetActivateResult(&mut status,&mut interface)}.map_err(err)?;
        status.ok().map_err(err)?;
        let client:IAudioClient=interface.ok_or("No audio client")?.cast().map_err(err)?;
        let format=WAVEFORMATEX{wFormatTag:1,nChannels:2,nSamplesPerSec:RATE,nAvgBytesPerSec:RATE*ALIGN as u32,nBlockAlign:ALIGN as u16,wBitsPerSample:16,cbSize:0};
        unsafe{client.Initialize(AUDCLNT_SHAREMODE_SHARED,AUDCLNT_STREAMFLAGS_LOOPBACK|AUDCLNT_STREAMFLAGS_EVENTCALLBACK|AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,0,0,&format,None)}.map_err(err)?;
        let event=Event(unsafe{CreateEventW(None,false,false,None)}.map_err(err)?);
        unsafe{client.SetEventHandle(event.0)}.map_err(err)?;
        let capture:IAudioCaptureClient=unsafe{client.GetService()}.map_err(err)?;
        let file=BufWriter::new(OpenOptions::new().write(true).create_new(true).open(path).map_err(err)?);
        Ok(Self{capture,client,_event:event,_apartment:apartment,file,frames:0,first_position:None,started:false})
    }
    pub fn start(&mut self)->Result<(),String>{
        unsafe{self.client.Start()}.map_err(err)?;
        self.started=true;
        Ok(())
    }
    fn silence(&mut self,frames:u64)->Result<(),String>{
        let mut bytes=frames.checked_mul(ALIGN as u64).ok_or("Audio size overflow")?;
        let zero=[0u8;8192];
        while bytes>0{
            let n=bytes.min(zero.len() as u64) as usize;
            self.file.write_all(&zero[..n]).map_err(err)?;
            bytes-=n as u64;
        }
        self.frames+=frames;
        Ok(())
    }
    pub fn drain(&mut self)->Result<(),String>{
        // Bound each poll so an audio backlog cannot starve the video loop.
        for _ in 0..32{
            if unsafe{self.capture.GetNextPacketSize()}.map_err(err)?==0{break;}
            let mut data=std::ptr::null_mut();
            let(mut n,mut flags,mut pos)=(0u32,0u32,0u64);
            unsafe{self.capture.GetBuffer(&mut data,&mut n,&mut flags,Some(&mut pos),None)}.map_err(err)?;
            let result:Result<(),String>=(||{
                if n>RATE*2{return Err("Unexpected WASAPI packet size".into());}
                if flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR.0 as u32==0 {
                    // A packet marked with a timestamp error cannot anchor
                    // the device clock. Account for already written samples.
                    let base=*self.first_position.get_or_insert(pos.saturating_sub(self.frames));
                    let gap=pos.saturating_sub(base).saturating_sub(self.frames);
                    if gap>RATE as u64*2{return Err("Audio timestamp discontinuity".into());}
                    self.silence(gap)?;
                }
                if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32!=0{
                    self.silence(n as u64)?;
                }else{
                    if data.is_null(){return Err("Missing audio packet".into());}
                    let bytes=unsafe{std::slice::from_raw_parts(data,n as usize*ALIGN)};
                    self.file.write_all(bytes).map_err(err)?;
                    self.frames+=n as u64;
                }
                Ok(())
            })();
            let released=unsafe{self.capture.ReleaseBuffer(n)}.map_err(err);
            result?;
            released?;
        }
        Ok(())
    }
    pub fn finish(mut self)->Result<u64,String>{
        if self.started{
            // Drain packets already queued before stopping. Keep failure
            // handling in the caller, which retains the video.
            self.drain()?;
            unsafe{self.client.Stop()}.map_err(err)?;
            self.started=false;
        }
        self.file.flush().map_err(err)?;
        Ok(self.frames)
    }
}
impl Drop for GameAudio{
    fn drop(&mut self){if self.started{let _=unsafe{self.client.Stop()};}}
}
