//! Software MP4 writer for explicitly requested game captures.
use ff::{
    Packet, Rational, codec, encoder, format, frame, software::scaling, util::format::pixel::Pixel,
};
use ffmpeg_next as ff;
use std::path::Path;

pub struct Writer {
    output: format::context::Output,
    encoder: encoder::Video,
    scaler: scaling::Context,
    input: (u32, u32),
    pts: i64,
    time_base: Rational,
}
impl Writer {
    pub fn new(path: &Path, width: u32, height: u32, fps: u32) -> Result<Self, String> {
        if width < 2 || height < 2 || width > 8192 || height > 8192 || fps == 0 || fps > 60 {
            return Err("Nieprawidłowe wymiary nagrania".into());
        }
        ff::init().map_err(|e| e.to_string())?;
        let mut output = format::output(path).map_err(|e| e.to_string())?;
        let codec = encoder::find_by_name("libx264")
            .or_else(|| encoder::find(codec::Id::MPEG4))
            .ok_or("Brak kodera wideo")?;
        let global = output
            .format()
            .flags()
            .contains(format::Flags::GLOBAL_HEADER);
        let mut stream = output.add_stream(codec).map_err(|e| e.to_string())?;
        let scale = (1920.0 / width as f64).min(1080.0 / height as f64).min(1.0);
        let w = ((width as f64 * scale) as u32 & !1).max(2);
        let h = ((height as f64 * scale) as u32 & !1).max(2);
        let mut enc = codec::context::Context::new_with_codec(codec)
            .encoder()
            .video()
            .map_err(|e| e.to_string())?;
        let tb = Rational(1, fps as i32);
        enc.set_width(w);
        enc.set_height(h);
        enc.set_format(Pixel::YUV420P);
        enc.set_time_base(tb);
        enc.set_frame_rate(Some(Rational(fps as i32, 1)));
        enc.set_bit_rate(6_000_000);
        if global {
            enc.set_flags(codec::Flags::GLOBAL_HEADER);
        }
        let mut opts = ff::Dictionary::new();
        if codec.name() == "libx264" {
            opts.set("preset", "ultrafast");
        }
        let enc = enc.open_with(opts).map_err(|e| e.to_string())?;
        stream.set_parameters(&enc);
        drop(stream);
        output.write_header().map_err(|e| e.to_string())?;
        let time_base = output.stream(0).ok_or("Brak strumienia")?.time_base();
        let scaler = scaling::Context::get(
            Pixel::BGRA,
            width,
            height,
            Pixel::YUV420P,
            w,
            h,
            scaling::Flags::BILINEAR,
        )
        .map_err(|e| e.to_string())?;
        Ok(Self {
            output,
            encoder: enc,
            scaler,
            input: (width, height),
            pts: 0,
            time_base,
        })
    }
    pub fn frame(&mut self, width: u32, height: u32, pixels: &[u8]) -> Result<(), String> {
        if (width, height) != self.input || pixels.len() != width as usize * height as usize * 4 {
            return Err("Zmieniła się rozdzielczość nagrania".into());
        }
        let mut input = frame::Video::new(Pixel::BGRA, width, height);
        let stride = input.stride(0) as usize;
        let row = width as usize * 4;
        for y in 0..height as usize {
            input.data_mut(0)[y * stride..y * stride + row]
                .copy_from_slice(&pixels[y * row..(y + 1) * row]);
        }
        let mut out = frame::Video::empty();
        self.scaler
            .run(&input, &mut out)
            .map_err(|e| e.to_string())?;
        out.set_pts(Some(self.pts));
        self.encoder.send_frame(&out).map_err(|e| e.to_string())?;
        self.pts += 1;
        self.drain()
    }
    fn drain(&mut self) -> Result<(), String> {
        let mut packet = Packet::empty();
        loop {
            match self.encoder.receive_packet(&mut packet) {
                Ok(()) => {
                    packet.set_stream(0);
                    packet.rescale_ts(self.encoder.time_base(), self.time_base);
                    packet
                        .write_interleaved(&mut self.output)
                        .map_err(|e| e.to_string())?;
                }
                Err(ff::Error::Other { errno }) if errno == ff::error::EAGAIN => break,
                Err(ff::Error::Eof) => break,
                Err(e) => return Err(e.to_string()),
            }
        }
        Ok(())
    }
    pub fn finish(mut self) -> Result<(), String> {
        self.encoder.send_eof().map_err(|e| e.to_string())?;
        self.drain()?;
        self.output.write_trailer().map_err(|e| e.to_string())
    }
    pub fn frames(&self) -> i64 {
        self.pts
    }
}

