//! Explicit game-only video recording. Audio is not captured.
use super::GamePage;
use crate::screenshots::{
    self,
    capture::{TriggerSource, WindowTarget},
    foreground::Lookup,
};
use crate::theme::{self, hex, white};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use gpui::{
    Context, FontWeight, IntoElement, ParentElement, StatefulInteractiveElement, Styled, div,
    prelude::*, px,
};
use hydra_media::recording::Writer;
use std::path::PathBuf;
use std::sync::{
    Arc, Mutex, OnceLock,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

const FPS: u32 = 10;
const MAX_DURATION: Duration = Duration::from_secs(600);
#[derive(Default)]
struct State {
    active: Option<(String, Arc<AtomicBool>)>,
    result: Option<(String, Result<String, String>)>,
}
fn state() -> &'static Mutex<State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(State::default()))
}
fn directory(key: &str) -> Result<PathBuf, String> {
    let ctx = hydra_cloud_save::ctx::try_ctx().ok_or("Brak katalogu danych")?;
    Ok(ctx
        .user_data
        .join("KrystaRecordings")
        .join(URL_SAFE_NO_PAD.encode(key)))
}
fn recording_file(dir: &std::path::Path, id: &str) -> Result<PathBuf, String> {
    let uuid = uuid::Uuid::parse_str(id).map_err(|_| "Nieprawidłowe ID nagrania")?;
    if uuid.to_string() != id {
        return Err("Nieprawidłowe ID nagrania".into());
    }
    let path = dir.join(format!("{id}.mp4"));
    let meta = std::fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
    if !meta.file_type().is_file() {
        return Err("Nieprawidłowy plik nagrania".into());
    }
    Ok(path)
}
fn files(key: &str) -> Result<Vec<String>, String> {
    let dir = directory(key)?;
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let mut ids = Vec::new();
    for entry in std::fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("mp4") {
            continue;
        }
        if let Some(id) = path.file_stem().and_then(|s| s.to_str())
            && recording_file(&dir, id).is_ok()
        {
            // UUIDs are random; order the gallery by the clip's modification time.
            let modified = entry.metadata().and_then(|meta| meta.modified()).ok();
            ids.push((modified, id.to_string()));
        }
    }
    ids.sort_unstable_by(|a, b| b.cmp(a));
    Ok(ids.into_iter().map(|(_, id)| id).collect())
}
fn record(key: &str, stop: &AtomicBool, duration: Duration) -> Result<String, String> {
    let service = screenshots::service().ok_or("Usługa przechwytywania niedostępna")?;
    let dir = directory(key)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let id = uuid::Uuid::new_v4().to_string();
    let partial = dir.join(format!("{id}.partial.mp4"));
    let final_path = dir.join(format!("{id}.mp4"));
    let mut writer: Option<Writer> = None;
    let began = Instant::now();
    let mut last_game = Instant::now();
    let mut cached: Option<(
        hydra_core::screenshots::matching::GameTarget,
        hydra_capture::foreground::ForegroundWindow,
    )> = None;
    let mut resolved_at = Instant::now() - Duration::from_secs(3);
    let mut last_foreground = None;
    let result = (|| {
        while !stop.load(Ordering::Relaxed) && began.elapsed() < duration {
            let tick = Instant::now();
            let foreground = hydra_capture::foreground::foreground_window();
            if foreground != last_foreground || resolved_at.elapsed() > Duration::from_secs(2) {
                last_foreground = foreground.clone();
                cached = match screenshots::foreground::resolve(&service, TriggerSource::Keyboard) {
                    Lookup::Resolved {
                        target,
                        foreground: Some(fg),
                        ..
                    } if target.game_key == key
                        && fg.process_id.is_some()
                        && (fg.window_handle.is_some() || fg.window_id.is_some()) =>
                    {
                        Some((target, fg))
                    }
                    _ => None,
                };
                resolved_at = Instant::now();
            }
            if let Some((target, fg)) = &cached
                && foreground.as_ref() == Some(fg)
            {
                let window = WindowTarget {
                    game_key: key,
                    process_id: target.process_id,
                    executable_paths: &target.executable_paths,
                    wine_prefix_path: target.wine_prefix_path.as_deref(),
                    window_handle: fg.window_handle.as_deref(),
                    x11_window_id: fg.window_id.as_deref(),
                };
                if let Ok(frame) = screenshots::capture::acquire_frame(&window) {
                    // Recheck the foreground after capture to avoid saving another window.
                    let same = hydra_capture::foreground::foreground_window().is_some_and(|now| {
                        now.process_id == fg.process_id && now.window_key() == fg.window_key()
                    });
                    if same {
                        if writer.is_none() {
                            writer = Some(Writer::new(&partial, frame.width, frame.height, FPS)?);
                        }
                        writer
                            .as_mut()
                            .unwrap()
                            .frame(frame.width, frame.height, &frame.pixels)?;
                        last_game = Instant::now();
                    }
                }
            }
            if last_game.elapsed() > Duration::from_secs(30) {
                if writer.is_some() {
                    break;
                }
                return Err("Nie wykryto gry na pierwszym planie".into());
            }
            std::thread::sleep(Duration::from_millis(100).saturating_sub(tick.elapsed()));
        }
        let writer = writer.take().ok_or("Nie zapisano żadnych klatek")?;
        writer.finish()?;
        std::fs::rename(&partial, &final_path).map_err(|e| e.to_string())?;
        Ok(final_path.display().to_string())
    })();
    if result.is_err() {
        // On Windows an unfinished writer may hold the temporary MP4 open.
        // Release it before trying to remove the failed recording.
        drop(writer.take());
        let _ = std::fs::remove_file(&partial);
    }
    result
}
fn start(key: String) -> Result<(), String> {
    start_for(key, MAX_DURATION)
}

