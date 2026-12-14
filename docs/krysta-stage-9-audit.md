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