/// Export a time range from a Krysta recording to a new MP4.
/// The source is never modified. The recording uses a constant frame rate.
pub fn trim(source: &Path, destination: &Path, start: u32, end: u32) -> Result<(), String> {
    if start >= end || end > 600 {
        return Err("Nieprawidłowy zakres nagrania".into());
    }
    ff::init().map_err(|e| e.to_string())?;
    let mut input = format::input(source).map_err(|e| e.to_string())?;
    let stream = input
        .streams()
        .best(ff::media::Type::Video)
        .ok_or("Brak strumienia wideo")?;
    let index = stream.index();
    let rate = stream.avg_frame_rate();
    let fps = (f64::from(rate)).round() as u32;
    if !(1..=60).contains(&fps) {
        return Err("Nieprawidłowa liczba klatek".into());
    }
    let mut decoder = codec::context::Context::from_parameters(stream.parameters())
        .map_err(|e| e.to_string())?
        .decoder()
        .video()
        .map_err(|e| e.to_string())?;
    let mut scaler = scaling::Context::get(
        decoder.format(),
        decoder.width(),
        decoder.height(),
        Pixel::BGRA,
        decoder.width(),
        decoder.height(),
        scaling::Flags::BILINEAR,
    )
    .map_err(|e| e.to_string())?;
    let mut writer: Option<Writer> = None;
    let mut count = 0u32;
    let mut decoded = frame::Video::empty();
    let mut process = |decoder: &mut ff::decoder::Video| -> Result<bool, String> {
        loop {
            match decoder.receive_frame(&mut decoded) {
                Ok(()) => {}
                Err(ff::Error::Other { errno }) if errno == ff::error::EAGAIN => return Ok(false),
                Err(ff::Error::Eof) => return Ok(false),
                Err(e) => return Err(e.to_string()),
            }
            if count >= end * fps {
                return Ok(true);
            }
            if count >= start * fps {
                let mut bgra = frame::Video::empty();
                scaler.run(&decoded, &mut bgra).map_err(|e| e.to_string())?;
                let (w, h) = (bgra.width(), bgra.height());
                if writer.is_none() {
                    writer = Some(Writer::new(destination, w, h, fps)?);
                }
                let stride = bgra.stride(0);
                let row = w as usize * 4;
                let mut pixels = Vec::with_capacity(row * h as usize);
                for y in 0..h as usize {
                    pixels.extend_from_slice(&bgra.data(0)[y * stride..y * stride + row]);
                }
                writer.as_mut().unwrap().frame(w, h, &pixels)?;
            }
            count += 1;
        }
    };
    let mut done = false;
    for (stream, packet) in input.packets() {
        if stream.index() != index {
            continue;
        }
        decoder.send_packet(&packet).map_err(|e| e.to_string())?;
        if process(&mut decoder)? {
            done = true;
            break;
        }
    }
    if !done {
        decoder.send_eof().map_err(|e| e.to_string())?;
        process(&mut decoder)?;
    }
    writer.ok_or("Zakres nie zawiera klatek")?.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn writes_and_trims_video() {
        let dir = std::env::temp_dir().join(format!("krysta-video-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let source = dir.join("source.mp4");
        let dest = dir.join("trim.mp4");
        let mut writer = Writer::new(&source, 32, 32, 10).unwrap();
        for _ in 0..30 {
            writer.frame(32, 32, &vec![64; 32 * 32 * 4]).unwrap();
        }
        writer.finish().unwrap();
        trim(&source, &dest, 1, 2).unwrap();
        let input = format::input(&dest).unwrap();
        let stream = input.streams().best(ff::media::Type::Video).unwrap();
        assert_eq!(stream.frames(), 10);
        assert!(trim(&source, &dir.join("bad.mp4"), 2, 1).is_err());
        drop(input);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
