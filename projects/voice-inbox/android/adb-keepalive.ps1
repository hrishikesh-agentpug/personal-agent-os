#Requires -Version 5.1
<#
  adb keepalive — keeps wireless-adb connected to the phone across port changes.

  Wireless debugging uses an EPHEMERAL port per session (no setting pins it),
  so the keepalive discovers the device over mDNS instead of hardcoding one:
    adb mdns services  ->  parse <ip>:<port> from _adb-tls-connect lines
    adb connect <ip>:<port>
  Once connected it also pins `adb tcpip 5555` so a stable endpoint exists for
  the session — skipped on later ticks (tcpip restarts adbd on the phone).

  Runs on a Task Scheduler schedule (every 5 min + at logon), exits fast when
  a device is already attached. Reach, by situation:
    - tcpip 5555 pinned (until the phone reboots): the phone's Tailscale IP,
      from any network.
    - phone on a Wi-Fi network (as a client): BootReceiver's adb_wifi_enabled
      re-arm + mDNS discovery below re-attach without USB.
    - phone rebooted while it is ITSELF the hotspot: no wireless path exists
      (Android runs wireless debugging only on a Wi-Fi client connection, and
      only USB/shell can re-pin tcpip) - one USB plug-in restores it.

  Create the task (one-time, elevated):
    schtasks /create /tn "PA-ADB-Keepalive" /sc MINUTE /mo 5 `
      /tr "powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"<repo>\projects\voice-inbox\android\adb-keepalive.ps1\"" /f
    schtasks /create /tn "PA-ADB-Keepalive-Logon" /sc ONLOGON /delay 0001:00 `
      /tr "powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"<repo>\projects\voice-inbox\android\adb-keepalive.ps1\"" /f
#>
$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot 'android-sdk.ps1')
try { $adb = Join-Path (Resolve-AndroidSdk) 'platform-tools\adb.exe' } catch { exit 0 }

# Already attached — nothing to do.
$attached = & $adb devices | Select-String -Pattern '^\S+\s+device$'
if ($attached) { exit 0 }

# Tailscale first: once `adb tcpip 5555` is pinned, the phone's tailnet IP
# reaches adbd from ANY network (home Wi-Fi, the phone's own hotspot, mobile
# data) — mDNS below only works when phone and PC share a LAN. The pin itself
# still dies with every reboot; only USB or LAN wireless debugging re-pins it.
# The phone's tailnet name is a private value: set PA_PHONE_TAILNET_NAME (user environment); unset = a warning is printed and this step is skipped.
$phoneTailnetName = $env:PA_PHONE_TAILNET_NAME
$tailscale = Get-Command tailscale -ErrorAction SilentlyContinue
if ($tailscale -and -not $phoneTailnetName) {
  Write-Warning 'PA_PHONE_TAILNET_NAME is not set: skipping the Tailscale reconnect step (mDNS discovery below still runs).'
}
if ($tailscale -and $phoneTailnetName) {
  $tsIp = (& $tailscale.Source ip -4 $phoneTailnetName 2>$null | Select-Object -First 1)
  if ($tsIp -match '^\d{1,3}(\.\d{1,3}){3}$') {
    & $adb connect "$tsIp`:5555" | Out-Null
    $attached = & $adb devices | Select-String -Pattern '^\S+\s+device$'
    if ($attached) { exit 0 }
  }
}

# Discover over mDNS and connect every _adb-tls-connect endpoint found.
& $adb mdns services | Out-Null
Start-Sleep -Seconds 2
$services = & $adb mdns services
$endpoints = @()
foreach ($line in $services) {
  $m = [regex]::Matches($line, '(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}):(\d{1,5})')
  foreach ($hit in $m) { $endpoints += $hit.Value }
}
$endpoints = $endpoints | Sort-Object -Unique
foreach ($ep in $endpoints) {
  & $adb connect $ep | Out-Null
}

$attached = & $adb devices | Select-String -Pattern '^\S+\s+device$'
if (-not $attached) { exit 0 }

# Fresh connection — pin tcpip 5555 for a stable endpoint this session.
foreach ($line in $attached) {
  $serial = ($line.Line -split '\s+')[0]
  if ($serial -notlike '*:5555') {
    & $adb -s $serial tcpip 5555 | Out-Null
    Start-Sleep -Seconds 2
    $ip = ($serial -split ':')[0]
    if ($ip -match '^\d') { & $adb connect "$ip`:5555" | Out-Null }
  }
}
