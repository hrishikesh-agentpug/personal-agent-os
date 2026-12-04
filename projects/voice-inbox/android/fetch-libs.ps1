#Requires -Version 5.1
<#
  Fetches the pinned Java dependencies the no-Gradle APK build needs
  (ws-push wave, 2026-11-04: OkHttp + okio for the NotificationService
  WebSocket) into %LOCALAPPDATA%\vi-android-libs\.

  The cache lives OUTSIDE the repo — no committed jars, no .gitignore edit,
  and it survives build.ps1's `Remove-Item build\` wipe.

  Every jar is pinned by SHA-256 recorded below. The pins were taken on
  2026-11-04 from Maven Central: each jar's SHA-1 was verified against the
  published .jar.sha1 sidecar, then the SHA-256 was computed from those
  verified bytes (Central serves .sha1/.md5 sidecars, not .sha256).
  A present-but-wrong jar is wiped and refetched; a fetched jar that still
  fails the pin aborts the build loudly — never a silent vendor swap.

  Idempotent: jars already present with a valid pin are skipped.
  Prints the library directory as the LAST stdout line; build.ps1 captures it.
#>
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol =
  [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13

$libDir = Join-Path $env:LOCALAPPDATA 'vi-android-libs'
New-Item -ItemType Directory -Force -Path $libDir | Out-Null

$libs = @(
  @{
    Name   = 'okhttp-3.12.13.jar'
    Url    = 'https://repo1.maven.org/maven2/com/squareup/okhttp3/okhttp/3.12.13/okhttp-3.12.13.jar'
    Sha256 = '508234e024ef7e270ab1a6d5b356f5b98e786511239ca986d684fd1e2cf7bc82'
  },
  @{
    Name   = 'okio-1.17.6.jar'
    Url    = 'https://repo1.maven.org/maven2/com/squareup/okio/okio/1.17.6/okio-1.17.6.jar'
    Sha256 = '8e88b055523cc80613dfb844d598740e10ada62f4bd98304cdd140c5854cc3b6'
  }
)

# Pure-.NET SHA-256: Get-FileHash is unreliable on this machine — the user's
# PSModulePath puts pwsh 7's Microsoft.PowerShell.Utility ahead of 5.1's, so
# under Windows PowerShell the cmdlet resolves to nothing (imported module,
# no cmdlets for .NET Framework). ComputeHash has no module dependency.
function Get-Sha256Hex([string]$path) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $fs = [System.IO.File]::OpenRead($path)
    try {
      return ([System.BitConverter]::ToString($sha.ComputeHash($fs)) -replace '-', '').ToLowerInvariant()
    } finally { $fs.Dispose() }
  } finally { $sha.Dispose() }
}

function Assert-PinnedHash([string]$path, [string]$expected) {
  $actual = Get-Sha256Hex $path
  if ($actual -ne $expected.ToLowerInvariant()) {
    throw "fetch-libs: $(Split-Path -Leaf $path) SHA-256 mismatch`n" +
          "  expected $expected`n  actual   $actual`n" +
          "  refusing to build with an unpinned jar"
  }
}

foreach ($lib in $libs) {
  $path = Join-Path $libDir $lib.Name
  if (Test-Path $path) {
    $actual = Get-Sha256Hex $path
    if ($actual -eq $lib.Sha256.ToLowerInvariant()) {
      continue # present and pinned — nothing to do
    }
    Write-Warning "fetch-libs: $($lib.Name) hash mismatch (expected $($lib.Sha256), got $actual) - wiping and refetching"
    Remove-Item -Force $path
  }
  $tmp = "$path.download"
  if (Test-Path $tmp) { Remove-Item -Force $tmp }
  Invoke-WebRequest -Uri $lib.Url -OutFile $tmp -UseBasicParsing
  Assert-PinnedHash $tmp $lib.Sha256
  Move-Item -Force $tmp $path
  Write-Host "fetched $($lib.Name) -> $libDir"
}

$libDir
