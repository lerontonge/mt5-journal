# Restarts the Trading Journal: stops its Python processes and starts it again, hidden.
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$journal = @(Get-CimInstance Win32_Process -Filter "name like 'python%'" |
    Where-Object { $_.CommandLine -match '-m\s+app\.(main|worker)' })
Write-Host 'Restarting the Trading Journal...'
$journal | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 2
& wscript.exe (Join-Path $root 'run-hidden.vbs')
Write-Host 'Done. The Journal is back in a few seconds at http://127.0.0.1:8765/'
Start-Sleep -Seconds 4
