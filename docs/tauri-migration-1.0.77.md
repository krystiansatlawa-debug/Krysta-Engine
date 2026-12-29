# Krysta 1.0.77: Electron → Rust/Tauri migration

Source: tag v1.0.76, commit 1a8576e467add72f567b37ea3faeaa4a66fadedb.
This branch is an engineering preview, not a feature-complete release.

## Implemented
- Original React frontend, assets, route definitions and CSS kept unchanged.
- Separate frontend build using Vite, WebView2 and Tauri 2.
- Original preload API adapted at build time (all calls, wrappers, event names and argument positions retained).
- Native command dispatcher rejects unported commands explicitly with KRYSTA_NOT_MIGRATED.
- Native window lifecycle, version/session information, local SQLite CRUD and two UI preferences.
- Separate application identifier and a separate SQLite database; existing Electron data not touched.
- Event bridge tests and native database tests; Windows CI builds and smoke-tests internally; executable artifacts are disabled unless the full-parity gate passes.

## Must be completed before 1.0.77 release
- [ ] Read-only export and verified import of the original LevelDB data (including artwork and media); rollback and backup.
- [ ] Library, game launch, process tracking, scan and store account integrations.
- [ ] Steam catalogue, news, daily refresh, artwork.
- [ ] Downloads and installation orchestration.
- [ ] Authentication, social/chat/friends, notifications, themes, auxiliary windows.
- [ ] Achievements, screenshots, recordings, souvenir capture, FPS overlay, controller shortcuts.
- [ ] Google/Hydra Cloud, conflicts and per-game save paths; credential migration and security review.
- [ ] Emulation and Big Picture, updates, tray and deep links.
- [ ] Audit every historic IPC command and event; functional parity tests and Windows manual end-to-end.
- [ ] Production installer, clean install, upgrade/rollback and release only after verified parity.

Unported calls are not simulated. Some screens may fail or be incomplete in the preview.
The old package.json version was 4.4.3 even at v1.0.76; this branch consistently uses 1.0.77.

## Account milestone
- Native external Hydra login window, restricted to its own window scope; no tokens in the React bridge or SQLite.
- Authenticated request methods and session refresh in Rust; subscription requests check actual profile expiry.
- Account library read snapshot (memory-only, no old profile overwrite or remote write during import).
- Access tokens remain in Rust memory; refresh tokens use an isolated Windows Credential Manager entry. Live account verification, credential persistence on a real Windows profile, and complete sync workflows are still required.
- Release remains gated on parity, not merely success of the startup smoke test.

## Current migration milestones (not release-ready)
- Auth windows handle OAuth popups and report verification errors to the main window. Mock HTTP tests cover callback, refresh and logout; no real user password is used in CI.
- Read-only import of selected legacy LevelDB records into SQLite. The user must close Electron before import; original files are never modified. Downloads, account credentials and account identifiers are intentionally excluded; media and full preferences remain unported.
- Native library reads now honor the old visible/hidden/all collection strings and support game lookup by shop/object ID. This is not full launch or edit parity.
- Release candidate building requires verified IPC channel evidence and completion of the manual/integration gates defined in docs/tauri-release-parity.json. Run node scripts/tauri-parity.mjs --report to inspect remaining work. No preview binaries are uploaded on regular branch pushes.

## Local library and Windows game launch milestone
- Implemented native Windows file/folder selection, local EXE path selection, duplicate checks, custom game creation and rename, local Steam catalogue additions, favorites, pinning, concealed library lookup, manual/reset playtime, and non-destructive removal. Existing renderer IPC names and response shapes are retained.
- Direct launch uses the existing stored executable with literal arguments (no shell), tracks owned child handles and checkpoints locally every 10 seconds, and emits the historic games-running event. Close only stops a game process launched by this instance. Windows tests cover actual child creation, checkpointing and termination; no installed commercial game is required by CI.
- Remote account mutations, Steam-managed / Epic / Ubisoft / emulator launches, cloud synchronization, launch wrappers, other externally started processes, and additional executable tracking are not ported. Cloud-enabled games are refused rather than silently bypassing synchronization. Direct native launch currently supports existing .exe files only; original profiles and files remain intact. Manual Windows dialog and genuine game/account end-to-end testing still required. Release gate remains closed.

