$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$result = @{commitPct=$null; batteryPct=$null; onAC=$null; processes=$null}
try {
    $os = Get-CimInstance Win32_OperatingSystem -Property TotalVisibleMemorySize,FreePhysicalMemory
    $m = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory -Property CommittedBytes,CommitLimit
    if ($os.TotalVisibleMemorySize -ge $os.FreePhysicalMemory -and $m.CommitLimit -gt 0 -and $null -ne $m.CommittedBytes) {
        $result.commitPct = 100.0 * $m.CommittedBytes / $m.CommitLimit
    }
} catch {}
try {
    $battery = Get-CimInstance Win32_Battery -Property EstimatedChargeRemaining,BatteryStatus | Select-Object -First 1
    if ($null -ne $battery) {
        $result.batteryPct = $battery.EstimatedChargeRemaining
        if ($battery.BatteryStatus -in 1,2) { $result.onAC = $battery.BatteryStatus -eq 2 }
    }
} catch {}
try {
    $result.consolePrivateMB = (Get-Process -Id $ConsoleProcessId).PrivateMemorySize64 / 1MB
} catch {}
try {
    $result.processes = @(foreach ($p in Get-Process) {
        try {
            $cpu = $null
            try { $cpu = $p.TotalProcessorTime.TotalSeconds } catch {}
            @{name=$p.ProcessName; privateMB=$p.PrivateMemorySize64 / 1MB; workingSetMB=$p.WorkingSet64 / 1MB; cpuSec=$cpu}
        } catch {}
    })
} catch {}
$result | ConvertTo-Json -Depth 3 -Compress
