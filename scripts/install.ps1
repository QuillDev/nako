# Installs or updates Nako on Windows from a published release. Running it again updates in place.
#   iex (irm https://nako.bot/install.ps1)                                    stable
#   & ([scriptblock]::Create((irm https://nako.bot/install.ps1))) -Nightly    nightly (every merge to develop)
param([switch]$Nightly, [switch]$Stable)
$ErrorActionPreference = "Stop"

function Say($Message) { Write-Host "nako: $Message" }

# The channel comes from the flag, then NAKO_CHANNEL, then the one this machine was installed with.
$Config = Join-Path $HOME ".config\nako"
$EnvFile = Join-Path $Config "gateway.env"
$Channel = $env:NAKO_CHANNEL
if (-not $Channel -and (Test-Path $EnvFile)) {
  $Saved = Select-String -Path $EnvFile -Pattern '^NAKO_CHANNEL=(.+)$' | Select-Object -First 1
  if ($Saved) { $Channel = $Saved.Matches[0].Groups[1].Value }
}
if ($Nightly) { $Channel = "nightly" } elseif ($Stable) { $Channel = "stable" }
if (-not $Channel) { $Channel = "stable" }

$Releases = "https://github.com/QuillDev/nako/releases"
switch ($Channel) {
  "nightly" { $Url = "$Releases/download/nightly/install.sh" }
  "stable" { $Url = "$Releases/latest/download/install.sh" }
  default { throw "unknown channel $Channel (use -Stable or -Nightly)" }
}

foreach ($Tool in "tar", "uv") {
  if (-not (Get-Command $Tool -ErrorAction SilentlyContinue)) { throw "$Tool is required. Install it and try again." }
}
function Find-Bun {
  $Cmd = Get-Command bun -ErrorAction SilentlyContinue
  if ($Cmd) { return $Cmd.Source }
  $Fallback = Join-Path $HOME ".bun\bin\bun.exe"
  if (Test-Path $Fallback) { return $Fallback }
  return $null
}
$Bun = Find-Bun
if (-not $Bun) {
  Say "installing bun..."
  Invoke-RestMethod https://bun.sh/install.ps1 | Invoke-Expression
  $Bun = Find-Bun
  if (-not $Bun) { throw "bun installed but could not be located." }
}

# The release's install.sh names its version, tag and archive checksum.
$Installer = Invoke-RestMethod $Url
function Field($Name) {
  $Match = [regex]::Match($Installer, "(?m)^$Name=(.+)$")
  if (-not $Match.Success) { throw "couldn't read the $Channel release" }
  return $Match.Groups[1].Value.Trim()
}
$Version = Field "version"
$Tag = Field "tag"
$Sha = Field "sha"

