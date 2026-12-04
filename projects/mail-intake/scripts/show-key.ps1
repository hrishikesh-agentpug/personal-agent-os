# Prints the mail intake key to stdout. Used only by the operator's assistant
# while configuring the Apps Script.
$ErrorActionPreference = 'Stop'

$paHome = if ($env:PA_HOME) { $env:PA_HOME } else { Join-Path $HOME '.pa' }
$keyPath = Join-Path (Join-Path $paHome 'mail-intake') 'key'
if (-not (Test-Path -LiteralPath $keyPath)) {
    [Console]::Error.WriteLine("No key at $keyPath - run install.ps1 first.")
    exit 1
}
Write-Output (Get-Content -LiteralPath $keyPath -Raw).Trim()
