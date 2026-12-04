# Test harness for server-lifecycle.psm1 / stop_server.ps1 (AI-254, 2026-09-17).
#
# No Pester on this machine - this is a self-contained assertion script in the
# same spirit ("a PowerShell test script that runs in CI-safe isolation").
# Every fixture is a throwaway Node HTTP listener on an ephemeral port under a
# per-run temp directory named so its command line contains "voice-inbox" and
# "dist/server.js" (Test-IsVoiceInboxServerProcess's own match criteria) -
# never the live server, never a real port.
#
# Usage: powershell -NoProfile -File scripts\server-lifecycle.test.ps1
# Exits 0 when every assertion passes, 1 otherwise (prints a PASS/FAIL line
# per assertion plus a final failure count).

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'server-lifecycle.psm1') -Force

# Repo root (scripts -> voice-inbox -> projects -> root) for git-show fixtures.
$repoRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))

$script:failures = 0
function Assert-True {
  param([bool]$Condition, [string]$Label)
  if ($Condition) { Write-Output "PASS: $Label" } else { Write-Output "FAIL: $Label"; $script:failures++ }
}

$work = Join-Path $env:TEMP ("voice-inbox-lifecycle-test-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path (Join-Path $work 'dist') | Out-Null
$serverJs = Join-Path $work 'dist\server.js'
@'
const http = require("http");
const port = Number(process.argv[2] || 0);
const server = http.createServer((req, res) => { res.end("ok"); });
server.listen(port, "127.0.0.1", () => {
  console.log("LISTENING " + server.address().port);
});
'@ | Set-Content -Path $serverJs -Encoding utf8

$nonMatchingJs = Join-Path $work 'plain.js'
@'
const http = require("http");
const port = Number(process.argv[2] || 0);
const server = http.createServer((req, res) => { res.end("ok"); });
server.listen(port, "127.0.0.1", () => {
  console.log("LISTENING " + server.address().port);
});
'@ | Set-Content -Path $nonMatchingJs -Encoding utf8

# Starts a throwaway node fixture, waits for it to report the port it bound,
# and returns @{ Pid; Port }. Never the live server, never a fixed/shared port.
function Start-Fixture {
  param([string]$ScriptPath)
  $outFile = Join-Path $work ("out-" + [guid]::NewGuid().ToString('N') + '.log')
  $proc = Start-Process -FilePath 'node' -ArgumentList "`"$ScriptPath`" 0" -WindowStyle Hidden -RedirectStandardOutput $outFile -PassThru
  # 25s, not 10s (2026-09-17 deep-recheck): this machine runs many concurrent
  # agent sessions, and even trivial node startups were observed missing a
  # 10s deadline under real contention (68% CPU average, ~48 node processes)
  # while this very pass was running - the same class of finding as the
  # production bind-confirm timeout below.
  $deadline = (Get-Date).AddSeconds(25)
  $port = 0
  while ((Get-Date) -lt $deadline) {
    if (Test-Path $outFile) {
      $content = Get-Content $outFile -Raw -ErrorAction SilentlyContinue
      if ($content -match 'LISTENING (\d+)') { $port = [int]$Matches[1]; break }
    }
    Start-Sleep -Milliseconds 100
  }
  if ($port -eq 0) { throw "fixture $ScriptPath did not report a listening port within 25s" }
  return [pscustomobject]@{ Pid = $proc.Id; Port = $port }
}

# --- (d) BOM-prefixed lock parses ---------------------------------------
$bomLock = Join-Path $work 'bom.lock'
$bomBytes = [byte[]](0xEF, 0xBB, 0xBF) + [System.Text.Encoding]::UTF8.GetBytes('{"pid":4242,"ts":1000}')
[System.IO.File]::WriteAllBytes($bomLock, $bomBytes)
$parsedLock = Read-VoiceInboxServerLock -LockPath $bomLock
Assert-True ($parsedLock -and [int]$parsedLock.pid -eq 4242) "(d) BOM-prefixed server.lock parses"

# --- Get-VoiceInboxPort: env override wins -------------------------------
$prevPortEnv = $env:VOICE_INBOX_PORT
$env:VOICE_INBOX_PORT = '19191'
Assert-True ((Get-VoiceInboxPort) -eq 19191) "Get-VoiceInboxPort: VOICE_INBOX_PORT env wins over the file/default"
if ($null -eq $prevPortEnv) { Remove-Item Env:\VOICE_INBOX_PORT -ErrorAction SilentlyContinue } else { $env:VOICE_INBOX_PORT = $prevPortEnv }

# --- (c) a listener whose command line does NOT match voice-inbox is refused ---
$plainFixture = Start-Fixture $nonMatchingJs
$deadLock = Join-Path $work 'dead-for-c.lock'
Set-Content -Path $deadLock -Value '{"pid":999999,"ts":1}' -Encoding utf8 -NoNewline
$resultC = Invoke-VoiceInboxStopServer -Port $plainFixture.Port -LockPath $deadLock -ExpectedServerJsPath $serverJs
Assert-True (-not $resultC.Success) "(c) refuses a port listener whose command line does not match the voice-inbox server"
Assert-True ((Get-Process -Id $plainFixture.Pid -ErrorAction SilentlyContinue) -ne $null) "(c) the non-matching process is left untouched"
Stop-Process -Id $plainFixture.Pid -Force -ErrorAction SilentlyContinue

# --- (b) dead/stale lock + a real matching listener -> stops it ---------
$matchFixtureB = Start-Fixture $serverJs
$deadLockB = Join-Path $work 'dead-for-b.lock'
Set-Content -Path $deadLockB -Value '{"pid":999998,"ts":1}' -Encoding utf8 -NoNewline
$resultB = Invoke-VoiceInboxStopServer -Port $matchFixtureB.Port -LockPath $deadLockB -ExpectedServerJsPath $serverJs
Assert-True ($resultB.Success) "(b) stale/dead lock falls back to the verified port listener and stops it: $($resultB.Message)"
Assert-True ((Get-VoiceInboxPortListenerPid -Port $matchFixtureB.Port) -eq 0) "(b) port is free after the fallback stop"
Assert-True ((Get-Process -Id $matchFixtureB.Pid -ErrorAction SilentlyContinue) -eq $null) "(b) the matching process is actually gone"

# --- (a) known-bad proof: the ORIGINAL committed script gets stuck -------
# on a failed graceful stop, then (a) the fix escalates past it -----------
$shimDir = Join-Path $work 'shim'
New-Item -ItemType Directory -Force -Path $shimDir | Out-Null
@'
@echo off
echo %* | findstr /I /C:"/F" >nul
if %errorlevel%==0 (
  "%WINDIR%\System32\taskkill.exe" %*
) else (
  echo ERROR: simulated graceful-stop failure (test stub) 1>&2
  exit /b 1
)
'@ | Set-Content -Path (Join-Path $shimDir 'taskkill.cmd') -Encoding ascii
$savedPath = $env:PATH
$env:PATH = "$shimDir;$env:PATH"

# IMPORTANT: this must be the commit BEFORE the AI-254 fix (1928b8d^), not
# HEAD - HEAD already IS the fixed script (it imports server-lifecycle.psm1,
# which does not exist in $work, so testing HEAD here would fail at
# Import-Module before ever reaching the taskkill/EAP logic under test, and
# would report the SAME "still alive" result whether the real bug is present
# or fixed. Verified: this was the actual defect found in review 2026-09-17 -
# the committed version of this test used 'HEAD' and had never actually
# exercised the historical EAP=Stop+taskkill bug.
$originalScript = Join-Path $work 'stop_server.original.ps1'
git -C "$repoRoot" show '1928b8d^:projects/voice-inbox/scripts/stop_server.ps1' |
  Out-File -FilePath $originalScript -Encoding utf8

$badFixture = Start-Fixture $serverJs
$prevEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
$badOut = & powershell.exe -NoProfile -File $originalScript -ServerPid $badFixture.Pid 2>&1
$ErrorActionPreference = $prevEap
Start-Sleep -Milliseconds 500
$badStillAlive = (Get-Process -Id $badFixture.Pid -ErrorAction SilentlyContinue) -ne $null
$badStillListening = (Get-VoiceInboxPortListenerPid -Port $badFixture.Port) -ne 0
$badOutText = ($badOut -join ' | ')
Write-Output "  (known-bad run said: $badOutText)"
Assert-True ($badStillAlive -and $badStillListening) "(known-bad) the ORIGINAL stop_server.ps1 leaves the process running and the port held when the graceful stop fails"
# Guard against the exact failure mode above: the process staying alive must
# be because the graceful-stop escalation never ran (the real historical
# bug), not because the copied script errored out before reaching it for an
# unrelated reason (e.g. a missing dependency). The pre-fix script never
# imports a module, so its only expected output is the graceful-stop attempt
# line; anything about Import-Module or a NativeCommandError means the test
# fixture itself is broken, not that it proved the historical bug.
Assert-True (($badOutText -match 'attempting graceful stop') -and ($badOutText -notmatch 'Import-Module') -and ($badOutText -notmatch 'ModuleNotFound')) "(known-bad) the process stayed alive because the graceful-stop escalation genuinely stalled, not because the test fixture failed to run"
if ($badStillAlive) {
  $env:PATH = $savedPath  # drop the shim so a real /F can clean up the leftover fixture
  Stop-Process -Id $badFixture.Pid -Force -ErrorAction SilentlyContinue
  $env:PATH = "$shimDir;$env:PATH"
}

$goodFixture = Start-Fixture $serverJs
$resultA = Invoke-VoiceInboxStopServer -ServerPid $goodFixture.Pid -Port $goodFixture.Port
Assert-True ($resultA.Success) "(a) the fixed module escalates past a failed graceful stop: $($resultA.Message)"
Assert-True ((Get-VoiceInboxPortListenerPid -Port $goodFixture.Port) -eq 0) "(a) the port is free after the fixed stop"
Assert-True ((Get-Process -Id $goodFixture.Pid -ErrorAction SilentlyContinue) -eq $null) "(a) the process is actually gone"

$env:PATH = $savedPath

# --- (e)/(f)/(known-bad e2e): full run_server.ps1 relaunch, end to end -----
#
# Everything above tests server-lifecycle.psm1's functions directly. Nothing
# committed with the AI-254 fix exercised run_server.ps1 itself - the actual
# script the watchdog invokes, including its port-free precheck AND its own
# post-launch lock-write decision. These three blocks drive the REAL
# run_server.ps1 (not a copy) under full isolation: an ephemeral port via
# VOICE_INBOX_PORT, a per-run PA_HOME, and a throwaway -ProjectDir fixture -
# never the live server (port 8787, left completely alone throughout).

function Get-FreeEphemeralPort {
  $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
  $listener.Start()
  try { return $listener.LocalEndpoint.Port } finally { $listener.Stop() }
}

function Wait-Until {
  param([Parameter(Mandatory)][scriptblock]$Condition, [int]$TimeoutSeconds = 10, [int]$PollMs = 200)
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  do {
    if (& $Condition) { return $true }
    Start-Sleep -Milliseconds $PollMs
  } while ((Get-Date) -lt $deadline)
  return (& $Condition)
}

# Runs run_server.ps1 and returns @{ ExitCode }. Deliberately does NOT use
# `-Wait`, and captures NO stdout/stderr (found live during this recheck,
# 2026-09-17, after THREE different invocation styles all hung on this exact
# scenario): run_server.ps1 launches a DETACHED, long-lived node.exe via
# Start-Process - and:
#   (1) `& powershell.exe ... 2>&1` plumbs the wrapper's streams through an
#       anonymous pipe; the detached node.exe grandchild inherits a handle
#       to that pipe via ordinary CreateProcess handle inheritance, so the
#       pipe never reaches EOF while the new server keeps running.
#   (2) `Start-Process -Wait -RedirectStandardOutput/-Error <file>` hits the
#       SAME inherited-pipe-handle problem even though the redirect target
#       is a file - Windows PowerShell 5.1 still plumbs it through a pipe
#       internally.
#   (3) `Start-Process -Wait` with NO redirection at all STILL hung: -Wait
#       is documented to track the launched process via a Job Object, and
#       blocks until every process ever associated with that job exits -
#       including the detached grandchild, which is the point of this
#       script and never exits on its own.
# All three were confirmed live: the process tree showed the old pid gone
# and a new pid bound to the port (the SUT logic had already succeeded)
# while the wrapper invocation itself sat hung with zero remaining children.
# The only invocation style that returns promptly is polling the SPECIFIC
# wrapper pid's own .HasExited - it queries that one process's exit status
# directly, independent of job objects or any inherited pipe handle. Every
# decision this test needs is already in watchdog.log, so there is no need
# to capture the wrapper's own stdout/stderr at all.
function Invoke-RunServerScript {
  param(
    [Parameter(Mandatory)][string]$ScriptPath,
    [Parameter(Mandatory)][string]$ProjectDir,
    # 160s, not 75s (AI-388, 2026-10-11): run_server.ps1's own worst case grew
    # with its bind-confirm window (45s -> 120s default, env-overridable), so
    # the old 75s budget could no longer cover "window fully elapsed + cleanup".
    [int]$TimeoutSeconds = 160
  )
  $p = Start-Process -FilePath 'powershell.exe' `
    -ArgumentList @('-NoProfile', '-File', "`"$ScriptPath`"", '-ProjectDir', "`"$ProjectDir`"") `
    -WindowStyle Hidden -PassThru
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while (-not $p.HasExited -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 200 }
  if (-not $p.HasExited) { throw "run_server.ps1 wrapper (pid $($p.Id)) did not exit within ${TimeoutSeconds}s" }
  return [pscustomobject]@{ ExitCode = $p.ExitCode }
}

$realRunServer = Join-Path $PSScriptRoot 'run_server.ps1'

# A real, functioning fixture "app" (not a decoy) - reads its port from
# VOICE_INBOX_PORT exactly like run_server.ps1's own resolution, and logs
# every listen/error event (with its own pid) to a shared file so the test
# can tell an "old" instance apart from the "new" one run_server.ps1 spawns.
$e2eWork = Join-Path $work 'e2e'
New-Item -ItemType Directory -Force -Path (Join-Path $e2eWork 'fixtureA\dist') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $e2eWork 'fixtureB\dist') | Out-Null
$fixtureAServerJs = Join-Path $e2eWork 'fixtureA\dist\server.js'
$fixtureBServerJs = Join-Path $e2eWork 'fixtureB\dist\server.js'
@'
const http = require("http");
const fs = require("fs");
const port = Number(process.env.VOICE_INBOX_PORT || 8787);
const eventsLog = process.env.FIXTURE_EVENTS_LOG;
function logEvent(event) {
  if (!eventsLog) return;
  try { fs.appendFileSync(eventsLog, JSON.stringify({ pid: process.pid, port, event, ts: Date.now() }) + "\n"); } catch (e) {}
}
const server = http.createServer((req, res) => { res.end("ok"); });
server.listen(port, "127.0.0.1", () => { logEvent("listening"); });
server.on("error", (err) => { logEvent("error:" + err.code); process.exit(1); });
'@ | Set-Content -Path $fixtureAServerJs -Encoding utf8
Copy-Item -Path $fixtureAServerJs -Destination $fixtureBServerJs -Force

# --- (e) live stale listener -> run_server.ps1 stops it and relaunches -----
$portE = Get-FreeEphemeralPort
$paHomeE = Join-Path $e2eWork 'pa-home-e'
New-Item -ItemType Directory -Force -Path $paHomeE | Out-Null
$eventsLogE = Join-Path $e2eWork 'events-e.log'
$watchdogLogE = Join-Path $paHomeE 'voice-inbox\logs\watchdog.log'

# Start-Process on Windows PowerShell 5.1 has no -Environment parameter (only
# -UseNewEnvironment, which starts a BLANK env) - a spawned child inherits
# the CALLING process's environment by default, so the env vars the fixture
# needs must be set here first.
$env:VOICE_INBOX_PORT = "$portE"
$env:FIXTURE_EVENTS_LOG = $eventsLogE
$oldProc = Start-Process -FilePath 'node' -ArgumentList "`"$fixtureAServerJs`"" -WindowStyle Hidden `
  -RedirectStandardOutput (Join-Path $e2eWork 'old-out.log') -RedirectStandardError (Join-Path $e2eWork 'old-err.log') `
  -PassThru
$oldBound = Wait-Until -TimeoutSeconds 25 -Condition { (Get-VoiceInboxPortListenerPid -Port $portE) -eq $oldProc.Id }
if (-not $oldBound) { throw "(e) setup: stale fixture never bound port $portE" }

$env:PA_HOME = $paHomeE
$resultE = Invoke-RunServerScript -ScriptPath $realRunServer -ProjectDir (Join-Path $e2eWork 'fixtureA')
$runExitE = $resultE.ExitCode

$oldGone = Wait-Until -TimeoutSeconds 25 -Condition { (Get-Process -Id $oldProc.Id -ErrorAction SilentlyContinue) -eq $null }
Assert-True $oldGone "(e) the stale listener pid is gone after run_server.ps1"
$newPidE = Wait-Until -TimeoutSeconds 50 -Condition { (Get-VoiceInboxPortListenerPid -Port $portE) -gt 0 -and (Get-VoiceInboxPortListenerPid -Port $portE) -ne $oldProc.Id }
$newOwnerE = Get-VoiceInboxPortListenerPid -Port $portE
Assert-True ($runExitE -eq 0) "(e) run_server.ps1 exits 0 on a successful relaunch (exit=$runExitE; see watchdog.log for detail)"
Assert-True $newPidE "(e) a NEW process now owns port $portE (was $($oldProc.Id), now $newOwnerE)"
$lockPathE = Join-Path $paHomeE 'voice-inbox\server.lock'
$lockE = if (Test-Path $lockPathE) { Read-VoiceInboxServerLock -LockPath $lockPathE } else { $null }
Assert-True ($lockE -and [int]$lockE.pid -eq $newOwnerE) "(e) server.lock holds the NEW pid ($newOwnerE), not the stale one"
$watchdogTextE = if (Test-Path $watchdogLogE) { Get-Content $watchdogLogE -Raw } else { '' }
Assert-True ($watchdogTextE -match 'stopping it before relaunch') "(e) watchdog.log records the stop-before-relaunch decision"
Assert-True ($watchdogTextE -match 'bound port .* - server.lock written') "(e) watchdog.log records the successful bind"
if ($newOwnerE -gt 0) { Stop-Process -Id $newOwnerE -Force -ErrorAction SilentlyContinue }
if (-not $oldGone) { Stop-Process -Id $oldProc.Id -Force -ErrorAction SilentlyContinue }

# --- (f) unfreeable port (non-matching listener) -> refuse, don't relaunch -
$portF = Get-FreeEphemeralPort
$paHomeF = Join-Path $e2eWork 'pa-home-f'
New-Item -ItemType Directory -Force -Path $paHomeF | Out-Null
$watchdogLogF = Join-Path $paHomeF 'voice-inbox\logs\watchdog.log'

$foreignFixture = Start-Fixture $nonMatchingJs   # note: Start-Fixture passes the port as argv, this fixture reads argv[2]
# Re-bind the foreign fixture onto our target port instead (argv-based, not env-based):
Stop-Process -Id $foreignFixture.Pid -Force -ErrorAction SilentlyContinue
Wait-Until -TimeoutSeconds 5 -Condition { (Get-Process -Id $foreignFixture.Pid -ErrorAction SilentlyContinue) -eq $null } | Out-Null
$foreignOut = Join-Path $e2eWork 'foreign-out.log'
$foreignProc = Start-Process -FilePath 'node' -ArgumentList "`"$nonMatchingJs`" $portF" -WindowStyle Hidden -RedirectStandardOutput $foreignOut -PassThru
$foreignBound = Wait-Until -TimeoutSeconds 25 -Condition { (Get-VoiceInboxPortListenerPid -Port $portF) -eq $foreignProc.Id }
if (-not $foreignBound) { throw "(f) setup: foreign fixture never bound port $portF" }

$env:PA_HOME = $paHomeF
$env:VOICE_INBOX_PORT = "$portF"
Remove-Item Env:\FIXTURE_EVENTS_LOG -ErrorAction SilentlyContinue
$resultF = Invoke-RunServerScript -ScriptPath $realRunServer -ProjectDir (Join-Path $e2eWork 'fixtureB')
$runExitF = $resultF.ExitCode

Assert-True ($runExitF -ne 0) "(f) run_server.ps1 exits non-zero when the port can't be freed"
Assert-True ((Get-VoiceInboxPortListenerPid -Port $portF) -eq $foreignProc.Id) "(f) the foreign listener is untouched (still owns the port)"
$lockPathF = Join-Path $paHomeF 'voice-inbox\server.lock'
$lockLeftDeadF = if (Test-Path $lockPathF) {
  $l = Read-VoiceInboxServerLock -LockPath $lockPathF
  (-not $l) -or (-not (Get-Process -Id ([int]$l.pid) -ErrorAction SilentlyContinue))
} else { $true }
Assert-True $lockLeftDeadF "(f) no server.lock was written pointing at a live-but-wrong or dead pid"
$watchdogTextF = if (Test-Path $watchdogLogF) { Get-Content $watchdogLogF -Raw } else { '' }
Assert-True ($watchdogTextF -match 'refusing to launch') "(f) watchdog.log records the refusal"
Stop-Process -Id $foreignProc.Id -Force -ErrorAction SilentlyContinue

# --- (known-bad e2e): the PRE-FIX run_server.ps1 fails silently -----------
# against the exact same live-stale-listener setup as (e). Proves this new
# e2e test can actually fail: the old script never stops the stale listener,
# launches straight into EADDRINUSE, and leaves the stale pid serving.
$portKB = Get-FreeEphemeralPort
$paHomeKB = Join-Path $e2eWork 'pa-home-kb'
New-Item -ItemType Directory -Force -Path $paHomeKB | Out-Null
$eventsLogKB = Join-Path $e2eWork 'events-kb.log'

$oldScriptKB = Join-Path $e2eWork 'run_server.prefix.ps1'
git -C "$repoRoot" show '1928b8d^:projects/voice-inbox/scripts/run_server.ps1' |
  Out-File -FilePath $oldScriptKB -Encoding utf8

$env:VOICE_INBOX_PORT = "$portKB"
$env:FIXTURE_EVENTS_LOG = $eventsLogKB
$staleProcKB = Start-Process -FilePath 'node' -ArgumentList "`"$fixtureAServerJs`"" -WindowStyle Hidden `
  -RedirectStandardOutput (Join-Path $e2eWork 'kb-old-out.log') -RedirectStandardError (Join-Path $e2eWork 'kb-old-err.log') `
  -PassThru
$staleBoundKB = Wait-Until -TimeoutSeconds 25 -Condition { (Get-VoiceInboxPortListenerPid -Port $portKB) -eq $staleProcKB.Id }
if (-not $staleBoundKB) { throw "(known-bad e2e) setup: stale fixture never bound port $portKB" }

$env:PA_HOME = $paHomeKB
$resultKB = Invoke-RunServerScript -ScriptPath $oldScriptKB -ProjectDir (Join-Path $e2eWork 'fixtureA')
Start-Sleep -Seconds 1   # give the crashing EADDRINUSE relaunch attempt time to fail

$staleStillAliveKB = (Get-Process -Id $staleProcKB.Id -ErrorAction SilentlyContinue) -ne $null
$staleStillOwnsPortKB = (Get-VoiceInboxPortListenerPid -Port $portKB) -eq $staleProcKB.Id
Write-Output "  (known-bad e2e run exit code: $($resultKB.ExitCode))"
Assert-True ($staleStillAliveKB -and $staleStillOwnsPortKB) "(known-bad e2e) the PRE-FIX run_server.ps1 never stops the stale listener - it stays alive and keeps the port"
$eventsTextKB = if (Test-Path $eventsLogKB) { Get-Content $eventsLogKB -Raw } else { '' }
Assert-True ($eventsTextKB -match 'error:EADDRINUSE') "(known-bad e2e) the pre-fix script's own relaunch attempt crashed into EADDRINUSE, exactly as the AI-254 root cause describes"
Stop-Process -Id $staleProcKB.Id -Force -ErrorAction SilentlyContinue

# --- (g) single-flight guard: two concurrent invocations don't race -------
# Added after a REAL collision during this recheck (2026-09-17): a manual
# recovery invocation and the next automatic 1-minute watchdog tick both
# launched a node process for the SAME production port within 15s of each
# other. Fires two run_server.ps1 invocations against the same fresh
# (no-stale-listener) port back-to-back with no wait between them, and
# proves the mutex added in response makes exactly one proceed.
$portG = Get-FreeEphemeralPort
$paHomeG = Join-Path $e2eWork 'pa-home-g'
New-Item -ItemType Directory -Force -Path $paHomeG | Out-Null
$watchdogLogG = Join-Path $paHomeG 'voice-inbox\logs\watchdog.log'

$env:PA_HOME = $paHomeG
$env:VOICE_INBOX_PORT = "$portG"
Remove-Item Env:\FIXTURE_EVENTS_LOG -ErrorAction SilentlyContinue
$g1 = Start-Process -FilePath 'powershell.exe' `
  -ArgumentList @('-NoProfile', '-File', "`"$realRunServer`"", '-ProjectDir', "`"$(Join-Path $e2eWork 'fixtureA')`"") `
  -WindowStyle Hidden -PassThru
$g2 = Start-Process -FilePath 'powershell.exe' `
  -ArgumentList @('-NoProfile', '-File', "`"$realRunServer`"", '-ProjectDir', "`"$(Join-Path $e2eWork 'fixtureA')`"") `
  -WindowStyle Hidden -PassThru

$bothDoneG = Wait-Until -TimeoutSeconds 160 -Condition { $g1.HasExited -and $g2.HasExited }
Assert-True $bothDoneG "(g) setup: both concurrent invocations exited (was 75s, raised with the AI-388 bind window)"

$watchdogTextG = if (Test-Path $watchdogLogG) { Get-Content $watchdogLogG -Raw } else { '' }
$skippedCountG = ([regex]::Matches($watchdogTextG, 'already in flight for this port - skipping this tick')).Count
$boundCountG = ([regex]::Matches($watchdogTextG, 'server\.lock written')).Count
Assert-True ($skippedCountG -eq 1) "(g) exactly one of the two concurrent invocations self-skipped via the mutex (saw $skippedCountG)"
Assert-True ($boundCountG -eq 1) "(g) exactly one of the two concurrent invocations actually bound and wrote the lock (saw $boundCountG)"
$newOwnerG = Get-VoiceInboxPortListenerPid -Port $portG
Assert-True ($newOwnerG -gt 0) "(g) the port ended up owned by exactly one live process"
if ($newOwnerG -gt 0) { Stop-Process -Id $newOwnerG -Force -ErrorAction SilentlyContinue }

# --- (known-bad g): the PRE-MUTEX run_server.ps1 lets both race -----------
# Proves (g) can fail: replays the exact same two-concurrent-invocations
# setup against 2e72502 (this recheck's own pass-1 commit, the last version
# WITHOUT the mutex) and expects to see ZERO "skipping this tick" lines -
# both invocations proceed independently, exactly the collision observed
# live in production.
$portGKB = Get-FreeEphemeralPort
$paHomeGKB = Join-Path $e2eWork 'pa-home-gkb'
New-Item -ItemType Directory -Force -Path $paHomeGKB | Out-Null
$watchdogLogGKB = Join-Path $paHomeGKB 'voice-inbox\logs\watchdog.log'
$preMutexScript = Join-Path $e2eWork 'run_server.premutex.ps1'
git -C "$repoRoot" show '2e72502:projects/voice-inbox/scripts/run_server.ps1' |
  Out-File -FilePath $preMutexScript -Encoding utf8

$env:PA_HOME = $paHomeGKB
$env:VOICE_INBOX_PORT = "$portGKB"
$gkb1 = Start-Process -FilePath 'powershell.exe' `
  -ArgumentList @('-NoProfile', '-File', "`"$preMutexScript`"", '-ProjectDir', "`"$(Join-Path $e2eWork 'fixtureA')`"") `
  -WindowStyle Hidden -PassThru
$gkb2 = Start-Process -FilePath 'powershell.exe' `
  -ArgumentList @('-NoProfile', '-File', "`"$preMutexScript`"", '-ProjectDir', "`"$(Join-Path $e2eWork 'fixtureA')`"") `
  -WindowStyle Hidden -PassThru
$bothDoneGKB = Wait-Until -TimeoutSeconds 160 -Condition { $gkb1.HasExited -and $gkb2.HasExited }
Assert-True $bothDoneGKB "(known-bad g) setup: both pre-mutex invocations exited (was 75s, raised with the AI-388 bind window)"
$watchdogTextGKB = if (Test-Path $watchdogLogGKB) { Get-Content $watchdogLogGKB -Raw } else { '' }
$skippedCountGKB = ([regex]::Matches($watchdogTextGKB, 'skipping this tick')).Count
$watchdogOneLineGKB = $watchdogTextGKB -replace '\r?\n', ' | '
Write-Output "  (known-bad g watchdog.log: $watchdogOneLineGKB)"
Assert-True ($skippedCountGKB -eq 0) "(known-bad g) the PRE-MUTEX script has no single-flight guard - neither invocation skips itself"
$ownerGKB = Get-VoiceInboxPortListenerPid -Port $portGKB
if ($ownerGKB -gt 0) { Stop-Process -Id $ownerGKB -Force -ErrorAction SilentlyContinue }

# --- (h) AI-388: a relaxed, bare-relative launch is adopted now; the -------
# PRE-AI-388 matcher (a substring match on the full canonical server.js ----
# path, unchanged since the AI-254 era) refused it - the 2026-09-29 and ----
# 2026-10-10 "command line does not match the voice-inbox server" class. ---
# The old matcher is quoted INLINE below as the known-bad oracle (the exact
# comparison the old function made), so the red proof stays valid even after
# HEAD moves past the fix - the same technique as the git-show known-bad
# blocks above, without depending on a not-yet-existing pre-fix commit.
$relaxedTree = Join-Path $work 'relaxed-tree'
New-Item -ItemType Directory -Force -Path (Join-Path $relaxedTree 'dist') | Out-Null
Copy-Item -Path $serverJs -Destination (Join-Path $relaxedTree 'dist\server.js') -Force
$relaxedOut = Join-Path $work 'relaxed-out.log'
# The exact incident shape: bare RELATIVE script argument, working directory
# = the tree - the process's command line never contains any absolute path.
$relaxedProc = Start-Process -FilePath 'node' -ArgumentList 'dist/server.js 0' `
  -WorkingDirectory $relaxedTree -WindowStyle Hidden `
  -RedirectStandardOutput $relaxedOut -PassThru
$relaxedPort = 0
$deadlineH = (Get-Date).AddSeconds(25)
while ((Get-Date) -lt $deadlineH -and $relaxedPort -eq 0) {
  $contentH = Get-Content $relaxedOut -Raw -ErrorAction SilentlyContinue
  if ($contentH -match 'LISTENING (\d+)') { $relaxedPort = [int]$Matches[1]; break }
  Start-Sleep -Milliseconds 100
}
if ($relaxedPort -eq 0) { throw "(h) setup: relaxed fixture never reported a listening port" }

$relaxedCmd = (Get-CimInstance Win32_Process -Filter "ProcessId=$($relaxedProc.Id)" -OperationTimeoutSec 15).CommandLine
$oldMatcherSays = $relaxedCmd.Replace('/', '\').ToLowerInvariant().Contains($serverJs.Replace('/', '\').ToLowerInvariant())
Assert-True (-not $oldMatcherSays) "(h) known-bad: the PRE-AI-388 matcher (canonical-path substring) misses the relaxed bare-relative launch (red proof)"
# try/catch, not bare calls: against the PRE-AI-388 module the -Port parameter
# does not exist, and a parameter-binding throw (terminating under EAP=Stop)
# would abort the whole suite instead of recording a clean red assertion.
$hAdopts = $false
try { $hAdopts = [bool](Test-IsVoiceInboxServerProcess -ProcId $relaxedProc.Id -ExpectedServerJsPath $serverJs -Port $relaxedPort) } catch { }
Assert-True $hAdopts "(h) the fixed matcher adopts the relaxed launch (green proof)"
$hRefusesForeignPort = $true
try { $hRefusesForeignPort = -not (Test-IsVoiceInboxServerProcess -ProcId $relaxedProc.Id -ExpectedServerJsPath $serverJs -Port ($relaxedPort + 1)) } catch { }
Assert-True $hRefusesForeignPort "(h) tier 2 still refuses a dist/server.js process that does not own the supplied port"
Assert-True ((Get-Process -Id $relaxedProc.Id -ErrorAction SilentlyContinue) -ne $null) "(h) the matcher itself never touches a process - the fixture is still alive"
Stop-Process -Id $relaxedProc.Id -Force -ErrorAction SilentlyContinue

# --- (i) AI-388: the bind window covers slow binds, and a slow bind is -----
# logged while it is waited on. Live, 2026-10-10 11:18-11:29: ten launches --
# killed at the old 45s window before one bound (~11 min inbox down). The ---
# window is now 120s by default, overridable via VOICE_INBOX_BIND_CONFIRM_- -
# SECONDS (the same env-wins pattern as VOICE_INBOX_PORT), and any wait -----
# past the old 45s mark is logged to watchdog.log. --------------------------
$fixtureDTree = Join-Path $e2eWork 'fixtureD'
New-Item -ItemType Directory -Force -Path (Join-Path $fixtureDTree 'dist') | Out-Null
@'
const http = require("http");
const port = Number(process.env.VOICE_INBOX_PORT || 8787);
const delayMs = Number(process.env.FIXTURE_BIND_DELAY_MS || 0);
const server = http.createServer((req, res) => { res.end("ok"); });
setTimeout(() => {
  server.listen(port, "127.0.0.1", () => {});
}, delayMs);
server.on("error", (err) => { process.exit(1); });
'@ | Set-Content -Path (Join-Path $fixtureDTree 'dist\server.js') -Encoding utf8

# (i-1) mechanism can-fail: a window SHORTER than the actual bind time kills
# the launch exactly the way the 45s window killed the 2026-10-10 launches.
# (Proves the window length is the deciding mechanism - red while the window
# cannot be shortened, green once the override exists.)
$portI1 = Get-FreeEphemeralPort
$paHomeI1 = Join-Path $e2eWork 'pa-home-i1'
New-Item -ItemType Directory -Force -Path $paHomeI1 | Out-Null
$watchdogLogI1 = Join-Path $paHomeI1 'voice-inbox\logs\watchdog.log'
$env:PA_HOME = $paHomeI1
$env:VOICE_INBOX_PORT = "$portI1"
$env:VOICE_INBOX_BIND_CONFIRM_SECONDS = '6'
$env:FIXTURE_BIND_DELAY_MS = '10000'
$resultI1 = Invoke-RunServerScript -ScriptPath $realRunServer -ProjectDir $fixtureDTree -TimeoutSeconds 160
Assert-True ($resultI1.ExitCode -ne 0) "(i-1) run_server.ps1 exits non-zero when the configured bind window is shorter than the actual bind"
$watchdogTextI1 = if (Test-Path $watchdogLogI1) { Get-Content $watchdogLogI1 -Raw } else { '' }
Assert-True ($watchdogTextI1 -match 'did not bind port \d+ within 6s') "(i-1) watchdog.log records the kill at the configured (short) window"
Assert-True ((Get-VoiceInboxPortListenerPid -Port $portI1) -eq 0) "(i-1) the killed launch never took the port"
# Orphan guard: against the PRE-AI-388 script the window is still 45s, so the
# 10s-delayed fixture BINDS inside it and keeps running - never leak it.
$i1Leftover = Get-VoiceInboxPortListenerPid -Port $portI1
if ($i1Leftover -gt 0) { Stop-Process -Id $i1Leftover -Force -ErrorAction SilentlyContinue }
Remove-Item Env:\VOICE_INBOX_BIND_CONFIRM_SECONDS -ErrorAction SilentlyContinue
Remove-Item Env:\FIXTURE_BIND_DELAY_MS -ErrorAction SilentlyContinue

# (i-2) the fix itself: the DEFAULT window (120s, env unset) covers a bind
# slower than the old 45s one - a 47s delay exceeds the window that killed
# ten production launches on 2026-10-10 - and the wait past the old 45s mark
# is logged to watchdog.log before the successful bind.
$portI2 = Get-FreeEphemeralPort
$paHomeI2 = Join-Path $e2eWork 'pa-home-i2'
New-Item -ItemType Directory -Force -Path $paHomeI2 | Out-Null
$watchdogLogI2 = Join-Path $paHomeI2 'voice-inbox\logs\watchdog.log'
$env:PA_HOME = $paHomeI2
$env:VOICE_INBOX_PORT = "$portI2"
$env:FIXTURE_BIND_DELAY_MS = '47000'
$resultI2 = Invoke-RunServerScript -ScriptPath $realRunServer -ProjectDir $fixtureDTree -TimeoutSeconds 160
Assert-True ($resultI2.ExitCode -eq 0) "(i-2) run_server.ps1 exits 0 when the bind lands inside the default window (exit=$($resultI2.ExitCode))"
$watchdogTextI2 = if (Test-Path $watchdogLogI2) { Get-Content $watchdogLogI2 -Raw } else { '' }
Assert-True ($watchdogTextI2 -match 'still has not bound port \d+ after 45s') "(i-2) watchdog.log logs the wait past the old 45s mark"
Assert-True ($watchdogTextI2 -match 'bound port .* - server\.lock written') "(i-2) the 47s bind is adopted and server.lock is written (the old window would have killed it)"
$newOwnerI2 = Get-VoiceInboxPortListenerPid -Port $portI2
$lockPathI2 = Join-Path $paHomeI2 'voice-inbox\server.lock'
$lockI2 = if (Test-Path $lockPathI2) { Read-VoiceInboxServerLock -LockPath $lockPathI2 } else { $null }
Assert-True ($newOwnerI2 -gt 0 -and $lockI2 -and [int]$lockI2.pid -eq $newOwnerI2) "(i-2) server.lock holds the slow-binding pid that actually owns the port"
if ($newOwnerI2 -gt 0) { Stop-Process -Id $newOwnerI2 -Force -ErrorAction SilentlyContinue }
Remove-Item Env:\FIXTURE_BIND_DELAY_MS -ErrorAction SilentlyContinue

Remove-Item Env:\PA_HOME -ErrorAction SilentlyContinue
Remove-Item Env:\VOICE_INBOX_PORT -ErrorAction SilentlyContinue
Remove-Item Env:\FIXTURE_EVENTS_LOG -ErrorAction SilentlyContinue

# --- (j) NO TREE-KILL: the stop must leave worker children alive ---------
# (operator-approved vi-ccef30fbacac, restart-survival WP1, 2026-10-18):
# the /T tree-kill murdered every in-flight lane worker on EVERY server stop
# — the restart-cancels-conversations bug. The parent fixture is a HIDDEN
# NODE process with a spawned ping child — the real topology (node server +
# spawned worker): node has no message pump, so the graceful taskkill never
# lands (the module's own documented behavior) and the /F single-pid kill
# carries the stop. A cmd parent would be a false negative: its graceful
# close takes the console (and the attached child) down with it — observed
# live in this suite's first (j) run.
$parentJs = Join-Path $work 'tree-kill-parent.js'
@'
const { spawn } = require("child_process");
// detached: true — the spawn mode a surviving worker REQUIRES on this
// machine: a non-detached child sits in the parent's job object and dies
// with the parent on ANY termination (verified 2026-10-18: taskkill /F and
// Stop-Process both kill non-detached children; detached ones survive).
// The old /T tree-kill killed even detached children, which is what makes
// this assertion discriminate the /T removal.
const child = spawn("ping", ["-n", "30", "127.0.0.1"], { stdio: "ignore", detached: true });
child.unref();
console.log("CHILD " + child.pid);
setInterval(() => {}, 1000);
'@ | Set-Content -Path $parentJs -Encoding utf8
$parentOut = Join-Path $work ("parent-" + [guid]::NewGuid().ToString('N') + '.log')
$parentProc = Start-Process -FilePath 'node' -ArgumentList "`"$parentJs`"" -WindowStyle Hidden -RedirectStandardOutput $parentOut -PassThru
$childPid = 0
$childDeadline = (Get-Date).AddSeconds(25)
while ((Get-Date) -lt $childDeadline) {
  if (Test-Path $parentOut) {
    $content = Get-Content $parentOut -Raw -ErrorAction SilentlyContinue
    if ($content -match 'CHILD (\d+)') { $childPid = [int]$Matches[1]; break }
  }
  Start-Sleep -Milliseconds 100
}
Assert-True ($childPid -gt 0) "(j) fixture child (ping) spawned by the hidden node parent"
Assert-True ((Get-Process -Id $parentProc.Id -ErrorAction SilentlyContinue) -ne $null) "(j) the node parent is running before the stop"
$stoppedJ = Stop-VoiceInboxProcessTree -ProcId $parentProc.Id
$parentGone = (Get-Process -Id $parentProc.Id -ErrorAction SilentlyContinue) -eq $null
Assert-True ($stoppedJ -and $parentGone) "(j) Stop-VoiceInboxProcessTree stops the named process"
$childAlive = $childPid -gt 0 -and (Get-Process -Id $childPid -ErrorAction SilentlyContinue) -ne $null
Assert-True $childAlive "(j) NO TREE-KILL: the worker-surrogate child SURVIVES the parent's stop (the /T tree-kill killed it)"
if ($childPid -gt 0) { Stop-Process -Id $childPid -Force -ErrorAction SilentlyContinue }

# --- (wd) WD1 2026-11-11: watchdog-stop.ps1, the tested stop seam the ------
# vbs now calls instead of a bare fire-and-forget taskkill. RED FIRST: these
# assertions were run against the pre-WD1 tree (no watchdog-stop.ps1, no
# command-line log in run_server.ps1) and FAILED - the FAIL lines are pasted
# in plans/2026-11-11-vi-watchdog-briefs/WD1-REPORT.md.
$watchdogStopScript = Join-Path $PSScriptRoot 'watchdog-stop.ps1'

# Child invocation helper - the same poll-HasExited shape as
# Invoke-RunServerScript above (never `& powershell 2>&1`: that is the
# inherited-pipe hang class documented there).
function Invoke-WatchdogStopScript {
  param(
    [Parameter(Mandatory)][string]$ScriptPath,
    [Parameter(Mandatory)][int]$TargetPid,
    [Parameter(Mandatory)][string]$CounterPath,
    [Parameter(Mandatory)][string]$LogPath,
    [int]$TimeoutSeconds = 90
  )
  $p = Start-Process -FilePath 'powershell.exe' `
    -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$ScriptPath`"", '-ServerPid', "$TargetPid", '-CounterPath', "`"$CounterPath`"", '-LogPath', "`"$LogPath`"") `
    -WindowStyle Hidden -PassThru
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while (-not $p.HasExited -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 200 }
  if (-not $p.HasExited) { throw "watchdog-stop.ps1 wrapper (pid $($p.Id)) did not exit within ${TimeoutSeconds}s" }
  return [pscustomobject]@{ ExitCode = $p.ExitCode }
}

# (wd-b) dead pid = success: exit 0, counter reset.
$counterWdB = Join-Path $work 'wd-b.count'
$logWdB = Join-Path $work 'wd-b.wdlog'
Set-Content -Path $counterWdB -Value '2' -Encoding ascii -NoNewline
$deadProcWdB = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', 'exit' -WindowStyle Hidden -PassThru
Wait-Until -TimeoutSeconds 15 -Condition { $deadProcWdB.HasExited } | Out-Null
Start-Sleep -Milliseconds 500
if (Get-Process -Id $deadProcWdB.Id -ErrorAction SilentlyContinue) { throw "(wd-b) setup: pid $($deadProcWdB.Id) was reused before the dead-pid test could run - aborting instead of killing a stranger" }
$resultWdB = Invoke-WatchdogStopScript -ScriptPath $watchdogStopScript -TargetPid $deadProcWdB.Id -CounterPath $counterWdB -LogPath $logWdB
Assert-True ($resultWdB.ExitCode -eq 0) "(wd-b) watchdog-stop exits 0 for a dead pid (exit=$($resultWdB.ExitCode))"
Assert-True (-not (Test-Path $counterWdB)) "(wd-b) watchdog-stop resets the failure counter on the dead-pid success path"

# (wd-a) live throwaway listener on an EPHEMERAL port -> the stop succeeds
# via the psm1 primitive, exit 0, counter reset. Never port 8787 / the live
# server: the child resolves the stop's port check through VOICE_INBOX_PORT.
$fixtureWdA = Start-Fixture $serverJs
$counterWdA = Join-Path $work 'wd-a.count'
$logWdA = Join-Path $work 'wd-a.wdlog'
Set-Content -Path $counterWdA -Value '2' -Encoding ascii -NoNewline
$prevPortWdA = $env:VOICE_INBOX_PORT
$env:VOICE_INBOX_PORT = "$($fixtureWdA.Port)"
$resultWdA = Invoke-WatchdogStopScript -ScriptPath $watchdogStopScript -TargetPid $fixtureWdA.Pid -CounterPath $counterWdA -LogPath $logWdA
Assert-True ($resultWdA.ExitCode -eq 0) "(wd-a) watchdog-stop exits 0 after stopping a live throwaway listener (exit=$($resultWdA.ExitCode))"
Assert-True ((Get-Process -Id $fixtureWdA.Pid -ErrorAction SilentlyContinue) -eq $null) "(wd-a) the throwaway listener is actually gone after watchdog-stop"
Assert-True (-not (Test-Path $counterWdA)) "(wd-a) the failure counter is reset after the successful stop"
# Orphan guard: a RED run (script under test missing) leaves the fixture alive - never leak it.
Stop-Process -Id $fixtureWdA.Pid -Force -ErrorAction SilentlyContinue
if ($null -eq $prevPortWdA) { Remove-Item Env:\VOICE_INBOX_PORT -ErrorAction SilentlyContinue } else { $env:VOICE_INBOX_PORT = $prevPortWdA }

# (wd-c) the pure counter/stand-down decision core. watchdog-stop.ps1 gates
# its live tick off when dot-sourced, so importing defines
# Get-WatchdogStopDecision without running a stop.
try { . $watchdogStopScript -ServerPid 0 -CounterPath (Join-Path $work 'wd-import.count') -LogPath (Join-Path $work 'wd-import.wdlog') } catch { }

$decFresh = $null
try { $decFresh = Get-WatchdogStopDecision -ServerPid 4242 -PidWasLive $true -StopSucceeded $false -PreviousFailures 0 -MaxConsecutiveFailures 3 -StopMessage 'simulated stop failure (test)' } catch { }
Assert-True ($decFresh -and $decFresh.Action -eq 'retry' -and $decFresh.ExitCode -eq 1 -and $decFresh.FailureCount -eq 1) "(wd-c) fresh counter + failed stop -> retry (exit 1, failure 1/3)"

$decOne = $null
try { $decOne = Get-WatchdogStopDecision -ServerPid 4242 -PidWasLive $true -StopSucceeded $false -PreviousFailures 1 -MaxConsecutiveFailures 3 -StopMessage 'simulated stop failure (test)' } catch { }
Assert-True ($decOne -and $decOne.Action -eq 'retry' -and $decOne.ExitCode -eq 1 -and $decOne.FailureCount -eq 2) "(wd-c) n-1 failures + failed stop -> retry (exit 1, failure 2/3)"

$decMax = $null
try { $decMax = Get-WatchdogStopDecision -ServerPid 4242 -PidWasLive $true -StopSucceeded $false -PreviousFailures 2 -MaxConsecutiveFailures 3 -StopMessage 'simulated stop failure (test)' } catch { }
Assert-True ($decMax -and $decMax.Action -eq 'stand-down-enter' -and $decMax.ExitCode -eq 2 -and $decMax.FailureCount -eq 3) "(wd-c) n failures + failed stop -> stand down (exit 2, counter at 3/3)"
Assert-True ($decMax -and $decMax.StandDownLogLine -match '3 consecutive stop failures - standing down until server\.lock changes') "(wd-c) the stand-down entry log line names the failure count"

$decDead = $null
try { $decDead = Get-WatchdogStopDecision -ServerPid 4242 -PidWasLive $false -StopSucceeded $false -PreviousFailures 2 -MaxConsecutiveFailures 3 } catch { }
Assert-True ($decDead -and $decDead.ExitCode -eq 0 -and $decDead.FailureCount -eq 0) "(wd-c) dead pid -> success (exit 0) even with prior failures - counter resets"

$decSucc = $null
try { $decSucc = Get-WatchdogStopDecision -ServerPid 4242 -PidWasLive $true -StopSucceeded $true -PreviousFailures 2 -MaxConsecutiveFailures 3 } catch { }
Assert-True ($decSucc -and $decSucc.ExitCode -eq 0 -and $decSucc.FailureCount -eq 0) "(wd-c) successful stop -> exit 0, counter resets"

# Stand-down gate, pure side: an unchanged lock mtime holds (the exit-2
# path); a changed lock mtime clears.
$lockTimeWd = [datetime]'2026-11-11T10:00:00'
$decHold = $null
try { $decHold = Get-WatchdogStopDecision -StandDownActive $true -StandDownRecordedLockTime $lockTimeWd -CurrentLockTime $lockTimeWd -ServerPid 4242 -MaxConsecutiveFailures 3 } catch { }
Assert-True ($decHold -and $decHold.Action -eq 'stand-down-hold' -and $decHold.ExitCode -eq 2) "(wd-c) stand-down file + unchanged lock mtime -> hold (exit 2, no stop attempted)"
$decClear = $null
try { $decClear = Get-WatchdogStopDecision -StandDownActive $true -StandDownRecordedLockTime $lockTimeWd -CurrentLockTime ($lockTimeWd.AddSeconds(90)) -ServerPid 4242 -MaxConsecutiveFailures 3 } catch { }
Assert-True ($decClear -and $decClear.Action -eq 'stand-down-clear') "(wd-c) stand-down file + changed lock mtime -> cleared"

# (wd-c-live) the stand-down gate in the REAL script. The recorded time is
# the REAL server.lock's LastWriteTime (a read-only probe - the live server
# is never touched): unchanged -> the tick holds (exit 2, no stop even for a
# dead pid, stand-down file survives); shifted -> cleared, the tick proceeds
# down the dead-pid success path (exit 0, stand-down and counter reset).
$realLockWd = Join-Path (Get-VoiceInboxPaHome) 'voice-inbox\server.lock'
$realLockTimeWd = $null
try { if (Test-Path $realLockWd) { $realLockTimeWd = (Get-Item $realLockWd).LastWriteTime } } catch { }

$counterWdH = Join-Path $work 'wd-hold.count'
$standDownWdH = "$counterWdH.standdown"
Set-Content -Path $counterWdH -Value '3' -Encoding ascii -NoNewline
if ($null -ne $realLockTimeWd) {
  Set-Content -Path $standDownWdH -Value ($realLockTimeWd.ToString('o')) -Encoding ascii -NoNewline
} else {
  Set-Content -Path $standDownWdH -Value '' -Encoding ascii -NoNewline   # no lock: both times null -> hold
}
$resultWdH = Invoke-WatchdogStopScript -ScriptPath $watchdogStopScript -TargetPid $deadProcWdB.Id -CounterPath $counterWdH -LogPath (Join-Path $work 'wd-hold.wdlog')
Assert-True ($resultWdH.ExitCode -eq 2) "(wd-c-live) stand-down file with an unchanged lock mtime -> exit 2, no stop attempted (exit=$($resultWdH.ExitCode))"
Assert-True (Test-Path $standDownWdH) "(wd-c-live) the stand-down file survives the held tick (delete-on-success semantics only)"

$counterWdC = Join-Path $work 'wd-clear.count'
$standDownWdC = "$counterWdC.standdown"
Set-Content -Path $counterWdC -Value '3' -Encoding ascii -NoNewline
$shiftedWd = if ($null -ne $realLockTimeWd) { $realLockTimeWd.AddSeconds(-30) } else { [datetime]'2020-01-01T00:00:00' }
Set-Content -Path $standDownWdC -Value ($shiftedWd.ToString('o')) -Encoding ascii -NoNewline
$resultWdC = Invoke-WatchdogStopScript -ScriptPath $watchdogStopScript -TargetPid $deadProcWdB.Id -CounterPath $counterWdC -LogPath (Join-Path $work 'wd-clear.wdlog')
Assert-True ($resultWdC.ExitCode -eq 0) "(wd-c-live) stand-down file + changed lock mtime -> cleared, tick proceeds (dead pid -> exit 0; exit=$($resultWdC.ExitCode))"
Assert-True (-not (Test-Path $standDownWdC)) "(wd-c-live) the cleared stand-down file is removed"
Assert-True (-not (Test-Path $counterWdC)) "(wd-c-live) the counter resets on the post-clear success path"

# (wd-d) SOURCE-CHECK (labeled as such per WD1 contract 4d): (f) above
# drives the real run_server.ps1 against a live foreign holder, but proving
# the NEW log line's content is a source-text assertion, not behavioral.
$runServerSrcWd = Get-Content (Join-Path $PSScriptRoot 'run_server.ps1') -Raw
Assert-True ($runServerSrcWd -match 'refusing pid \$listenerPid command line:') "(wd-d) SOURCE-CHECK: run_server.ps1's stranger-refusal branch logs the refused pid's command line"
Assert-True ($runServerSrcWd -match [regex]::Escape('<unavailable>')) "(wd-d) SOURCE-CHECK: an unreadable refused command line logs <unavailable> instead of failing"
Assert-True ($runServerSrcWd -match [regex]::Escape('Substring(0, 300)')) "(wd-d) SOURCE-CHECK: the refused command line is truncated (~300 chars)"

Remove-Item -Recurse -Force -Path $work -ErrorAction SilentlyContinue

Write-Output "--- $script:failures failure(s) ---"
if ($script:failures -gt 0) { exit 1 }
exit 0