## Steam metadata and persistent catalogue milestone
- Historic Steam detail IPC now retrieves the actual Steam app-details response, validates app identity, retains sanitized descriptions, release date, developers, genres, requirements, screenshots and official-host trailer metadata, excluding prices and discounts. Steam catalogue pages persist in SQLite with bounded offline fallback; a background task refreshes the latest-release first page at most once daily while Krysta is running. Additional pages are fetched on demand, not an exhaustive daily full-store dump.
- Public Hydra asset/stat/name operations use the existing native API; cache data is retained on transient errors, Steam supplies real fallback artwork, and imported explicit artwork selections are honored. Hydra account mutations remain separate and unported. No real account or live network acceptance tests are claimed by deterministic fixtures.

Public network probes exercise a known Steam app's metadata and the configured public Hydra assets endpoint separately from offline fixture tests. Normal migration CI reports network failures as diagnostics; a future release-candidate run requires successful probes as well as the parity gate.

### Native news and achievement catalogue

- Historic `krysta:game-news` reads publisher announcements with identity validation, bounded cache, and publisher-provided Polish text when available. Cached patch announcements are available to the home rail. No build detection, pending update badge, update installation, or local ML translation is claimed.
- `getUnlockedAchievements` reads the real Hydra catalogue and authenticated account awards for Steam/Epic, merging only explicit dated unlocks. No local file watching, achievement uploads, combined-platform progress, or screenshot/recording triggers are claimed yet. Remote request failures do not become fabricated locked-account results.

### Native Google Drive and manual save snapshots

- Historic cloud provider/config/selection contracts persist in the native DB. Google Desktop OAuth uses an external browser with PKCE and loopback state validation, a user-selected Desktop OAuth JSON if no configured client exists, and Windows Credential Manager. The connection test verifies actual Drive read/write access and deletes only its own test file.
- Manually select a game-specific save folder, confirm the preview and upload a new SHA-256 verified snapshot with the historic folder/manifest conventions. Read existing legacy and current Google histories and export verified recovery files (including gzip payloads) to a new directory without following remote paths. No previous cloud snapshots are automatically deleted. Hydra save transport, Synology, automatic sync/launch conflict handling and Google media replication remain gated.

### Native Windows media capture (limited migration)

- Private screenshots and silent H.264/HEVC recordings use Windows Graphics Capture only on the foreground window of an owned game process. Keyboard shortcuts, local gallery, and app-scoped image protocol are wired; gamepad, audio, microphone, replay buffer, AV1, trimming, custom paths and automatic cloud upload are still gated. The recording requests the selected maximum height and preserves the source aspect ratio. User-account achievement polling establishes a silent baseline and triggers capture only after newly observed real unlocks, not for historical awards. No actual game capture on user's PC has been verified.

Manual Drive restoration now supports exact local save-folder matches only; it creates a persistent local before-restore safety copy and rolls back replaced files on error. Cross-machine relocated saves must use verified recovery export until mapping parity is implemented.

Optional automatic Google save-only copies of explicitly chosen folders on tracked-game exit are conflict-safe: a changed cloud head must be reconciled manually. Optional prelaunch check blocks conflicting versions rather than silently overwriting. Automatic achievements/media replication remains unimplemented; the enable dialog explicitly discloses this limitation.

### Steam local guest achievement milestone

- Reads Steam's currently active Windows user's own legacy librarycache in guest mode, with bounded reads, reparse-point rejection, explicit unlock flags and dates, identity rechecks, and case-insensitive deduplication. No Steam account credentials or other account files are read; nothing is written to Steam or Hydra. Authenticated Hydra views remain isolated. Guest capture watches valid local snapshots only, establishes a baseline and refuses stale historical unlocks. Steam cache availability/refresh is controlled by Steam; native Steam account linking, direct API sync and uploading achievements to Hydra are still pending.

### Native XInput shortcuts