/// Local post-achievement clip; never interrupts an existing manual recording.
pub(crate) fn achievement_clip(key: String) {
    if cfg!(windows) { let _ = start_for(key, Duration::from_secs(15)); }
}

fn start_for(key: String, duration: Duration) -> Result<(), String> {
    let stop = Arc::new(AtomicBool::new(false));
    {
        let mut s = state().lock().map_err(|_| "Błąd blokady")?;
        if s.active.is_some() {
            return Err("Nagrywanie już trwa".into());
        }
        s.active = Some((key.clone(), stop.clone()));
        s.result = None;
    }
    std::thread::spawn(move || {
        let result = record(&key, &stop, duration);
        if let Ok(mut s) = state().lock() {
            s.active = None;
            s.result = Some((key, result));
        }
    });
    Ok(())
}
/// Register only the chosen recording shortcut while a tracked game is running.
/// No global keyboard hook or key history is used.
#[cfg(windows)]
pub(crate) fn init_hotkey() {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{RegisterHotKey, UnregisterHotKey, MOD_CONTROL, MOD_SHIFT, MOD_NOREPEAT};
    use windows_sys::Win32::UI::WindowsAndMessaging::{PeekMessageW, MSG, PM_REMOVE, WM_HOTKEY};
    std::thread::spawn(|| {
        let mut selected = 0u32;
        let mut active = false;
        let mut checked = Instant::now() - Duration::from_secs(2);
        loop {
            if checked.elapsed() >= Duration::from_secs(1) {
                checked = Instant::now();
                let running = screenshots::service().is_some_and(|service| service.has_tracked_games_running());
                let configured = crate::app::db().get::<u32>("krystaRecordingHotkey").unwrap_or(0);
                let wanted = if running && matches!(configured, 119 | 120 | 121) { configured } else { 0 };
                if wanted != selected {
                    if active { unsafe { UnregisterHotKey(std::ptr::null_mut(), 1); } }
                    selected = wanted;
                    active = wanted != 0 && unsafe {
                        RegisterHotKey(std::ptr::null_mut(), 1, MOD_CONTROL | MOD_SHIFT | MOD_NOREPEAT, wanted) != 0
                    };
                    if wanted != 0 && !active { log::warn!("Krysta recording shortcut is already in use"); }
                }
            }
            if active {
                let mut msg: MSG = unsafe { std::mem::zeroed() };
                while unsafe { PeekMessageW(&mut msg, std::ptr::null_mut(), WM_HOTKEY, WM_HOTKEY, PM_REMOVE) } != 0 {
                    if msg.message == WM_HOTKEY && msg.wParam == 1 { hotkey_toggle(); }
                }
            }
            std::thread::sleep(Duration::from_millis(if active { 50 } else { 250 }));
        }
    });
}

