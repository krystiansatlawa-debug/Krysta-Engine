//! Experimental D3D11 → NVENC recording. A GPU-to-GPU copy transfers each
//! captured BGRA region into an FFmpeg-owned D3D11 hardware frame. No Map,
//! readback, rawvideo pipe or CPU pixel conversion. All calls are on one
//! recorder worker; the hardware frame pool owns the encoder input lifetime.
use ffmpeg_next::{self as ff, ffi::*};
use std::{ffi::CString,path::Path,ptr};
use windows::{core::Interface,Win32::Graphics::{
    Direct3D11::{ID3D11Device,ID3D11DeviceContext,ID3D11Texture2D,D3D11_BOX,D3D11_TEXTURE2D_DESC},
    Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM,
}};
const TIME_BASE:AVRational=AVRational{num:1,den:1000};
fn check(code:i32,context:&str)->Result<(),String>{
    if code<0{Err(format!("{context}: {}",ff::Error::from(code)))}else{Ok(())}
}
pub struct Encoder{
    device:ID3D11Device,
    hw:*mut AVBufferRef,
    frames:*mut AVBufferRef,
    codec:*mut AVCodecContext,
    format:*mut AVFormatContext,
    stream:*mut AVStream,
    packet:*mut AVPacket,
    width:u32,
    height:u32,
    last_pts:i64,
    count:u64,
    _thread_bound:std::marker::PhantomData<std::rc::Rc<()>>,
}
impl Encoder{
    pub fn open(device:&ID3D11Device,width:u32,height:u32,fps:u32,path:&Path)->Result<Self,String>{
        let (width,height)=(width&!1,height&!1);
        if !(2..=3840).contains(&width)||!(2..=2160).contains(&height)||!matches!(fps,30|60){
            return Err("Unsupported NVENC capture dimensions or FPS".into());
        }
        let name=CString::new(path.to_str().ok_or("Non-UTF8 recording path")?).map_err(|e|e.to_string())?;
        if path.exists(){return Err("GPU recording path already exists".into());}
        ff::init().map_err(|e|e.to_string())?;
        let mut this=Self{device:device.clone(),hw:ptr::null_mut(),frames:ptr::null_mut(),codec:ptr::null_mut(),format:ptr::null_mut(),stream:ptr::null_mut(),packet:ptr::null_mut(),width,height,last_pts:-1,count:0,_thread_bound:std::marker::PhantomData};
        unsafe{
            let encoder=avcodec_find_encoder_by_name(c"h264_nvenc".as_ptr());
            if encoder.is_null(){return Err("FFmpeg build lacks h264_nvenc".into());}
            this.hw=av_hwdevice_ctx_alloc(AVHWDeviceType::AV_HWDEVICE_TYPE_D3D11VA);
            if this.hw.is_null(){return Err("D3D11 hardware device allocation failed".into());}
            let hw=(*this.hw).data.cast::<AVHWDeviceContext>();
            if hw.is_null(){return Err("Missing hardware device context".into());}
            let d3d=(*hw).hwctx.cast::<AVD3D11VADeviceContext>();
            if d3d.is_null(){return Err("Missing D3D11 hardware context".into());}
            // FFmpeg takes ownership of an AddRef'd COM interface.
            (*d3d).device=device.clone().into_raw().cast();
            check(av_hwdevice_ctx_init(this.hw),"Initialize D3D11 device")?;
            this.frames=av_hwframe_ctx_alloc(this.hw);
            if this.frames.is_null(){return Err("Hardware frame allocation failed".into());}
            let frames=(*this.frames).data.cast::<AVHWFramesContext>();
            if frames.is_null(){return Err("Missing hardware frames context".into());}
            (*frames).format=AVPixelFormat::AV_PIX_FMT_D3D11;
            (*frames).sw_format=AVPixelFormat::AV_PIX_FMT_BGRA;
            (*frames).width=width as i32;
            (*frames).height=height as i32;
            // Dynamic individual textures, not a decoder texture array.
            (*frames).initial_pool_size=0;
            check(av_hwframe_ctx_init(this.frames),"Initialize BGRA hardware frames")?;
            check(avformat_alloc_output_context2(&mut this.format,ptr::null(),c"matroska".as_ptr(),name.as_ptr()),"Allocate Matroska output")?;
            if this.format.is_null(){return Err("No Matroska context".into());}
            this.codec=avcodec_alloc_context3(encoder);
            if this.codec.is_null(){return Err("NVENC context allocation failed".into());}
            let ctx=&mut *this.codec;
            ctx.width=width as i32;ctx.height=height as i32;
            ctx.pix_fmt=AVPixelFormat::AV_PIX_FMT_D3D11;
            ctx.time_base=TIME_BASE;
            ctx.framerate=AVRational{num:fps as i32,den:1};
            ctx.gop_size=(fps*2) as i32;
            ctx.max_b_frames=0;
            ctx.bit_rate=0;
            ctx.hw_frames_ctx=av_buffer_ref(this.frames);
            if ctx.hw_frames_ctx.is_null(){return Err("Cannot reference GPU frame pool".into());}
            if (*(*this.format).oformat).flags & AVFMT_GLOBALHEADER as i32 !=0{
                ctx.flags|=AV_CODEC_FLAG_GLOBAL_HEADER as i32;
            }
            check(av_opt_set(ctx.priv_data,c"preset".as_ptr(),c"p4".as_ptr(),0),"NVENC preset")?;
            check(av_opt_set(ctx.priv_data,c"rc".as_ptr(),c"vbr".as_ptr(),0),"NVENC rate control")?;
            check(av_opt_set(ctx.priv_data,c"cq".as_ptr(),c"23".as_ptr(),0),"NVENC quality")?;
            check(av_opt_set(ctx.priv_data,c"zerolatency".as_ptr(),c"1".as_ptr(),0),"NVENC latency")?;
            check(avcodec_open2(this.codec,encoder,ptr::null_mut()),"Open D3D11 NVENC")?;
            this.stream=avformat_new_stream(this.format,ptr::null());
            if this.stream.is_null(){return Err("Cannot create video stream".into());}
            (*this.stream).time_base=TIME_BASE;
            (*this.stream).avg_frame_rate=ctx.framerate;
            check(avcodec_parameters_from_context((*this.stream).codecpar,this.codec),"Copy codec parameters")?;
            check(avio_open(&mut (*this.format).pb,name.as_ptr(),AVIO_FLAG_WRITE as i32),"Open output file")?;
            check(avformat_write_header(this.format,ptr::null_mut()),"Write Matroska header")?;
            this.packet=av_packet_alloc();
            if this.packet.is_null(){return Err("Packet allocation failed".into());}
        }
        Ok(this)
    }

