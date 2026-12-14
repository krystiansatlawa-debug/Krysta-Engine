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