#[cfg(windows)]
fn hotkey_toggle() {
    let Some(service) = screenshots::service() else { return; };
    let Lookup::Resolved { target, .. } = screenshots::foreground::resolve(&service, TriggerSource::Keyboard) else { return; };
    let key = target.game_key;
    let s = state().lock().unwrap_or_else(|e| e.into_inner());
    if let Some((active, stop)) = &s.active {
        if active == &key { stop.store(true, Ordering::Relaxed); }
        return;
    }
    drop(s);
    if let Err(error) = start(key) { log::warn!("Krysta recording shortcut: {error}"); }
}

impl GamePage {
    fn list_recordings(&mut self, cx: &mut Context<Self>) {
        let key = format!("{}:{}", self.route.shop, self.route.object_id);
        match files(&key) {
            Ok(ids) => self.recording_files = Some(ids),
            Err(error) => self.recording_edit_result = Some(Err(error)),
        }
        cx.notify();
    }
    fn trim_recording(&mut self, id: String, cx: &mut Context<Self>) {
        if self.recording_edit_busy {
            return;
        }
        let start = self.recording_start.read(cx).as_str().trim().parse::<u32>();
        let end = self.recording_end.read(cx).as_str().trim().parse::<u32>();
        let (Ok(start), Ok(end)) = (start, end) else {
            self.recording_edit_result = Some(Err("Podaj sekundy jako liczby całkowite".into()));
            cx.notify();
            return;
        };
        let key = format!("{}:{}", self.route.shop, self.route.object_id);
        self.recording_edit_busy = true;
        self.recording_edit_result = None;
        cx.notify();
        let (tx, rx) = futures::channel::oneshot::channel();
        std::thread::spawn(move || {
            let result = (|| {
                let dir = directory(&key)?;
                let source = recording_file(&dir, &id)?;
                let new_id = uuid::Uuid::new_v4().to_string();
                let partial = dir.join(format!("{new_id}.partial.mp4"));
                let dest = dir.join(format!("{new_id}.mp4"));
                let result = hydra_media::recording::trim(&source, &partial, start, end)
                    .and_then(|_| std::fs::rename(&partial, &dest).map_err(|e| e.to_string()));
                if result.is_err() {
                    let _ = std::fs::remove_file(partial);
                }
                result.map(|_| dest.display().to_string())
            })();
            let _ = tx.send(result);
        });
        cx.spawn(async move |page, cx| {
            let result = rx
                .await
                .unwrap_or_else(|_| Err("Eksport nie powiódł się".into()));
            let _ = page.update(cx, |page, cx| {
                page.recording_edit_busy = false;
                page.recording_edit_result = Some(result);
                page.list_recordings(cx);
            });
        })
        .detach();
    }
    fn recording_tick(&self, cx: &mut Context<Self>) {
        cx.spawn(async move |page, cx| {
            cx.background_executor().timer(Duration::from_secs(1)).await;
            let _ = page.update(cx, |page, cx| {
                cx.notify();
                if state().lock().is_ok_and(|s| s.active.is_some()) {
                    page.recording_tick(cx);
                }
            });
        })
        .detach();
    }
    fn toggle_recording(&mut self, cx: &mut Context<Self>) {
        let key = format!("{}:{}", self.route.shop, self.route.object_id);
        let mut s = state().lock().unwrap_or_else(|e| e.into_inner());
        if let Some((active, stop)) = &s.active {
            if active == &key {
                stop.store(true, Ordering::Relaxed);
            }
            cx.notify();
            return;
        }
        drop(s);
        if let Err(error) = start(key.clone()) {
            if let Ok(mut s) = state().lock() {
                s.result = Some((key, Err(error)));
            }
        } else {
            self.recording_tick(cx);
        }
        cx.notify();
    }
    pub(super) fn render_krysta_recording(
        &self,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let key = format!("{}:{}", self.route.shop, self.route.object_id);
        let s = state().lock().unwrap_or_else(|e| e.into_inner());
        let active = s.active.as_ref().map(|(k, _)| k == &key);
        let result = s.result.as_ref().filter(|(result_key, _)| result_key == &key).map(|(_, result)| result.clone());
        drop(s);
        let mut panel = div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .p(px(16.))
            .rounded(px(8.))
            .bg(hex(theme::BACKGROUND))
            .border_1()
            .border_color(white(0.08))
            .child(
                div()
                    .text_size(px(20.))
                    .font_weight(FontWeight::BOLD)
                    .child(self.tr("krysta_recording.title")),
            )
            .child(
                div()
                    .text_size(px(13.))
                    .child(self.tr("krysta_recording.note")),
            );
        if active != Some(false) {
            panel = panel.child(
                div()
                    .id("krysta-record-toggle")
                    .cursor_pointer()
                    .py(px(6.))
                    .on_click(cx.listener(|page, _, _, cx| page.toggle_recording(cx)))
                    .child(self.tr(if active == Some(true) {
                        "krysta_recording.stop"
                    } else {
                        "krysta_recording.start"
                    })),
            );
        } else {
            panel = panel.child(div().child(self.tr("krysta_recording.other")));
        }
        panel = panel.child(
            div()
                .id("recording-list")
                .cursor_pointer()
                .py(px(6.))
                .on_click(cx.listener(|page, _, _, cx| page.list_recordings(cx)))
                .child(self.tr("krysta_recording.list")),
        );
        if let Some(ids) = &self.recording_files {
            use crate::components::text_field::{FieldTheme, text_field};
            if ids.is_empty() {
                panel = panel.child(div().child(self.tr("krysta_recording.empty")));
            } else {
                panel = panel
                    .child(text_field(
                        "recording-start",
                        &self.recording_start,
                        self.tr("krysta_recording.from"),
                        FieldTheme::Dark,
                    ))
                    .child(text_field(
                        "recording-end",
                        &self.recording_end,
                        self.tr("krysta_recording.to"),
                        FieldTheme::Dark,
                    ));
            }
            for id in ids {
                let trim_id = id.clone();
                let open_id = id.clone();
                let key = key.clone();
                panel = panel.child(
                    div()
                        .flex()
                        .gap(px(12.))
                        .child(div().child(id.clone()))
                        .child(
                            div()
                                .id(gpui::SharedString::from(format!("trim-{id}")))
                                .cursor_pointer()
                                .on_click(cx.listener(move |page, _, _, cx| {
                                    page.trim_recording(trim_id.clone(), cx)
                                }))
                                .child(self.tr("krysta_recording.trim")),
                        )
                        .child(
                            div()
                                .id(gpui::SharedString::from(format!("open-{id}")))
                                .cursor_pointer()
                                .on_click(move |_, _, _| {
                                    if let Ok(dir) = directory(&key)
                                        && let Ok(path) = recording_file(&dir, &open_id)
                                    {
                                        super::options::reveal(&path);
                                    }
                                })
                                .child(self.tr("krysta_recording.open")),
                        ),
                );
            }
        }
        if let Some(result) = &self.recording_edit_result {
            panel = panel.child(div().child(match result {
                Ok(path) => format!("{} {path}", self.tr("krysta_recording.saved")),
                Err(error) => format!("{} {error}", self.tr("krysta_recording.failed")),
            }));
        }
        if let Some(result) = result {
            panel = panel.child(div().child(match result {
                Ok(path) => format!("{} {path}", self.tr("krysta_recording.saved")),
                Err(error) => format!("{} {error}", self.tr("krysta_recording.failed")),
            }));
        }
        panel
    }
}
