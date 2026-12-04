<#
    Re-register existing PA scheduled tasks to run in the background under the CURRENT Windows account with its stored password; the password is read from stdin, never argv
    Usage: powershell -NoProfile -ExecutionPolicy Bypass -File arm-background-tasks.ps1 -TaskName <name>[,<name>...] [-DryRun]  (password on stdin)
    Family own-account wave 2026-12-01; see plans/2026-12-01-family-own-windows-account/SPEC.md
#>

param(
    [Parameter(Mandatory=$true)][string]$TaskName,
    [switch]$DryRun
)

$names = @($TaskName -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })

if ($names.Count -eq 0) {
    Write-Output "FAILED: no task name given"
    exit 2
}

$account = "$env:COMPUTERNAME\$env:USERNAME"
$sid = ([System.Security.Principal.WindowsIdentity]::GetCurrent()).User.Value

if ($DryRun) {
    foreach ($n in $names) {
        Write-Output "PLAN ${n} account=$account"
    }
    exit 0
}

$pw = [Console]::In.ReadLine()
if ([string]::IsNullOrEmpty($pw)) {
    Write-Output "FAILED: no password on stdin"
    exit 2
}

foreach ($n in $names) {
    try {
        $t = Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue
        if ($t -eq $null) {
            Write-Output "FAILED ${n}: task not found"
            exit 1
        }
        # Owner check
        $uid = $t.Principal.UserId
        $sameAccount = $false
        if ($uid -match '^S-1-') {
            if ($uid -eq $sid) {
                $sameAccount = $true
            }
        } else {
            $namePart = $uid.Substring($uid.LastIndexOf('\') + 1)
            if ($namePart -eq $env:USERNAME) {
                $sameAccount = $true
            }
        }
        if (-not $sameAccount) {
            Write-Output "FAILED ${n}: registered to another account ($uid)"
            exit 1
        }
        # Set the task to run with stored password
        Set-ScheduledTask -TaskName $n -User $account -Password $pw -ErrorAction Stop | Out-Null
        # Verify logon type is Password
        $p = (Get-ScheduledTask -TaskName $n -ErrorAction Stop).Principal
        if ($p.LogonType -ne 'Password') {
            Write-Output "FAILED ${n}: logon type is $($p.LogonType) after arming"
            exit 1
        }
        Write-Output "ARMED ${n} logon=Password runlevel=$($p.RunLevel)"
    } catch {
        Write-Output "FAILED ${n}: $($_.Exception.Message)"
        exit 1
    }
}

exit 0