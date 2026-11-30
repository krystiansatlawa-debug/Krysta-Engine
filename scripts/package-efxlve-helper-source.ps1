# SPDX-License-Identifier: GPL-3.0-only
# Produce the corresponding source of the separately distributed Efxlve helper.
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$helper = Join-Path $root 'third_party/efxlve-save-helper'
$stage = Join-Path $env:RUNNER_TEMP 'efxlve-helper-corresponding-source'
$source = Join-Path $stage 'third_party/efxlve-save-helper'
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
New-Item -ItemType Directory -Force $source, (Join-Path $stage 'scripts') | Out-Null
foreach ($item in @('src','assets','Cargo.toml','Cargo.lock','LICENSE','README.md')) {
  Copy-Item -Recurse -Force (Join-Path $helper $item) $source
}
Copy-Item (Join-Path $PSScriptRoot 'build-efxlve-save-helper.ps1') (Join-Path $stage 'scripts')
Copy-Item $PSCommandPath (Join-Path $stage 'scripts')
Push-Location $source
try {
  cargo vendor --locked vendor | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Unable to vendor helper dependencies' }
  New-Item -ItemType Directory -Force '.cargo' | Out-Null
  @'
[source.crates-io]
replace-with = "vendored-sources"
[source.vendored-sources]
directory = "vendor"
'@ | Set-Content -Encoding utf8 '.cargo/config.toml'
  @'
Efxlve helper corresponding source
Original source: https://github.com/efxlve/efxlve_launcher/tree/v0.1.80
Upstream commit: c45ffa78eb931730303c69a50c139767154ab981
Includes original resolver and registry scanner, embedded index, CLI adapter,
build scripts, lockfile, GPL-3.0 license and dependency sources.
Build on Windows with Rust/Cargo and the MSVC toolchain:
  cd third_party/efxlve-save-helper
  cargo build --release --locked --offline
  cargo test --locked --offline
Dependency notices and license texts are included within vendor.
'@ | Set-Content -Encoding utf8 (Join-Path $stage 'BUILD.txt')
} finally { Pop-Location }
$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Force $dist | Out-Null
$archive = Join-Path $dist 'efxlve-save-helper-0.1.80-corresponding-source.tar.gz'
tar.exe -czf $archive -C $stage .
if ($LASTEXITCODE -ne 0 -or !(Test-Path $archive)) { throw 'Helper source archive failed' }