$Root = Join-Path $env:LOCALAPPDATA "nako"
$Dest = Join-Path $Root "releases\$Version"
if (Test-Path $Dest) {
  Say "$Version ($Channel) is already installed"
} else {
  Say "installing $Version ($Channel)..."
  $Stage = Join-Path $Root "releases\.install-$([guid]::NewGuid().ToString('N'))"
  New-Item -ItemType Directory -Path (Join-Path $Stage "app") -Force | Out-Null
  try {
    $Archive = Join-Path $Stage "release.tar.gz"
    Invoke-WebRequest "$Releases/download/$Tag/nako-$Version.tar.gz" -OutFile $Archive -UseBasicParsing
    if ((Get-FileHash $Archive -Algorithm SHA256).Hash.ToLower() -ne $Sha) { throw "checksum mismatch for nako-$Version.tar.gz" }
    & tar -xzf $Archive -C (Join-Path $Stage "app")
    if ($LASTEXITCODE -ne 0) { throw "couldn't unpack nako-$Version.tar.gz" }
    Push-Location (Join-Path $Stage "app\agent")
    try {
      & $Bun install --frozen-lockfile --production
      if ($LASTEXITCODE -ne 0) { throw "bun install failed" }
    } finally { Pop-Location }
    Move-Item (Join-Path $Stage "app") $Dest
    # Build the venv at its final path: console entry points contain absolute paths.
    & uv venv --python 3.14 (Join-Path $Dest "portal\.venv")
    if ($LASTEXITCODE -ne 0) { throw "uv venv failed" }
    # Releases before 0.3.10 don't carry the requirements file; they pinned these two.
    $Requirements = Join-Path $Dest "scripts\release\portal-requirements.txt"
    if (-not (Test-Path $Requirements)) { Set-Content -Path $Requirements -Value "aiohttp==3.14.5", "cryptography==50.0.2" -Encoding Ascii }
    $Python = Join-Path $Dest "portal\.venv\Scripts\python.exe"
    if (-not (Test-Path $Python)) { $Python = Join-Path $Dest "portal/.venv/bin/python" }
    & uv pip install --python $Python -r $Requirements
    if ($LASTEXITCODE -ne 0) { throw "uv pip install failed" }
    Set-Content -Path (Join-Path $Dest "VERSION") -Value $Version -Encoding Ascii
  } catch {
    if (Test-Path $Dest) { Remove-Item -Recurse -Force $Dest }
    throw
  } finally {
    Remove-Item -Recurse -Force $Stage -ErrorAction SilentlyContinue
  }
}

New-Item -ItemType Directory -Path $Config -Force | Out-Null
$Lines = @()
if (Test-Path $EnvFile) { $Lines = @(Get-Content $EnvFile | Where-Object { $_ -notmatch '^NAKO_CHANNEL=' }) }
Set-Content -Path $EnvFile -Value ($Lines + "NAKO_CHANNEL=$Channel") -Encoding Ascii

# `current` is a junction, so the CLI always runs the selected release.
$Current = Join-Path $Root "current"
$Old = $null
if (Test-Path $Current) { $Old = (Get-Item $Current).Target | Select-Object -First 1 }
if ($Old -ne $Dest) {
  if (Test-Path $Current) { (Get-Item $Current).Delete() }
  New-Item -ItemType Junction -Path $Current -Target $Dest | Out-Null
}

$BinDir = if ($env:NAKO_BIN_DIR) { $env:NAKO_BIN_DIR } else { Join-Path $HOME ".local\bin" }
New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
$Entry = Join-Path $Current "agent\bin\nako-bun.ts"
Set-Content -Path (Join-Path $BinDir "nako.cmd") -Value "@echo off`r`n`"$Bun`" `"$Entry`" %*" -Encoding Ascii
Set-Content -Path (Join-Path $BinDir "nako.ps1") -Value "& `"$Bun`" `"$Entry`" @args" -Encoding Utf8
$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
$Parts = if ($UserPath) { $UserPath -split ";" } else { @() }
if (-not ($Parts -contains $BinDir)) {
  $NewPath = if ($UserPath) { "$UserPath;$BinDir" } else { $BinDir }
  [Environment]::SetEnvironmentVariable("Path", $NewPath, "User")
  $env:Path = "$env:Path;$BinDir"
  Say "added $BinDir to your user PATH (open a new terminal if 'nako' isn't found)"
}

# Keep the three newest releases for rollback.
Get-ChildItem (Join-Path $Root "releases") -Directory | Where-Object { $_.Name -notlike ".install-*" } |
  Sort-Object LastWriteTime -Descending | Select-Object -Skip 3 |
  Where-Object { $_.FullName -ne $Dest } | ForEach-Object { Remove-Item -Recurse -Force $_.FullName -ErrorAction SilentlyContinue }

if ($Old -and $Old -ne $Dest) {
  Say "updated $(Split-Path $Old -Leaf) -> $Version. restart 'nako serve' to run it; rerun this script to update."
} else {
  Say "installed $Version. run 'nako serve' to start it; rerun this script to update."
}
