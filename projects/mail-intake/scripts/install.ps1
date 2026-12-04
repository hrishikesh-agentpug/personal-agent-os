# Installs the mail intake receiver for the current user: secret key, scheduled
# task (logon + every 5 minutes) and a first run. Safe to run again.
$ErrorActionPreference = 'Stop'

$paHome = if ($env:PA_HOME) { $env:PA_HOME } else { Join-Path $HOME '.pa' }
$intakeDir = Join-Path $paHome 'mail-intake'
New-Item -ItemType Directory -Force -Path $intakeDir | Out-Null

$keyPath = Join-Path $intakeDir 'key'
if (-not (Test-Path -LiteralPath $keyPath)) {
    try {
        # Restrict the empty file first, so the key is never readable by others.
        New-Item -ItemType File -Path $keyPath | Out-Null
        & icacls $keyPath /inheritance:r /grant:r "${env:USERNAME}:F" | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "icacls failed with exit code $LASTEXITCODE" }
        $bytes = New-Object byte[] 32
        $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
        try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
        $hex = -join ($bytes | ForEach-Object { $_.ToString('x2') })
        [System.IO.File]::WriteAllText($keyPath, $hex)
    }
    catch {
        Remove-Item -LiteralPath $keyPath -Force -ErrorAction SilentlyContinue
        throw
    }
    Write-Host "Created a new key at $keyPath"
}
else {
    Write-Host "Keeping the existing key at $keyPath"
}

$taskName = 'PA Mail Intake Receiver'
$vbs = Join-Path $PSScriptRoot 'run-receiver-hidden.vbs'
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$vbs`""
$atLogon = New-ScheduledTaskTrigger -AtLogOn -User $user
# No repetition duration means the trigger repeats indefinitely.
$every5 = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $atLogon, $every5 `
    -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
Write-Host "Registered and started the scheduled task '$taskName'"

if ($env:PA_HOME) {
    Write-Host "Note: PA_HOME is set. The task sees it only if it is a user or machine environment variable."
}

Write-Host @'

Next steps (manual):
1. Publish the receiver, on port 8443 only:
     tailscale funnel --bg --https=8443 http://127.0.0.1:8790
2. At https://script.google.com create a project. Copy in apps-script/Code.gs and
   apps-script/appsscript.json (Project Settings: show the manifest file).
3. Project Settings > Script properties:
     INTAKE_URL = https://<this-pc>.<tailnet>.ts.net:8443   (no trailing slash)
     INTAKE_KEY = the key (print it with scripts\show-key.ps1)
4. Run setup() once and grant the permissions. Run status() to check the result.
'@
