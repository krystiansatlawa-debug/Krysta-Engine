# Krysta Launcher

Krysta is a gaming library and launcher based on the open-source [Hydra Launcher](https://github.com/hydralauncher/hydra). Krysta 5 migrates the former Electron/React application to Rust and GPUI.

## Downloads

- [Krysta releases](https://github.com/krystiansatlawa-debug/Krysta-Engine/releases): published portable Windows builds.
- [Windows test builds](https://github.com/krystiansatlawa-debug/Krysta-Engine/actions/workflows/krysta-ui-windows-test.yml): development packages; use a separate test environment and back up your existing data before testing.

The `main` branch retains the older Electron implementation. The `migration/krysta-ui-windows-test` branch contains the native migration test version. A successful CI build does not guarantee account integration or compatibility with all games.

## Features and migration status

- A unified game library, Steam and Epic integrations, catalogue, executable discovery, controller support and achievement tracking based on Hydra.
- Krysta's manual and opt-in automatic local save backups, with explicit restoration and a retained safety copy.
- Optional Google Drive and HTTPS WebDAV (including compatible Synology NAS) backup uploads; actual account and server compatibility still need runtime verification.
- Steam announcement history and local game update tracking.
- Experimental game-window MP4 recordings and trimming (10 FPS, up to 10 minutes, no audio).
- Experimental Rockstar and Ubisoft achievement account views.

Not all features of Krysta 1.x have been migrated. The previous installation's data, sign-ins, real-game save restoration, recording and update behavior still require Windows testing. The automatic launcher update channel is disabled pending a signed Krysta channel.

See [the migration notes](docs/krysta-hydra-5-migration.md) for historical details and outstanding validation.

## Development

Krysta 5 uses the Rust workspace in `crates/`. See [development documentation](docs/development.md) and the [Windows CI workflow](.github/workflows/krysta-ui-windows-test.yml) for the required toolchain, dependencies, tests and packaging.

### Windows CI build modes

- Push to `migration/krysta-ui-windows-test` for the fully optimized package (`krysta-windows` artifact). The normal release profile, all workspace tests, DLL/package validation and SHA-256 checks remain enabled.
- Push work to a branch matching `test/krysta-quick/**` (created from the migration branch), or select the `quick` workflow-dispatch input where GitHub exposes it, for a faster UI test package. The UI crate uses opt-level 1 and thin LTO is disabled. The workspace tests and package checks still run. Quick builds have a `-quick.zip` suffix and a separate `krysta-windows-quick` artifact name; they must never be published as an official release.
- Both modes use isolated Rust dependency caches, content-addressed workspace compilation via sccache, and cached raw Legendary downloads. The first run populates the caches; subsequent runs can be faster. Check job timings and the cache statistics step to measure the actual benefit.

## Attribution and license

Krysta is derived from [Hydra Launcher](https://github.com/hydralauncher/hydra). Credit for the upstream application and its components belongs to the [Hydra contributors](https://github.com/hydralauncher/hydra/graphs/contributors).

This source tree retains the upstream [license](LICENSE) and [third-party notices](NOTICE). Hydra 5 is licensed under Apache License 2.0 with the Commons Clause; earlier releases may have different licensing terms. See the license and notices for the applicable terms.
