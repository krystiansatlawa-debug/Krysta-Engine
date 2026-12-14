# Krysta Engine 1.0.77 — migration stage 2

Source: Hydra v5.0.1, commit deb8057f9e988438f71918b47236794f2cea7d17.
Previous stable Krysta: v1.0.76, commit 1a8576e467add72f567b37ea3faeaa4a66fadedb.

Native Rust/GPUI source is the baseline. Upstream LICENSE and NOTICE remain intact. Upstream workflow definitions are omitted from this development branch to prevent accidental build, deployment or release; the original Hydra commit preserves them. Restore only reviewed Krysta-specific workflows later.

Windows prerequisites (per upstream development docs): Rust with edition 2024 support, CMake, LLVM, vcpkg FFmpeg 7/8 and dav1d, pkg-config. Review pinned dependencies, sidecars and API configuration before the first authorized build. Do not use upstream signing credentials, distribution endpoints or release buckets for Krysta.

Data: the default legacy data directory is APPDATA/Krysta Launcher, inferred from the old packaged productName; verify on a real installation. HYDRA_ELECTRON_USER_DATA overrides it. The native database defaults to APPDATA/Krysta Engine (HYDRA_USER_DATA overrides it). Close the old app and use a fixture copy for migration testing. Existing native databases take precedence; upstream import copies LevelDB without LOCK and imports supported local storage. Do not modify or delete game save files. Krysta-specific keys, media paths, authentication, and cloud settings still require mapping and testing. Before running any build, audit all other native application paths, updater endpoints, analytics and protocol registration; changing the database path alone does not isolate the whole application.

No build or release authorized at this stage. Main and backup/v1.0.76 remain stable.
