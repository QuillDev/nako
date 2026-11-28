# Nako one-line installer for Windows (PowerShell).
$ErrorActionPreference = "Stop"

$RepoUrl = if ($env:NAKO_REPO_URL) { $env:NAKO_REPO_URL } else { "https://github.com/QuillDev/nako.git" }
$Branch = if ($env:NAKO_BRANCH) { $env:NAKO_BRANCH } else { "main" }
$InstallDir = if ($env:NAKO_INSTALL_DIR) { $env:NAKO_INSTALL_DIR } else { Join-Path $HOME ".nako\app" }
$BinDir = if ($env:NAKO_BIN_DIR) { $env:NAKO_BIN_DIR } else { Join-Path $HOME ".local\bin" }

function Say($Message) { Write-Host "nako: $Message" }

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  throw "git is required. Install Git for Windows and try again."
}

function Find-Bun {
  $cmd = Get-Command bun -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $fallback = Join-Path $HOME ".bun\bin\bun.exe"
  if (Test-Path $fallback) { return $fallback }
  return $null
}

$BunBin = Find-Bun
if (-not $BunBin) {
  Say "installing bun..."
  Invoke-RestMethod https://bun.sh/install.ps1 | Invoke-Expression
  $BunBin = Find-Bun
  if (-not $BunBin) { throw "bun installed but could not be located." }
}

$ParentDir = Split-Path -Parent $InstallDir
if ($ParentDir -and -not (Test-Path $ParentDir)) {
  New-Item -ItemType Directory -Path $ParentDir -Force | Out-Null
}

if (Test-Path (Join-Path $InstallDir ".git")) {
  Say "updating $InstallDir..."
  & git -C $InstallDir fetch --depth 1 origin $Branch
  if ($LASTEXITCODE -ne 0) { throw "git fetch failed" }
  & git -C $InstallDir checkout -q $Branch
  if ($LASTEXITCODE -ne 0) { throw "git checkout failed" }
  & git -C $InstallDir merge --ff-only FETCH_HEAD
  if ($LASTEXITCODE -ne 0) { throw "git merge failed" }
} elseif (Test-Path $InstallDir) {
  throw "$InstallDir already exists and is not a git checkout (set NAKO_INSTALL_DIR to install elsewhere)."
} else {
  Say "cloning $RepoUrl into $InstallDir..."
  & git clone --depth 1 --branch $Branch $RepoUrl $InstallDir
  if ($LASTEXITCODE -ne 0) { throw "git clone failed" }
}

Say "installing dependencies..."
Push-Location (Join-Path $InstallDir "agent")
try {
  & $BunBin install --frozen-lockfile --production
  if ($LASTEXITCODE -ne 0) { throw "bun install failed" }
} finally {
  Pop-Location
}

New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
$Entry = Join-Path $InstallDir "agent\bin\nako-bun.ts"

$CmdShim = "@echo off`r`n`"$BunBin`" `"$Entry`" %*`r`n"
Set-Content -Path (Join-Path $BinDir "nako.cmd") -Value $CmdShim -Encoding Ascii

$PsShim = "& `"$BunBin`" `"$Entry`" @args`r`n"
Set-Content -Path (Join-Path $BinDir "nako.ps1") -Value $PsShim -Encoding Utf8

$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
$Parts = if ($UserPath) { $UserPath -split ";" } else { @() }
if (-not ($Parts -contains $BinDir)) {
  $NewPath = if ($UserPath) { "$UserPath;$BinDir" } else { $BinDir }
  [Environment]::SetEnvironmentVariable("Path", $NewPath, "User")
  $env:Path = "$env:Path;$BinDir"
  Say "added $BinDir to your user PATH (open a new terminal if 'nako' isn't found immediately)"
}

Say "installed to $(Join-Path $BinDir 'nako.cmd')"
Say "next: run 'nako auth' to sign in, then 'nako serve'"
