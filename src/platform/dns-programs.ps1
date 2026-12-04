# Reads which program asked Windows for a name. Windows writes event 3006 ("DNS query is
# called for the name ...") to the DNS-Client log with the calling process ID. Reading needs
# no administrator rights; only switching the log on does (see dns-programs.js).
#
# -Status   prints "enabled" or "disabled" and exits.
# (default) prints one line per DNS call: <unix ms>\t<pid>\t<program>\t<name>
#           and runs until the parent process ends or stdin is closed.
param([switch]$Status, [int]$ParentPid = 0)
$ErrorActionPreference = 'Stop'
$log = 'Microsoft-Windows-DNS-Client/Operational'
$config = New-Object System.Diagnostics.Eventing.Reader.EventLogConfiguration($log)
if ($Status) { if ($config.IsEnabled) { 'enabled' } else { 'disabled' }; exit 0 }
if (!$config.IsEnabled) { [Console]::Out.WriteLine('#disabled'); exit 2 }

# Start after the newest existing event: only new calls count.
$last = 0
$newestQuery = New-Object System.Diagnostics.Eventing.Reader.EventLogQuery($log, [System.Diagnostics.Eventing.Reader.PathType]::LogName, '*')
$newestQuery.ReverseDirection = $true
$newest = New-Object System.Diagnostics.Eventing.Reader.EventLogReader($newestQuery)
$event = $newest.ReadEvent()
if ($event) { $last = $event.RecordId; $event.Dispose() }
$newest.Dispose()
$names = @{}
[Console]::Out.WriteLine('#ready')
$epoch = [DateTime]::new(1970, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)
while ($true) {
    if ($ParentPid -and !(Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) { exit 0 }
    $query = New-Object System.Diagnostics.Eventing.Reader.EventLogQuery($log, [System.Diagnostics.Eventing.Reader.PathType]::LogName, "*[System[(EventID=3006) and (EventRecordID>$last)]]")
    $reader = New-Object System.Diagnostics.Eventing.Reader.EventLogReader($query)
    $lines = New-Object System.Text.StringBuilder
    while ($true) {
        $e = $reader.ReadEvent()
        if (!$e) { break }
        $last = [Math]::Max($last, [long]$e.RecordId)
        $id = [int]$e.ProcessId
        $name = [string]$e.Properties[0].Value
        if (!$name -or !$id) { continue }
        # Process names are kept for a minute: IDs get reused after a program ends.
        $known = $names[$id]
        if (!$known -or ((Get-Date) - $known.at).TotalSeconds -gt 60) {
            $program = ''
            try { $program = (Get-Process -Id $id -ErrorAction Stop).ProcessName + '.exe' } catch { $program = '' }
            $known = @{ name = $program; at = Get-Date }; $names[$id] = $known
        }
        $at = [long]($e.TimeCreated.ToUniversalTime() - $epoch).TotalMilliseconds
        [void]$lines.AppendLine("$at`t$id`t$($known.name)`t$name")
        $e.Dispose()
    }
    $reader.Dispose()
    if ($lines.Length) { [Console]::Out.Write($lines.ToString()); [Console]::Out.Flush() }
    if ($names.Count -gt 2000) { $names.Clear() }
    Start-Sleep -Milliseconds 300
}
