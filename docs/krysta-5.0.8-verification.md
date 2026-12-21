# Krysta 5.0.8 — Windows candidate

This draft is created only after the Windows workspace tests and full optimized portable package verification have succeeded. It is not a public release.

## Changes
- Library home: Steam announcements, dates, refresh, horizontal game rails and collections.
- Collection-first sidebar, quick library filters, Steam-only catalogue and daily refresh while open.
- Cloud settings: Hydra/Google provider; Google compact per-game sync menu, validated custom save locations, connection and explicit backup check.
- Multimedia settings: Windows local screenshots, post-achievement screenshot and 15-second silent clip, optional recording shortcut.
- Game detail: personal media and news above the store gallery and description.

## Manual acceptance required before publishing
- Compare the home, detail and library layouts against the previous Krysta screenshots at normal and small window sizes.
- Confirm real Steam listings, images, search, collection/source/platform filters and daily refresh in a running launcher.
- Test local screenshot and video shortcuts during an actual Windows game, achievement capture and playback; check focus and privacy.
- Test Google OAuth with a user-supplied Google OAuth client, automatic backup on game close, check, session reconnect, and explicit restore on disposable test saves. Automatic uploads are immutable snapshots; they are not automatic two-way restores.
- Test adding/removing custom save paths (without deleting data), including protected/overlapping path rejection. Review synchronization scope; do not imply full cross-device reconciliation or persistent sign-in.

Only publish after these acceptance checks pass. The previous stable release remains unchanged.
