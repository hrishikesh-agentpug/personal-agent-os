# watchdog-stop.ps1 (WD1, 2026-11-11) - the watchdog's tested stop seam.
#
# Why this exists: run-server-hidden.vbs used to force-stop the server pid
# with a bare fire-and-forget `taskkill` (exit code ignored, no death
# verification) and then relaunch run_server.ps1 unconditionally. When the
# kill never landed (or never freed the port), the relaunch was refused by
# run_server.ps1's port precheck ("command line does not match the
# voice-inbox server" - the refusal is CORRECT) and the pair looped once a
# minute forever: observed live 2026-11-11 14:12-14:35Z, ~20 iterations
# against pid 19152 (watchdog.log). This script replaces the bare taskkill
# with Invoke-VoiceInboxStopServer (server-lifecycle.psm1,
# graceful-then-force WITH death and port-free verification, AI-254), plus a
# consecutive-failure counter and a stand-down state. The vbs relaunches
# run_server.ps1 ONLY when this script exits 0.
#
# Exit codes (run-server-hidden.vbs branches on these):
#   0 = stopped, or the pid was already dead (dead is the goal)
#   1 = the stop failed; the next tick may retry
#   2 = standing down (the kill looks impossible); do not relaunch this tick
#
# Failure counter: -CounterPath (default
# <PA_HOME>\voice-inbox\logs\watchdog-stopfail.count) holds the CONSECUTIVE
# failure count. Any success (a verified stop, or finding the pid already
# dead) DELETES it - delete-on-success semantics only, never trimmed on a
# failure path. Parse-tolerant: a missing, empty, or non-integer file reads
# as 0 before the increment.
#
# Stand-down state: <CounterPath>.standdown records server.lock's
# LastWriteTime at the moment the failure ceiling was hit. While that file
# exists the script exits 2 immediately WITHOUT attempting a stop (no kill,
# no log line - bounded noise instead of one line per minute forever). It
# clears itself when server.lock's LastWriteTime changes vs the recorded
# value (i.e. the server relaunched underneath the stuck holder), or when
# watchdog-stop.ps1 -ClearStandDown is passed by hand.
#
# Dot-source import (tests): dot-sourcing this file defines
# Get-WatchdogStopDecision (the pure decision core, unit-tested in
# server-lifecycle.test.ps1) and returns WITHOUT running a live tick.

param(
  [Parameter(Mandatory = $true)][int]$ServerPid,
  [string]$CounterPath = '',
  [string]$LogPath = '',
  [int]$MaxConsecutiveFailures = 3,
  [switch]$ClearStandDown
)

$ErrorActionPreference = 'Stop'

