# Turns on the weekend schedule: restarts the Trading Journal, which runs mt5-weekend.ps1 every 10 minutes.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path

$journal = @(Get-CimInstance Win32_Process -Filter "name like 'python%'" |
    Where-Object { $_.CommandLine -match '-m\s+app\.(main|worker)' })
Write-Host 'Restarting the Trading Journal...'
$journal | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 2
& wscript.exe (Join-Path $root 'run-hidden.vbs')

Write-Host 'Waiting for its first weekend check (about 40 seconds)...'
Start-Sleep -Seconds 45
$log = Join-Path $root 'data\logs\mt5-weekend.log'
if (Test-Path $log) { Get-Content $log -Tail 3 } else { Write-Host 'Nothing to do right now (no log yet).' }
Write-Host ''
Write-Host 'Done. MetaTrader closes Friday 4:50 PM New York time and reopens Sunday 6:00 PM on this PC''s clock,'
Write-Host 'whenever the Trading Journal is running.'
