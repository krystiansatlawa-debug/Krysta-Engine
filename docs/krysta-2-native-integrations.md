# Krysta 2.0 — native integrations and achievements

Base: Hydra v5.0.1 (deb8057f9e988438f71918b47236794f2cea7d17).
Branch: migration/hydra-5.0.1. Stable Krysta 1.x is unchanged.

## Keep upstream implementations

- Steam and Epic Games account integrations and RetroAchievements: retain native Hydra implementations.
- Rockstar native achievement hook: RDR2 (1174180), RDR (2668510), GTA V Legacy (271590), GTA V Enhanced (3240220), GTA IV (12210), Max Payne 3 (204100). Keep upstream game-specific retroactive detection where implemented. Do not equate this with Social Club account syncing.
- GOG: retain UniverseLAN achievement file detection.
- Ubisoft: retain Uplay achievement schema and local-file detection.
- Epic: retain upstream achievement handling including Alan Wake 2.
- Overlay: retain native GPUI overlay, renderer and platform hooks; preserve achievement notifications and souvenir capture.
- Keep upstream anti-cheat, online-session and official store-install restrictions. Do not override them to force hooks into protected games.
- Package both x64 and x86 achievement DLLs and the overlay DLLs using the upstream packaging layout. Migration CI checks compilation and presence of these files; runtime tests remain necessary.

## Platform migration status

- Steam and Epic: upstream native integrations.
- Ubisoft: dedicated sign-in, encrypted native session, legacy migration and explicit refresh; owned library import implemented, real account testing pending.
- GOG: dedicated sign-in, paginated account library import and stable local IDs; website API compatibility and real account testing pending.
- Rockstar: dedicated sign-in, last verified identity, explicit removal of its dedicated browser profile, local import covering 14 known editions. Full purchase entitlement import remains blocked: no verified public owned-library endpoint. Do not treat played games, achievements or registry entries as proof of purchase.
- Library source filters and labels plus a single sequential local scan for all three additional platforms.
- Native achievements and Overlay are unchanged. Preserve the upstream restrictions and do not duplicate the watcher.
- All new features require successful Windows compilation and practical tests before release.

## Validation

Migration workflow runs database and private cloud tests, native achievement tests, UI type-check and Windows native module builds. Passing builds alone do not prove in-game compatibility. Verify notifications, retroactive unlocks, capture and official account synchronization separately before publishing Krysta 2.0.
