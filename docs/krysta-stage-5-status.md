# Stage 5 — current implementation and release blockers

Approved Hydra Steam/Epic integrations retained. Account configuration guards also cover automatic Steam sync and Epic auth context. Ubisoft local native launch uses its registered URI handler for records with a numeric launcher ID; launch options retain the original executable path flow. Galaxy local catalogue bridge reads purchase/addition and title metadata for GOG, Ubisoft and Rockstar via Windows read-only SQLite. Does not read credentials, verify ownership, sync achievements or claim current account linkage. Reference schema: https://github.com/AB1908/GOG-Galaxy-Export-Script/blob/master/galaxy_library_export.py. Local import does not delete records or replace existing metadata. Windows SQLite linking and live database compatibility are untested.

Remaining blocking requirements: compatible authorized Hydra API and auth endpoints plus Legendary packaging; real Steam/Epic login, library, time, achievements, installs and saves tests; actual direct account authorization and server-side library/achievements for Ubisoft, Rockstar and GOG. The old Electron account implementations are not ported. Full Stage 5 cannot be marked complete. Test code is present but no compilation or test execution authorized. Main/backup unchanged.

## Platform review after performance pass

- Checked configuration gates in Steam/Epic service code and Legendary packaging. These are source checks, not successful login or synchronization tests. Epic/Steam still require authorized compatible endpoints and working account sessions.
- Local metadata imports now share validation, index existing IDs/legacy Ubisoft titles once, and reserve IDs during batch import. Windows registry scan canonicalizes existing executable paths once and refuses duplicate bindings, including empty-string metadata placeholders and legacy provider IDs. Preserves deleted and existing records.
- Added source-level test cases (not run). No account credentials or platform servers accessed, and no new private API/authentication flows introduced. Native Ubisoft/Rockstar/GOG account and achievement synchronization remains unimplemented; local catalogue imports cannot substitute for it. No build or release.

## Achievement watcher follow-up

- Refresh live watched folders immediately on wake signal rather than continuing to use a stale list; ignore stopped games in the live notification path.
- If a parsed file's merge fails, retry with existing exponential backoff; FLT marker detection also honors the retry timer. Pre-search uses checked parsing and schedules retries on failed reads/merges. No achievement unlocks are fabricated.
- Added explicit Polish/English status in local platform settings: lack of imported achievements is not proof a title has none. Native Ubisoft, Rockstar and GOG achievement/catalogue account services still absent; no safe verified provider contract or live account test available. No build/tests run.