    /// Copy the game region into an FFmpeg-managed GPU texture and encode.
    /// The caller keeps the source capture frame alive for this call.
    pub fn push(&mut self,source:&ID3D11Texture2D,x:u32,y:u32,width:u32,height:u32,pts_ms:i64)->Result<(),String>{
        if (width&!1,height&!1)!=(self.width,self.height){return Err("Recording geometry changed".into());}
        let mut desc=D3D11_TEXTURE2D_DESC::default();
        unsafe{source.GetDesc(&mut desc)};
        if desc.Format!=DXGI_FORMAT_B8G8R8A8_UNORM||
            x.checked_add(self.width).is_none_or(|v|v>desc.Width)||
            y.checked_add(self.height).is_none_or(|v|v>desc.Height){
            return Err("Unsupported GPU source format or region".into());
        }
        let source_device=unsafe{source.GetDevice()}.map_err(|e|e.to_string())?;
        if source_device.as_raw()!=self.device.as_raw(){return Err("Capture GPU changed".into());}
        unsafe{
            let mut frame=av_frame_alloc();
            if frame.is_null(){return Err("Video frame allocation failed".into());}
            let result=(||->Result<(),String>{
                check(av_hwframe_get_buffer(self.frames,frame,0),"Allocate GPU input frame")?;
                let texture_raw=(*frame).data[0].cast::<std::ffi::c_void>();
                let destination=ID3D11Texture2D::from_raw_borrowed(&texture_raw).ok_or("Missing hardware texture")?;
                let hw=(*self.hw).data.cast::<AVHWDeviceContext>();
                let d3d=(*hw).hwctx.cast::<AVD3D11VADeviceContext>();
                let context_raw=(*d3d).device_context.cast::<std::ffi::c_void>();
                let context=ID3D11DeviceContext::from_raw_borrowed(&context_raw).ok_or("Missing D3D11 context")?;
                let region=D3D11_BOX{left:x,top:y,front:0,right:x+self.width,bottom:y+self.height,back:1};
                if let Some(lock)=(*d3d).lock{lock((*d3d).lock_ctx);}
                context.CopySubresourceRegion(destination,(*frame).data[1] as usize as u32,0,0,0,source,0,Some(&region));
                context.Flush();
                if let Some(unlock)=(*d3d).unlock{unlock((*d3d).lock_ctx);}
                let pts=pts_ms.max(self.last_pts+1);
                (*frame).pts=pts;
                let ret=avcodec_send_frame(self.codec,frame);
                if ret== -ff::ffi::EAGAIN{
                    self.drain()?;
                    check(avcodec_send_frame(self.codec,frame),"Submit NVENC GPU frame")?;
                }else{check(ret,"Submit NVENC GPU frame")?;}
                self.last_pts=pts;
                self.count+=1;
                self.drain()
            })();
            av_frame_free(&mut frame);
            result
        }
    }
    unsafe fn drain(&mut self)->Result<(),String>{
        unsafe{
            loop{
                let ret=avcodec_receive_packet(self.codec,self.packet);
                if ret== -ff::ffi::EAGAIN||ret==AVERROR_EOF{return Ok(());}
                check(ret,"Receive NVENC packet")?;
                av_packet_rescale_ts(self.packet,(*self.codec).time_base,(*self.stream).time_base);
                (*self.packet).stream_index=(*self.stream).index;
                let ret=av_interleaved_write_frame(self.format,self.packet);
                av_packet_unref(self.packet);
                check(ret,"Write encoded video packet")?;
            }
        }
    }
    pub fn finish(mut self)->Result<u64,String>{
        unsafe{
            let ret=avcodec_send_frame(self.codec,ptr::null());
            if ret== -ff::ffi::EAGAIN{
                self.drain()?;
                check(avcodec_send_frame(self.codec,ptr::null()),"Flush NVENC")?;
            }else{check(ret,"Flush NVENC")?;}
            self.drain()?;
            check(av_write_trailer(self.format),"Finalize recording")?;
            if !(*self.format).pb.is_null(){check(avio_closep(&mut (*self.format).pb),"Close recording")?;}
        }
        Ok(self.count)
    }
}
impl Drop for Encoder{
    fn drop(&mut self){
        unsafe{
            av_packet_free(&mut self.packet);
            avcodec_free_context(&mut self.codec);
            av_buffer_unref(&mut self.frames);
            av_buffer_unref(&mut self.hw);
            if !self.format.is_null(){
                if !(*self.format).pb.is_null(){let _=avio_closep(&mut (*self.format).pb);}
                avformat_free_context(self.format);
            }
        }
    }
}
