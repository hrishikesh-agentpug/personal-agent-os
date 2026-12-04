# Launch one free stack waterfall detached via WMI (survives the calling session). Prints the bash pid.
# The user sees ONE operator turn: the run's progress posts into the voice task
# the caller names with -LaneTaskId (the voice task id this work belongs to).
# The launcher never mints a turn of its own — the dedicated orchestration turn
# was retired 2026-10-28 (the run is an INTERNAL construct of the operator
# turn, like the global waterfall). The relaunch path (same -Label) reuses the
# recorded id so the same operator turn keeps carrying the work across a
# lane-silence-watchdog relaunch.
#
# This launcher is the PREFERRED entry for a detached run, but no longer the only
# registered one (2026-11-09): lane.sh / lane-v2.sh register THEMSELVES in
# lane-launches.json at start (lane-register.sh). The launcher exports its -Label
# as LANE_LABEL so the runner upserts the SAME key (no duplicate record), and the
# watchdog's relaunch passes -LaneTaskId / -LogDir so a relaunched run keeps its
# operator turn and its status directory; -Resume (also passed by the watchdog for a run that
# died mid-queue) makes the runner skip the briefs it already completed.
param([string]$Briefs,[string]$Queue,[string]$Label,[string]$LaneTaskId='',[string]$ConversationId='',[string]$Summary='',[switch]$PrintCmdOnly,[string]$LogDir=$(Join-Path (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))) 'scratch/urb-logs'),[switch]$Resume)

# Repo root derives from this script's own location (never a hardcoded machine path).
$repoRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))

# The status file the lane writes (LANE_LOG_DIR/lane.status; -LogDir defaults to the
# launcher's usual dir). Recorded at launch time so the
# lane-silence-watchdog maintenance job can tell "launched but wrote zero
# lines" (a dead launch) from "merely slow" — it compares the file's line
# count against the baseline captured below.
$statusFile = "$LogDir/lane.status"

# Baseline line count BEFORE launching, with Get-Content|Measure-Object
# semantics (the same counting the watchdog replicates: 0 for a missing or
# empty file). The lane is healthy only once the file grows past this.
$initialLines = 0
if (Test-Path -LiteralPath $statusFile) {
  $initialLines = [int](Get-Content -LiteralPath $statusFile -ErrorAction SilentlyContinue | Measure-Object).Count
}

# ---------------------------------------------------------------------------
# The turn the run serves. Resolution order:
#   1. explicit -LaneTaskId (the caller already knows the turn)
#   2. the label's existing lane-launches.json record (the RELAUNCH path — the
#      lane-silence-watchdog relaunches with -Briefs/-Queue/-Label only, so the
#      recorded id is what keeps the SAME operator turn carrying the work)
#   3. launch bare (no id): the run is internal, progress goes nowhere, and
#      escalations still reach the operator through the escalation router.
# Nothing is minted (the dedicated orchestration turn was retired 2026-10-28 —
# the run is an internal construct of the operator turn). -ConversationId and
# -Summary are accepted for caller compatibility and ignored.
# ---------------------------------------------------------------------------
$launchesFile = ''
try {
  if ($env:PA_HOME) {
    $launchesFile = Join-Path $env:PA_HOME 'lane-launches.json'
  } else {
    $launchesFile = Join-Path $env:USERPROFILE '.pa\lane-launches.json'
  }
} catch {
  $launchesFile = ''
}

function Get-LaunchesObject {
  param([string]$Path)
  if (-not $Path -or -not (Test-Path -LiteralPath $Path)) { return $null }
  try {
    $raw = Get-Content -LiteralPath $Path -Raw -ErrorAction Stop
    if ($raw -and $raw.Trim().Length -gt 0) {
      $parsed = $raw | ConvertFrom-Json -ErrorAction Stop
      if ($parsed -is [System.Management.Automation.PSCustomObject]) { return $parsed }
    }
  } catch { }
  return $null
}