# The pure decision core: every branch of a tick, computed from values only
# (no I/O here). The live tick below applies the returned action to the real
# files; the test suite drives THIS directly, so the counter and stand-down
# semantics stay testable without a stoppable process.
#
# Actions:
#   stand-down-hold   - a stand-down file exists and the lock mtime is
#                       unchanged: exit 2, no stop, no log line.
#   stand-down-clear  - a stand-down file exists but the lock mtime changed:
#                       clear it, log the transition, run the tick normally.
#   success           - pid dead or stop verified: exit 0, reset counter.
#   retry             - stop failed under the ceiling: exit 1, counter kept.
#   stand-down-enter  - stop failed at the ceiling: exit 2, write the
#                       stand-down file, log both lines.
function Get-WatchdogStopDecision {
  param(
    [bool]$StandDownActive = $false,
    $StandDownRecordedLockTime = $null,   # DateTime or $null
    $CurrentLockTime = $null,             # DateTime or $null
    [int]$ServerPid = 0,
    [bool]$PidWasLive = $true,
    [bool]$StopSucceeded = $false,
    [int]$PreviousFailures = 0,
    [int]$MaxConsecutiveFailures = 3,
    [string]$StopMessage = ''
  )

  $effectiveMax = [Math]::Max(1, $MaxConsecutiveFailures)

  if ($StandDownActive) {
    # "Unchanged" means: both times null (no lock at stand-down entry, still
    # no lock) or both present and equal. Anything else - including an
    # unparseable record against an existing lock - reads as "the lock
    # changed", which is the documented clear condition.
    $bothNull = ($null -eq $StandDownRecordedLockTime) -and ($null -eq $CurrentLockTime)
    $bothEqual = ($null -ne $StandDownRecordedLockTime) -and ($null -ne $CurrentLockTime) -and
                 ($StandDownRecordedLockTime -eq $CurrentLockTime)
    if ($bothNull -or $bothEqual) {
      return [pscustomobject]@{ Action = 'stand-down-hold'; ExitCode = 2; LogLine = $null; StandDownLogLine = $null; FailureCount = $PreviousFailures; StandDownFileShouldExist = $true }
    }
    return [pscustomobject]@{ Action = 'stand-down-clear'; ExitCode = 0; LogLine = 'watchdog-stop: server.lock changed - stand-down cleared'; StandDownLogLine = $null; FailureCount = 0; StandDownFileShouldExist = $false }
  }

  if ((-not $PidWasLive) -or $StopSucceeded) {
    return [pscustomobject]@{ Action = 'success'; ExitCode = 0; LogLine = $null; StandDownLogLine = $null; FailureCount = 0; StandDownFileShouldExist = $false }
  }

  $newCount = $PreviousFailures + 1
  $failLine = "watchdog-stop: force-stop failed for pid $ServerPid ($StopMessage) - failure $newCount/$effectiveMax"
  if ($newCount -ge $effectiveMax) {
    return [pscustomobject]@{
      Action = 'stand-down-enter'; ExitCode = 2
      LogLine = $failLine
      StandDownLogLine = "watchdog-stop: $effectiveMax consecutive stop failures - standing down until server.lock changes"
      FailureCount = $newCount; StandDownFileShouldExist = $true
    }
  }
  return [pscustomobject]@{ Action = 'retry'; ExitCode = 1; LogLine = $failLine; StandDownLogLine = $null; FailureCount = $newCount; StandDownFileShouldExist = $false }
}

