# Platform configuration — 1.0.77

Steam and Epic use Hydra's existing authenticated backend. The upstream workflow obtains MAIN_VITE_API_URL and MAIN_VITE_AUTH_URL from repository variables; the previous Krysta .env.example also leaves them blank. Supply authorized compatible HTTPS endpoints via runtime environment or a local untracked .env. Do not copy tokens or guess addresses. Legendary and the corresponding Epic feature flags are required. The settings actions reject missing/insecure configuration. The user must verify real account sign-in, library, achievements, installations and Epic saves on Windows. No external credentials accessed.

Ubisoft/Rockstar/GOG: local Windows registry import plus optional manual JSON import (not account synchronization, and not proof of ownership). Example:

    [{"platform":"gog","id":"123","title":"Example game"}]

Use actual provider identifiers when known. The manual import rejects extra fields, unknown platforms, executable paths and malformed identifiers; existing records are not overwritten. New manual records start uninstalled. The registry scan remains separate. Live authorization for Ubisoft, Rockstar and GOG, and server achievements, remain outstanding: legacy Electron code used private session flows; no supported native client registration or verified service contract is available in this repository. Do not reuse session secrets from the old installation blindly.

Tests are present but not run. No compilation or release requested.
