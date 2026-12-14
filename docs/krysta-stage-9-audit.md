# Krysta 1.0.77 — static audit and performance pass

Reviewed recorder lifecycle, screenshot service initialization, process watcher scan, capture WinRT setup, and cloud queue selection. This is a targeted source review, not a complete compiler audit.

Changes:
- F9 thread parks indefinitely when recording is disabled or no tracked game runs; game lifecycle, persisted preference and shutdown wake it. No periodic DB read/keyboard polling while parked. Active polling stays at 35ms.
- Screenshot service is installed before the recording worker starts.
- Process watcher snapshots tracked keys once before filtering deleted library records; live session checks in the matching loop remain unchanged.
- Balance successful WinRT initializations in screenshot preparation/capture.
- Select earliest due cloud job in linear time rather than sorting entire queue.
- Count raw-video frames dropped due to encoder backpressure for diagnostics.

Outstanding: Windows-specific FFmpeg/WASAPI bindings and native GPU APIs must be compiler-checked; packaging needs NVENC-capable FFmpeg CLI and DLLs; direct GPU path lacks isolated driver-stall watchdog; actual resource use and FPS need profiling. The source branch intentionally has no CI workflows. No compilation, test execution, release or change to main. Do not equate parked recorder with 0% CPU for the whole application.

## Follow-up: library and process monitor

- Serialize expensive library reloads: one active snapshot plus one coalesced latest-ticket reload; preserve favorite settlement ticket ordering. No simultaneous library load workers through this API.
- Reuse Windows sysinfo scanner per thread, refresh executable metadata every scan and reset its cache each minute. Linux retains existing fresh scan behavior; process detection cadence unchanged.
- Remove a redundant running-ID set and duplicate database read for the sidebar's current game. Concealment predicate preserved.
- These are targeted allocation and contention reductions, not measured speedups. No startup or FPS benchmark, build or release run. Check reload behavior under bursts, favorite toggles and Windows process identity on first authorized tests.

## Follow-up: decoded media lifetime

- Big Picture keeps at most 128 MiB of idle decoded still-image pixels (and its existing count target); currently used pictures and in-flight work are exempt. Clear still/animated caches on closing the Big Picture window and reject results from older window epochs. The window owns its GPU atlas.
- Game-page image requests have individual tickets so late loads cannot resurrect evicted art or overwrite a newer request. Explicit player release drops its decoder/audio session immediately; delayed description downloads check the loading slot before starting a clip.
- This is a targeted static review; no measurements, compilation, test execution or release. The idle pixel limit is not a process RAM limit. Check close/reopen, rapid gallery scrolling and artwork replacement on Windows.

## Follow-up: startup and background I/O

- Move notification-count refresh and initial RetroAchievements credential sync to the existing post-first-frame services callback; keep core lifecycle hooks and cloud initialization in their original order.
- Introduce a nonallocating running-session predicate (including external emulator/recompilation sessions once watcher is installed) for cloud and save-statistics background gates.
- Steam manifest polls every 10 seconds instead of 2 during gameplay, without changing explicit install check timers or process detection. Move folder snapshots instead of cloning them.
- Defer the save-statistics startup library scan until no game runs; skip it when feature/account writes are unavailable. Existing post-exit jobs remain queued.
- Lower priority of Windows Krysta Cloud queue worker, not of the application or game. No changes to sync contents, conflict handling or achievement tracking.
- Tradeoff: background Steam manifest detection can be up to 8 seconds later during gameplay, and initial credentials/notification refresh may arrive after the first frame. No build, benchmarks or release run.

## Follow-up: pre-build recorder checks

- Required the matching licensed vcpkg FFmpeg CLI during packaging, checking for H.264 NVENC, AAC and D3D11 input without actually invoking hardware encoding. Documented `ffmpeg` and `nvcodec` port features in the Windows environment script. Existing LGPL check remains. The package check has not been executed.
- Checked Windows 0.62.2 WASAPI/PROPVARIANT declarations and the existing ffmpeg-sys-next 9.1.1 D3D11 bindings usage. Explicit GPUI AppContext import, audio tail drain, valid clock anchor, native encoder null checks, and recorder panic status recovery. A panic or native driver stall is not a guaranteed recovery of the file or external encoder process.
- Still requires an authorized Windows build, verification of all workspace APIs and real GPU/audio tests. No compiler/test/packaging or release action was started. This is not a claim that the full repository compiles.

## Final cross-module source audit

- Checked current `GameContext`, `ResolveSaveRulesInput`, manifest rule types, watcher `sessions` and `WATCHER`, `Db` read/write signatures, achievement wake/retry methods, GPUI worker signatures and Big Picture module visibility against the migration branch.
- Do not silently drop discovered files whose metadata cannot be read. Fail the private backup if one of its configured manifest scans fails, instead of promoting a partial scan; this can defer backup during a catalogue outage. Conflict enumeration also fails on read errors. Reject Windows reparse points at direct directory and file boundaries. Not a complete defense against a concurrently modified filesystem.
- Library load now clears its in-flight flag on thread creation failure or caught worker panic; does not acknowledge the failed ticket or endlessly retry it. A later request retries. Panic-abort configurations cannot recover from a panic.
- No compiler, tests, packaging or live provider action was started. Windows COM/FFmpeg bindings and all remaining cross-crate code require actual compilation. The static review is not a successful build or claim of full feature completion.