if (-not $LaneTaskId -and -not $PrintCmdOnly) {
  $reused = $null
  try {
    $prior = Get-LaunchesObject -Path $launchesFile
    if ($prior -and $prior.PSObject.Properties[$Label]) {
      $rec = $prior.PSObject.Properties[$Label].Value
      $rid = $rec.PSObject.Properties['laneTaskId']
      if ($rid -and $rid.Value) { $reused = [string]$rid.Value }
    }
  } catch { }
  if ($reused) {
    $LaneTaskId = $reused
  }
}

$bash = 'D:\Program Files\Git\bin\bash.exe'
$cmd = "export BRIEFS_DIR='$Briefs' LANE_LOG_DIR='$LogDir' LANE_LABEL='$Label'; bash '$repoRoot/pa/scripts/free-stack/lane-v2.sh' '$Queue' > '$LogDir/lane-$Label.out' 2>&1"
if ($LaneTaskId) { $cmd = "export LANE_TASK_ID='$LaneTaskId'; " + $cmd }
# -Resume (the watchdog's relaunch of a run that DIED mid-queue): the runner skips the briefs it already completed.
if ($Resume) { $cmd = "export LANE_RESUME='1'; " + $cmd }
if ($PrintCmdOnly) { $cmd; exit 0 }
$startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine = "`"$bash`" -c `"$cmd`""
  CurrentDirectory = $repoRoot
  ProcessStartupInformation = $startup
}

# Record the launch in <PA_HOME or %USERPROFILE%\.pa>\lane-launches.json,
# keyed by -Label, for the lane-silence-watchdog job (state 'pending' until the
# watchdog sees the status file grow). Best-effort only: a recording failure
# must NEVER break the launch, so it warns on stderr — stdout stays the bare
# pid that callers parse (`pid=$(powershell ... launch-lane.ps1 ...)`).
$launchesFile = ''
try {
  if ($env:PA_HOME) {
    $launchesFile = Join-Path $env:PA_HOME 'lane-launches.json'
  } else {
    $launchesFile = Join-Path $env:USERPROFILE '.pa\lane-launches.json'
  }
  $launchesDir = Split-Path -Parent $launchesFile
  if ($launchesDir -and -not (Test-Path -LiteralPath $launchesDir)) {
    New-Item -ItemType Directory -Path $launchesDir -Force | Out-Null
  }

  # Tolerant read: missing/corrupt/non-object content starts a fresh object.
  $launches = $null
  if (Test-Path -LiteralPath $launchesFile) {
    try {
      $raw = Get-Content -LiteralPath $launchesFile -Raw -ErrorAction Stop
      if ($raw -and $raw.Trim().Length -gt 0) { $launches = $raw | ConvertFrom-Json -ErrorAction Stop }
    } catch {
      $launches = $null
    }
  }
  if ($null -eq $launches -or $launches -isnot [System.Management.Automation.PSCustomObject]) {
    $launches = [pscustomobject]@{}
  }

  $entry = [pscustomobject]@{
    label         = $Label
    briefs        = $Briefs
    queue         = $Queue
    laneTaskId    = $LaneTaskId
    conversationId = $ConversationId
    pid           = [int]$r.ProcessId
    statusFile    = $statusFile
    initialLines  = $initialLines
    launchedAt    = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
    relaunchCount = 0
    state         = 'pending'
  }
  $launches | Add-Member -NotePropertyName $Label -NotePropertyValue $entry -Force

  # WriteAllText (UTF-8, NO BOM) via a temp sibling + move: PowerShell 5.1's
  # `Set-Content -Encoding UTF8` prepends a BOM, which makes the JSON
  # unparseable to the Node reader (it would read the file as corrupt and the
  # record would silently never be seen).
  $json = $launches | ConvertTo-Json -Depth 8
  $tmpFile = "$launchesFile.tmp"
  [System.IO.File]::WriteAllText($tmpFile, $json, (New-Object System.Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $tmpFile -Destination $launchesFile -Force
} catch {
  [Console]::Error.WriteLine("launch-lane: WARNING could not record the launch in '$launchesFile': $($_.Exception.Message)")
}

"$($r.ProcessId)"
