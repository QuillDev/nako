# Run in the current user's PowerShell, without changing their session preferences.
& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    $base = 'https://github.com/QuillDev/nako/releases/download/blood-windows-nightly'
    $release = (Invoke-RestMethod "$base/latest.json").platforms.'blood-windows-x64'
    if ($release.version -notmatch '^[0-9A-Za-z.-]+$' -or $release.url -cne "$base/nako-$($release.version)-blood-windows-x64.zip") {
        throw 'Invalid Windows release. No changes made.'
    }

    $dir = Join-Path $env:LOCALAPPDATA 'Programs\Nako'
    $exe = Join-Path $dir 'Nako.exe'
    if (Get-Process -Name Nako -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }) {
        throw 'Close Nako and run the command again.'
    }
    $temp = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString()))
    try {
        $zip = Join-Path $temp.FullName 'Nako.zip'
        Invoke-WebRequest -UseBasicParsing -Uri $release.url -OutFile $zip
        if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $release.sha256) {
            throw 'Windows download failed verification. No changes made.'
        }
        Expand-Archive -LiteralPath $zip -DestinationPath $temp.FullName
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
        Move-Item -LiteralPath (Join-Path $temp.FullName 'Nako.exe') -Destination $exe -Force
    } finally {
        Remove-Item -LiteralPath $temp.FullName -Recurse -Force
    }

    $link = Join-Path ([Environment]::GetFolderPath('Programs')) 'Nako.lnk'
    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
    $shortcut.TargetPath = $exe
    $shortcut.Save()
    Start-Process -FilePath $exe
}