- Historic multimedia controller bindings are validated and used for screenshots and recording start/stop on Windows XInput controllers, including triggers. Inputs are checked only while an owned game is in the foreground; held buttons do not trigger when focus first enters that game. The original default screenshot combo Back + L3 is preserved. If screenshot and recording both trigger simultaneously, screenshot wins. No physical gamepad acceptance test has been performed; non-XInput controllers, replay, and audio remain unported.

### Read-only Hydra Cloud V2 recovery

- Authenticated Steam/Epic active snapshot listing and export, using the original subscription-protected V2 list, manifest and download-URL contracts. Checks account and game identity, manifest aggregate hash using the historic V1 canonical structure, file identity/count/size/hash, and rechecks the active remote version before publishing a new recovery folder. Download URLs are limited to HTTPS object storage without redirects or authorization forwarding. Media/emulator state metadata and install-path mappings are not migrated here. No cloud snapshot is modified and no game files are overwritten. Real subscription, blob hosts and user account acceptance still require verification. The existing Electron interface is unchanged; the Tauri Hydra option explicitly labels this recovery-only mode.

### Recording process-specific audio

- Optional PCM game audio captured through Windows process loopback only for the verified foreground tracked game PID; audio encoder uses AAC, stereo 44.1 kHz. No system-wide audio or microphone fallback. Bounded buffer, timed against video capture timestamps, with silence for missing frames and explicit errors for activation/fatal read failures. Windows process-loopback support and real game audio/video synchronization require manual acceptance; microphone and replay buffer remain unported.

### Manual Hydra Cloud restoration

- Download and verify the active Hydra V2 snapshot in private temporary staging. The existing game synchronization popup and cloud panel allow explicit selection of a local game save directory, manual restoration after native confirmation, or recovery export. Only a single default variant with one raw save root and already-existing unambiguous relative files (64 MB per file) can be restored. Remote raw paths are displayed as context, never used as filesystem destinations; no file is created or deleted in the game folder. The previously observed local file hashes must still match after confirmation. The active cloud version and account are checked again before the existing rollback-capable restore transaction. Multi-root/account variants, missing files, cloud writes, automatic sync and real subscriber acceptance remain pending. The release gate is unchanged.

### Native Steam installation and local build inspection

- Existing install/uninstall buttons dispatch strictly validated Steam app IDs to the official installed Windows client. Uninstall asks for native confirmation, and no files are removed by Krysta itself. Steam's bounded local VDF library and ACF app manifests are read to verify actual existing installations, executable containment, build ID, update-required bit, and download progress. The original game version view supports manual checks and opening the Steam details page; the official verify-files action requires a matching installation and explicit confirmation. The selected existing EXE can be read and hashed without executing it; the hash is not publisher integrity proof. The native UI explicitly states that automatic monitoring and pre-update backup are not yet available. Steam client acceptance, account import, install watcher/automatic executable linking, managed game launch, download queue orchestration and other platforms remain pending.

### Hydra first snapshot and manual comparison

- The original Hydra Cloud V2 prepare/upload/commit protocol is wired for the first active snapshot only (baseVersion 0). Account and subscription checks run under the authentication lock; a new account cannot inherit an old pending upload. A manually selected dedicated user-profile save directory is encoded using the historic portable custom path convention and default variant identity. Absolute paths, linked folders, obvious account-specific folders, and existing active snapshots are rejected. Staged data, remote response identity, required length and SHA-256 headers, HTTPS object-storage endpoint, and the committed active snapshot are verified. No bearer credentials are sent to object storage. The UI also compares a verified single-root manifest against existing local saves by relative path, file size and checksum without mutating either side. Existing active snapshots are never intentionally overwritten in this milestone; full multi-root/account-variant merge, remote update/deletion, automatic sync and real subscriber acceptance remain pending. Release parity remains gated.

### Hydra replacement and automatic synchronization (pending live account validation)
- Existing single-default-variant Hydra backups can be replaced only against the exact compared snapshot version and hash, with no removal of existing remote file identities. Before replacement, the old verified remote backup is retained locally.
- Opt-in tracked-game after-exit upload and before-launch restore use an account/game/folder-scoped verified baseline; divergence, changed layout, or unknown baseline blocks destructive actions. New backups still require manual initiation. Live authenticated end-to-end testing remains required.
