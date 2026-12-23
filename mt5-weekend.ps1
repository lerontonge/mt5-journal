# Closes the MetaTrader terminals for the weekend and opens the same ones again on Sunday evening.
# Run every 10 minutes by the "MT5 weekend pause" scheduled task (see install-weekend-schedule.bat).
#
#   closes Friday 4:50 PM New York (gold stops at 5:00 PM; Windows handles US daylight saving)
#   opens  Sunday 6:00 PM on this PC's own clock
# Only terminals this script closed are reopened. A terminal you open yourself on a weekend is closed
# once at most, and a terminal you close yourself during the week is left alone.
# A terminal in a folder with "demo" in its name is never touched.

$ErrorActionPreference = 'Stop'
$root   = Split-Path -Parent $MyInvocation.MyCommand.Path
$data   = Join-Path $root 'data'
$marker = Join-Path $data 'mt5-weekend-closed.txt'
$log    = Join-Path $data 'logs\mt5-weekend.log'

function Write-Log([string]$text) {
    New-Item -ItemType Directory -Force -Path (Split-Path $log) | Out-Null
    Add-Content -Path $log -Value ('{0:yyyy-MM-dd HH:mm}  {1}' -f (Get-Date), $text)
}

try {
    $here = Get-Date
    $ny   = [TimeZoneInfo]::ConvertTimeBySystemTimeZoneId([DateTime]::UtcNow, 'Eastern Standard Time')
    $mins = $ny.Hour * 60 + $ny.Minute
    $day  = $ny.DayOfWeek
    $weekend = ($day -eq [DayOfWeek]::Saturday) -or
               ($day -eq [DayOfWeek]::Friday -and $mins -ge (16 * 60 + 50)) -or
               ($here.DayOfWeek -eq [DayOfWeek]::Sunday -and $here.Hour -lt 18) -or
               ($day -eq [DayOfWeek]::Sunday -and $here.DayOfWeek -eq [DayOfWeek]::Saturday)

    $running = @(Get-CimInstance Win32_Process -Filter "name = 'terminal64.exe'" | Where-Object {
        $_.ExecutablePath -and (Split-Path (Split-Path $_.ExecutablePath) -Leaf) -notmatch 'demo' })

    if ($weekend) {
        if ($running.Count -eq 0) { return }
        # Keep trying for the first hour of the weekend in case a terminal was slow to close; after that a
        # terminal that is open was opened by you on purpose, so it is left alone.
        if ((Test-Path $marker) -and ((Get-Date) - (Get-Item $marker).CreationTime).TotalMinutes -gt 60) { return }
        $paths = @($running | ForEach-Object { $_.ExecutablePath })
        if (Test-Path $marker) { $paths += @(Get-Content $marker) }
        New-Item -ItemType Directory -Force -Path $data | Out-Null
        $paths | Where-Object { $_ } | Sort-Object -Unique | Set-Content -Path $marker
        foreach ($item in $running) {
            $process = Get-Process -Id $item.ProcessId -ErrorAction SilentlyContinue
            if ($process) { [void]$process.CloseMainWindow() }   # a normal close, like clicking X
        }
        Write-Log ("Weekend (New York {0:ddd HH:mm}): closed {1}" -f $ny, (($running | ForEach-Object { $_.ExecutablePath }) -join ', '))
    }
    elseif (Test-Path $marker) {
        $open = @($running | ForEach-Object { $_.ExecutablePath.ToLower() })
        foreach ($path in @(Get-Content $marker | Where-Object { $_ })) {
            if (-not (Test-Path $path)) { Write-Log "Sunday opening: $path no longer exists"; continue }
            if ($open -contains $path.ToLower()) { continue }
            Start-Process -FilePath $path -WorkingDirectory (Split-Path $path)
            Write-Log ("Sunday opening (New York {0:ddd HH:mm}): started {1}" -f $ny, $path)
            Start-Sleep -Seconds 5
        }
        Remove-Item -Path $marker -Force
    }
}
catch {
    Write-Log ("Error: " + $_.Exception.Message)
}
