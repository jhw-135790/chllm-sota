param(
    [Parameter(Mandatory = $true)][int]$TargetPid,
    [Parameter(Mandatory = $false)][int]$HostPid = 0
)

# Best-effort graceful stop for a Windows console process tree.  The plugin
# normally lets MiniMax finish its own --timeout; this helper is only for
# explicit cancellation / plugin disposal / the hard-deadline fallback.  It
# delivers CTRL_C_EVENT to the target tree's console so `mcode exec` (or a
# Node-based CLI) can abort, shut down its runtime and release owner leases
# instead of being force-killed by taskkill /F.  Exit codes:
#   0 signal delivered; 2 no usable console; 3 console shared with a foreign
#   process or the host; 4 GenerateConsoleCtrlEvent failed.
$ErrorActionPreference = 'Stop'

Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class ChllmConsoleSignal {
    [DllImport("kernel32.dll", SetLastError=true)] public static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint dwProcessId);
    [DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
    [DllImport("kernel32.dll", SetLastError=true)] public static extern bool GenerateConsoleCtrlEvent(uint dwCtrlEvent, uint dwProcessGroupId);
    [DllImport("kernel32.dll", SetLastError=true)] public static extern uint GetConsoleProcessList(uint[] processList, uint processCount);
}
"@

function Test-TargetTree {
    param([int]$ProcessId)
    if ($ProcessId -eq $TargetPid) { return $true }
    $current = $ProcessId
    for ($i = 0; $i -lt 32; $i++) {
        try {
            $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$current" -ErrorAction SilentlyContinue
        } catch { return $false }
        if (-not $proc) { return $false }
        $parent = [int]$proc.ParentProcessId
        if ($parent -eq $TargetPid) { return $true }
        if ($parent -le 0 -or $parent -eq $current) { return $false }
        $current = $parent
    }
    return $false
}

[ChllmConsoleSignal]::FreeConsole() | Out-Null
$attached = [ChllmConsoleSignal]::AttachConsole([uint32]$TargetPid)
if (-not $attached) {
    $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    Write-Output ("ATTACH_FAIL err=" + $err)
    exit 2
}

$buffer = New-Object uint32[] 128
$count = [ChllmConsoleSignal]::GetConsoleProcessList($buffer, [uint32]$buffer.Length)
$pids = @()
for ($i = 0; $i -lt $count; $i++) { $pids += [int]$buffer[$i] }
Write-Output ("CONSOLE_PIDS=" + ($pids -join ','))

$foreign = @()
foreach ($entry in $pids) {
    if ($entry -eq $PID) { continue }
    if ($HostPid -gt 0 -and $entry -eq $HostPid) { $foreign += $entry; continue }
    if (-not (Test-TargetTree -ProcessId $entry)) { $foreign += $entry }
}
if ($foreign.Count -gt 0) {
    Write-Output ("FOREIGN=" + ($foreign -join ','))
    [ChllmConsoleSignal]::FreeConsole() | Out-Null
    exit 3
}

[ChllmConsoleSignal]::SetConsoleCtrlHandler([IntPtr]::Zero, $true) | Out-Null
$ok = [ChllmConsoleSignal]::GenerateConsoleCtrlEvent(0, 0)
$err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
Write-Output ("SIGNAL=" + $ok + " err=" + $err)
# Give the target's SIGINT handler a moment to flush and detach before this
# helper exits and releases the console.
Start-Sleep -Milliseconds 700
[ChllmConsoleSignal]::FreeConsole() | Out-Null
if ($ok) { exit 0 } else { exit 4 }
