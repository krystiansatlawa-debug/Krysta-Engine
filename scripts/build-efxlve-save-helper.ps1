# Build the original Efxlve v0.1.80 resolver as a separate GPL-3.0 executable.
$ErrorActionPreference = 'Stop'
$root = Join-Path $PSScriptRoot '..'
$helper = Join-Path $root 'third_party/efxlve-save-helper'
$assets = Join-Path $helper 'assets'
New-Item -ItemType Directory -Force $assets | Out-Null
$index = Join-Path $assets 'ludusavi-saves.json.gz'
Invoke-WebRequest -Uri 'https://raw.githubusercontent.com/efxlve/efxlve_launcher/c45ffa78eb931730303c69a50c139767154ab981/src-tauri/assets/ludusavi-saves.json.gz' -OutFile $index
$bytes = [IO.File]::ReadAllBytes($index)
$header = [Text.Encoding]::ASCII.GetBytes("blob $($bytes.Length)`0")
$sha = [Security.Cryptography.SHA1]::Create()
try { $digest = [Convert]::ToHexString($sha.ComputeHash([byte[]]($header + $bytes))).ToLowerInvariant() } finally { $sha.Dispose() }
if ($digest -ne 'dea0b610781414e198c39a520a38f181f2f122fb') { throw 'Efxlve index blob checksum mismatch' }
cargo test --manifest-path (Join-Path $helper 'Cargo.toml')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
cargo build --release --manifest-path (Join-Path $helper 'Cargo.toml')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$out = Join-Path $root 'efxlve-save-helper'
New-Item -ItemType Directory -Force $out | Out-Null
Copy-Item (Join-Path $helper 'target/release/efxlve-save-helper.exe') $out -Force
Copy-Item (Join-Path $helper 'LICENSE') $out -Force
Copy-Item (Join-Path $helper 'README.md') $out -Force