# Main tick body - skipped when dot-sourced (tests import the pure function
# without running a live stop).
$dotSourced = ($MyInvocation.InvocationName -eq '.') -or ($MyInvocation.Line -match '^\s*\.')
if (-not $dotSourced) {

try {
  Import-Module (Join-Path $PSScriptRoot 'server-lifecycle.psm1') -Force

  $paHome = Get-VoiceInboxPaHome
  if (-not $CounterPath) { $CounterPath = Join-Path $paHome 'voice-inbox\logs\watchdog-stopfail.count' }
  if (-not $LogPath) { $LogPath = Join-Path $paHome 'voice-inbox\logs\watchdog.log' }
  New-Item -ItemType Directory -Force -Path (Split-Path $CounterPath -Parent) | Out-Null
  New-Item -ItemType Directory -Force -Path (Split-Path $LogPath -Parent) | Out-Null
  $lockPath = Join-Path $paHome 'voice-inbox\server.lock'
  $standDownPath = "$CounterPath.standdown"

  function Write-WatchdogStopLog([string]$Message) {
    try { Add-Content -Path $LogPath -Value ("$(Get-Date) $Message") -Encoding utf8 } catch { }
  }

  # Delete-on-success only: the counter is never trimmed on a failure path,
  # so the count is genuinely consecutive.
  function Reset-WatchdogStopCounter {
    try { Remove-Item -Path $CounterPath -Force -ErrorAction SilentlyContinue } catch { }
  }

  # Parse-tolerant: missing, empty, or any non-integer content reads as 0.
  function Read-WatchdogStopCounter {
    if (-not (Test-Path $CounterPath)) { return 0 }
    try {
      $raw = Get-Content $CounterPath -Raw -ErrorAction Stop
      $parsed = 0
      if ([int]::TryParse("$raw".Trim(), [ref]$parsed)) { return $parsed }
    } catch { }
    return 0
  }

  function Get-WatchdogLockTime {
    try {
      if (Test-Path $lockPath) { return (Get-Item $lockPath -ErrorAction Stop).LastWriteTime }
    } catch { }
    return $null
  }

  # Manual clear (-ClearStandDown): remove the stand-down file, then run the
  # tick normally - the operator asked for one stop attempt, not a no-op.
  if ($ClearStandDown -and (Test-Path $standDownPath)) {
    try { Remove-Item -Path $standDownPath -Force -ErrorAction SilentlyContinue } catch { }
    Write-WatchdogStopLog 'watchdog-stop: stand-down cleared manually (-ClearStandDown)'
  }

  # Stand-down gate: while standing down, exit 2 immediately - no kill, no
  # log line (the entry tick already logged two lines; bounded noise is the
  # whole point). A changed lock mtime clears the stand-down and the tick
  # proceeds normally.
  if (Test-Path $standDownPath) {
    $recordedLockTime = $null
    try { $recordedLockTime = [datetime]((Get-Content $standDownPath -Raw -ErrorAction Stop).Trim()) } catch { $recordedLockTime = $null }
    $gateDecision = Get-WatchdogStopDecision -StandDownActive $true `
      -StandDownRecordedLockTime $recordedLockTime -CurrentLockTime (Get-WatchdogLockTime) `
      -ServerPid $ServerPid -PreviousFailures (Read-WatchdogStopCounter) -MaxConsecutiveFailures $MaxConsecutiveFailures
    if ($gateDecision.Action -eq 'stand-down-hold') { exit 2 }
    try { Remove-Item -Path $standDownPath -Force -ErrorAction SilentlyContinue } catch { }
    Write-WatchdogStopLog $gateDecision.LogLine
  }

  # A pid that is not live is the goal state, not a failure.
  $pidWasLive = $null -ne (Get-Process -Id $ServerPid -ErrorAction SilentlyContinue)
  if (-not $pidWasLive) {
    Reset-WatchdogStopCounter
    exit 0
  }

  # The tested primitive (AI-254): graceful-then-force WITH death and
  # port-free verification - never throws, whatever the caller's EAP.
  # -ServerPid is trusted (the vbs names the pid it read from server.lock,
  # the same trust the bare taskkill had); the stop's port check resolves
  # through VOICE_INBOX_PORT / config / 8787 exactly like every other caller.
  $stopResult = Invoke-VoiceInboxStopServer -ServerPid $ServerPid

  $tickDecision = Get-WatchdogStopDecision -ServerPid $ServerPid `
    -PidWasLive $true -StopSucceeded ([bool]$stopResult.Success) `
    -PreviousFailures (Read-WatchdogStopCounter) -MaxConsecutiveFailures $MaxConsecutiveFailures `
    -StopMessage ([string]$stopResult.Message)

  if ($tickDecision.ExitCode -eq 0) {
    Reset-WatchdogStopCounter
    exit 0
  }

  Write-WatchdogStopLog $tickDecision.LogLine
  try { Set-Content -Path $CounterPath -Value "$($tickDecision.FailureCount)" -Encoding ascii -NoNewline } catch { }
  if ($tickDecision.Action -eq 'stand-down-enter') {
    Write-WatchdogStopLog $tickDecision.StandDownLogLine
    # Record the lock's mtime NOW: the stand-down clears when that value
    # changes (the server relaunched underneath the stuck holder).
    $recordedNow = Get-WatchdogLockTime
    try {
      if ($null -ne $recordedNow) {
        Set-Content -Path $standDownPath -Value ($recordedNow.ToString('o')) -Encoding ascii -NoNewline
      } else {
        Set-Content -Path $standDownPath -Value '' -Encoding ascii -NoNewline
      }
    } catch { }
  }
  exit $tickDecision.ExitCode

} catch {
  # The vbs caller only sees the exit code: never hang, never throw
  # unhandled. An unexpected error is a failure (1), never a silent success.
  try { Add-Content -Path $LogPath -Value ("$(Get-Date) watchdog-stop: unexpected error: $($_.Exception.Message)") -Encoding utf8 } catch { }
  exit 1
}

}
