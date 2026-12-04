#Requires -Version 5.1
<#
  Builds the Voice Inbox wrapper APK (the native notification path) without
  Gradle: aapt2 -> javac -> d8 -> zipalign -> apksigner, driving the Android
  SDK build-tools directly. The result is a signed APK with package id
  com.personalagentos.voiceinbox and the same signing key as earlier builds.
  Since 2.1.0 that package id is a NEW app identity (renamed from the previous
  owner-named id), so a 2.1.0+ build installs BESIDE any installed 2.0.x app
  as a separate app (fresh sign-in on first launch) — it is not an update
  over it.

  versionCode is derived from versionName (MAJOR.MINOR.PATCH -> major*10000 +
  minor*100 + patch) unless -VersionCode is passed, and the build refuses to
  publish a downgrade over an APK already sitting in the output directory.

  Usage:
    powershell -ExecutionPolicy Bypass -File build.ps1 -GatewayUrl https://<gateway-host>/
    powershell ... -File build.ps1 -Sdk <sdk-dir> -VersionName 1.3.0 -GatewayUrl https://<gateway-host>/
    powershell ... -File build.ps1 -SkipTests -GatewayUrl https://<gateway-host>/

  -GatewayUrl is REQUIRED (no default; the sign-in hand-off host baked into
  the APK) and must be https://<host> with no path. -LegacyInboxUrl is the
  optional legacy single-origin home an upgrade adopts from (default empty).
  No deployment value lives in this file.

  SDK resolution: -Sdk, then ANDROID_SDK_ROOT / ANDROID_HOME, then
  local.properties (sdk.dir), then common install paths.
  Signing password: $env:APK_KEYSTORE_PASSWORD, else APK_KEYSTORE_PASSWORD in
  <PA_HOME>/secrets.env (default ~/.pa). The value is never printed.

  Guards (run before anything compiles): the build refuses when android/ has
  uncommitted changes (-AllowDirty overrides), and -MustContain <sha>[,<sha>...]
  refuses unless every named commit (short or full) is an ancestor of HEAD.
  After publishing, VoiceInbox-<ver>.json (commit, dirty, builtAt, gatewayUrl)
  is written beside the built APK under android/build/apk, never into public/.
#>
param(
  [string]$Sdk = '',
  [string]$Keystore = '',
  [string]$KeyAlias = 'voiceinbox',
  [string]$VersionCode = '',
  [string]$VersionName = '1.1.1',
  [Parameter(Mandatory = $true)][string]$GatewayUrl,
  [string]$LegacyInboxUrl = '',
  [string]$OutDir = '',
  [switch]$AllowCleartext,
  [switch]$SkipTests,
  [switch]$AllowDirty,
  [string[]]$MustContain = @()
)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$paHome = if ($env:PA_HOME) { $env:PA_HOME } else { Join-Path $env:USERPROFILE ".pa" }

function Fail([string]$message) { throw "build: $message" }

# Process guards (2026-12-01; package-rename fallout): never build an APK from
# uncommitted android sources, and optionally prove that other machines' newest
# android commits are already in this checkout.
$prevEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue' # PS 5.1: native stderr must not throw before Fail runs
$repoRoot = (& git -C $root rev-parse --show-toplevel 2>$null)
$repoRc = $LASTEXITCODE
$ErrorActionPreference = $prevEap
if ($repoRc -ne 0 -or -not $repoRoot) { Fail "not inside a git checkout - cannot run the dirty-tree/ancestor guards" }
if (-not $AllowDirty) {
  $dirty = @(& git -C $repoRoot status --porcelain -- $root)
  if ($dirty.Count -gt 0) {
    Fail ("refusing to build: the android dir has uncommitted changes (commit them or pass -AllowDirty):`n" + ($dirty -join "`n"))
  }
}
# powershell -File passes "-MustContain a,b" as ONE string "a,b": split commas/whitespace.
$MustContain = @($MustContain | ForEach-Object { "$_" -split '[,\s]+' } | Where-Object { $_ })
if ($PSBoundParameters.ContainsKey('MustContain') -and $MustContain.Count -eq 0) { Fail "-MustContain was given but names no commit" }
$ErrorActionPreference = 'Continue'
foreach ($sha in $MustContain) {
  & git -C $repoRoot merge-base --is-ancestor $sha HEAD 2>$null
  if ($LASTEXITCODE -ne 0) { Fail "refusing to build: required commit $sha is not an ancestor of HEAD (or is unknown) - pull/merge it first" }
}
$ErrorActionPreference = $prevEap

# Contract 13.1: the gateway origin is a required build input and must be a
# bare https host; the legacy origin, when given, must also be https.
$gwUri = $null
try { $gwUri = [Uri]$GatewayUrl } catch { }
if ($null -eq $gwUri -or $gwUri.Scheme -ne 'https' -or -not $gwUri.Host `
      -or ($gwUri.AbsolutePath -ne '/' -and $gwUri.AbsolutePath -ne '')) {
  Fail "-GatewayUrl must be https://<host> with no path"
}
if ($LegacyInboxUrl -and $LegacyInboxUrl -notlike 'https://*') {
  Fail "-LegacyInboxUrl must be empty or https"
}

# versionCode comes from versionName unless the caller pins one. The historical
# ladder (1.2.4=10, 1.2.5=11) predates this rule; 1.3.0 -> 10300 clears it, and
# an Android install of anything lower is refused as a downgrade.
if (-not $VersionCode) {
  $vn = [regex]::Match($VersionName, '^(\d+)\.(\d+)\.(\d+)$')
  if (-not $vn.Success) {
    Fail "cannot derive versionCode: -VersionName '$VersionName' is not MAJOR.MINOR.PATCH - pass -VersionCode explicitly"
  }
  $VersionCode = [string]([int]$vn.Groups[1].Value * 10000 + [int]$vn.Groups[2].Value * 100 + [int]$vn.Groups[3].Value)
}

function Find-JavaTool([string]$name) {
  $candidates = @()
  if ($env:JAVA_HOME) { $candidates += (Join-Path $env:JAVA_HOME "bin\$name.exe") }
  $candidates += @(Get-ChildItem "D:\Program Files\Eclipse Adoptium\jdk-*\bin\$name.exe" -ErrorAction SilentlyContinue |
      Sort-Object FullName -Descending | ForEach-Object FullName)
  $candidates += @(Get-ChildItem "C:\Program Files\*\jdk*\bin\$name.exe" -ErrorAction SilentlyContinue | ForEach-Object FullName)
  $cmd = Get-Command "$name" -ErrorAction SilentlyContinue
  if ($cmd) { $candidates += $cmd.Source }
  foreach ($c in $candidates) { if ($c -and (Test-Path $c)) { return $c } }
  Fail "could not find $name - set JAVA_HOME or put a JDK on PATH"
}

. (Join-Path $PSScriptRoot 'android-sdk.ps1')
function Resolve-AndroidSdkOrNull { try { Resolve-AndroidSdk } catch { $null } }
function Resolve-Sdk([string]$explicit) {
  $candidates = @()
  if ($explicit) { $candidates += $explicit }
  if ($env:ANDROID_SDK_ROOT) { $candidates += $env:ANDROID_SDK_ROOT }
  if ($env:ANDROID_HOME) { $candidates += $env:ANDROID_HOME }
  $localProps = Join-Path $root 'local.properties'
  if (Test-Path $localProps) {
    $line = Select-String -Path $localProps -Pattern '^sdk\.dir=' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($line) {
      $dir = $line.Line.Substring('sdk.dir='.Length).Trim() -replace '\\\\', '\' -replace '\\:', ':'
      $candidates += $dir
    }
  }
  $candidates += (Resolve-AndroidSdkOrNull)
  # A build SDK needs build-tools + platforms, not platform-tools: keep the old
  # %LOCALAPPDATA% fallback even when adb.exe is absent.
  if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA 'Android\Sdk') }
  foreach ($c in $candidates) {
    if (-not $c) { continue }
    if ((Test-Path (Join-Path $c 'build-tools')) -and (Test-Path (Join-Path $c 'platforms'))) { return (Resolve-Path $c).Path }
  }
  Fail "no Android SDK found - pass -Sdk <path> or set ANDROID_SDK_ROOT"
}

function Resolve-BuildTools([string]$sdk) {
  $dirs = @(Get-ChildItem (Join-Path $sdk 'build-tools') -Directory | Sort-Object Name -Descending)
  foreach ($d in $dirs) {
    if (Test-Path (Join-Path $d.FullName 'aapt2.exe')) { return $d.FullName }
  }
  Fail "no build-tools with aapt2.exe under $sdk"
}

function Resolve-PlatformJar([string]$sdk) {
  $preferred = @('android-36', 'android-35', 'android-34')
  foreach ($p in $preferred) {
    $jar = Join-Path $sdk "platforms\$p\android.jar"
    if (Test-Path $jar) { return $jar }
  }
  $dirs = @(Get-ChildItem (Join-Path $sdk 'platforms') -Directory | Sort-Object Name -Descending)
  foreach ($d in $dirs) {
    $jar = Join-Path $d.FullName 'android.jar'
    if (Test-Path $jar) { return $jar }
  }
  Fail "no android.jar under $sdk\platforms - install a platform with sdkmanager"
}

# Pure-.NET SHA-256 (same reason as fetch-libs.ps1: Get-FileHash can resolve
# to a pwsh-7 module that ships no cmdlets to Windows PowerShell 5.1).
function Get-BuildSha256Hex([string]$path) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $fs = [System.IO.File]::OpenRead($path)
    try {
      return ([System.BitConverter]::ToString($sha.ComputeHash($fs)) -replace '-', '')
    } finally { $fs.Dispose() }
  } finally { $sha.Dispose() }
}

function Resolve-KeystorePassword() {
  if ($env:APK_KEYSTORE_PASSWORD) { return $env:APK_KEYSTORE_PASSWORD }
  $secrets = Join-Path $paHome 'secrets.env'
  if (Test-Path $secrets) {
    $line = Select-String -Path $secrets -Pattern '^APK_KEYSTORE_PASSWORD=' | Select-Object -First 1
    if ($line) { return $line.Line.Substring('APK_KEYSTORE_PASSWORD='.Length).Trim() }
  }
  Fail "no keystore password - set APK_KEYSTORE_PASSWORD or add it to $secrets"
}

# Reads package name + versionCode off an APK with aapt2. Returns $null when the
# file is not a readable APK, so callers can warn and skip it.
function Read-ApkBadging([string]$apkPath) {
  $lines = @(& (Join-Path $bt 'aapt2.exe') dump badging $apkPath 2>$null)
  if ($LASTEXITCODE -ne 0 -or $lines.Count -eq 0) { return $null }
  $pkgLine = @($lines | Where-Object { $_ -match '^package:' }) | Select-Object -First 1
  if (-not $pkgLine) { return $null }
  $nameMatch = [regex]::Match($pkgLine, "name='([^']*)'")
  $codeMatch = [regex]::Match($pkgLine, "versionCode='(\d+)'")
  if (-not ($nameMatch.Success -and $codeMatch.Success)) { return $null }
  [pscustomobject]@{
    Package     = $nameMatch.Groups[1].Value
    VersionCode = [int]$codeMatch.Groups[1].Value
  }
}

if (-not $SkipTests) {
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'test.ps1')
  if ($LASTEXITCODE -ne 0) { Fail "planner tests failed" }
}

$sdk = Resolve-Sdk $Sdk
$bt = Resolve-BuildTools $sdk
$androidJar = Resolve-PlatformJar $sdk
$javac = Find-JavaTool 'javac'
$jarTool = Find-JavaTool 'jar'
if (-not $Keystore) { $Keystore = Join-Path $paHome 'voice-inbox\apk\voice-inbox-release.keystore' }
if (-not (Test-Path $Keystore)) { Fail "keystore not found: $Keystore" }
if (-not $OutDir) { $OutDir = Join-Path $root '..\public\download' }
$password = Resolve-KeystorePassword

# The WS client needs OkHttp/okio — on javac's classpath and inside the dex.
# fetch-libs.ps1 keeps them in a pinned LOCALAPPDATA cache (outside the repo,
# survives the build\ wipe below); it re-verifies the SHA-256 pins on every
# call and only downloads when a jar is missing or fails its pin.
$libOut = @(& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'fetch-libs.ps1'))
if ($LASTEXITCODE -ne 0) { Fail "fetch-libs failed ($LASTEXITCODE)" }
$wsLibsDir = $libOut | Select-Object -Last 1
$okhttpJar = Join-Path $wsLibsDir 'okhttp-3.12.13.jar'
$okioJar = Join-Path $wsLibsDir 'okio-1.17.6.jar'
if (-not ((Test-Path $okhttpJar) -and (Test-Path $okioJar))) {
  Fail "fetch-libs did not produce the pinned jars under $wsLibsDir"
}

$src = Join-Path $root 'app\src\main'
$res = Join-Path $src 'res'
$manifest = Join-Path $src 'AndroidManifest.xml'
$build = Join-Path $root 'build\apk'
if (Test-Path $build) { Remove-Item -Recurse -Force $build }
New-Item -ItemType Directory -Force -Path $build | Out-Null
$gen = Join-Path $build 'gen'
$classes = Join-Path $build 'classes'
$dex = Join-Path $build 'dex'
New-Item -ItemType Directory -Force -Path $gen, $classes, $dex | Out-Null

# The gateway + legacy origins are build parameters, not Java constants: they
# land as the gateway_url / legacy_inbox_url string resources (contract 13.1)
# so pointing a build at another gateway - a test rig, a renamed Worker -
# needs no code edit. There is NO inbox_url resource.
$configRes = Join-Path $build 'res-config\values'
New-Item -ItemType Directory -Force -Path $configRes | Out-Null
$escapedGatewayUrl = $GatewayUrl.Replace('&', '&amp;').Replace('<', '&lt;')
$escapedLegacyUrl = $LegacyInboxUrl.Replace('&', '&amp;').Replace('<', '&lt;')
$configXml = "<?xml version=`"1.0`" encoding=`"utf-8`"?>`n<resources>`n  <string name=`"gateway_url`">$escapedGatewayUrl</string>`n  <string name=`"legacy_inbox_url`">$escapedLegacyUrl</string>`n</resources>`n"
[System.IO.File]::WriteAllText((Join-Path $configRes 'config.xml'), $configXml,
    (New-Object System.Text.UTF8Encoding($false)))

# A test build against a local http server needs cleartext; the shipped
# production build keeps it off.
$manifestToUse = $manifest
if ($AllowCleartext) {
  $patched = Join-Path $build 'AndroidManifest.xml'
  $patchedXml = (Get-Content -Raw $manifest) -replace 'usesCleartextTraffic="false"', 'usesCleartextTraffic="true"'
  [System.IO.File]::WriteAllText($patched, $patchedXml, (New-Object System.Text.UTF8Encoding($false)))
  $manifestToUse = $patched
}

# App-links (contract 7 / correction C-7): claim ONLY the gateway host's
# /app/ prefix, so the sign-in return (https://<gateway-host>/app/return?code=)
# opens the app instead of the browser while the gateway's own /start and
# /callback pages stay in the browser. Digital Asset Links
# (<gateway>/.well-known/assetlinks.json) must carry this build's signing cert
# fingerprint on the gateway origin.
$appLinkHost = ''
try {
  $appLinkUri = [Uri]$GatewayUrl
  if ($appLinkUri.Scheme -eq 'https' -and $appLinkUri.Host) { $appLinkHost = $appLinkUri.Host }
} catch { }
if ($appLinkHost) {
  $filter = ("`n      <intent-filter android:autoVerify=`"true`">" +
    "`n        <action android:name=`"android.intent.action.VIEW`" />" +
    "`n        <category android:name=`"android.intent.category.DEFAULT`" />" +
    "`n        <category android:name=`"android.intent.category.BROWSABLE`" />" +
    "`n        <data android:scheme=`"https`" android:host=`"$appLinkHost`" android:pathPrefix=`"/app/`" />" +
    "`n      </intent-filter>")
  $baseXml = Get-Content -Raw $manifest
  $launcherMarker = 'android.intent.category.LAUNCHER" />'
  $idx = $baseXml.IndexOf($launcherMarker)
  if ($idx -lt 0) { Fail 'launcher intent-filter marker not found - cannot inject app-links filter' }
  $closeIdx = $baseXml.IndexOf('</intent-filter>', $idx)
  if ($closeIdx -lt 0) { Fail 'launcher intent-filter close tag not found' }
  $insertAt = $closeIdx + '</intent-filter>'.Length
  $patchedAppLinks = Join-Path $build 'AndroidManifest.xml'
  $patchedXml2 = $baseXml.Insert($insertAt, $filter)
  [System.IO.File]::WriteAllText($patchedAppLinks, $patchedXml2,
    (New-Object System.Text.UTF8Encoding($false)))
  $manifestToUse = $patchedAppLinks
}

Write-Host "SDK:        $sdk"
Write-Host "build-tools $bt"
Write-Host "android.jar $androidJar"
Write-Host "javac:      $javac"
Write-Host "ws libs:    $wsLibsDir"
Write-Host "gateway url: $GatewayUrl"
Write-Host "legacy url:  $LegacyInboxUrl"

$resZip = Join-Path $build 'res.zip'
$configZip = Join-Path $build 'res-config.zip'
$unsigned = Join-Path $build 'app-unsigned.apk'
$classesJar = Join-Path $build 'classes.jar'
$aligned = Join-Path $build 'app-aligned.apk'
$outApk = Join-Path $build "VoiceInbox-$VersionName.apk"

& (Join-Path $bt 'aapt2.exe') compile --dir $res -o $resZip
if ($LASTEXITCODE -ne 0) { Fail "aapt2 compile failed" }
& (Join-Path $bt 'aapt2.exe') compile --dir (Join-Path $build 'res-config') -o $configZip
if ($LASTEXITCODE -ne 0) { Fail "aapt2 compile (config) failed" }

& (Join-Path $bt 'aapt2.exe') link -o $unsigned -I $androidJar --manifest $manifestToUse `
  -R $resZip -R $configZip --java $gen --auto-add-overlay --min-sdk-version 26 --target-sdk-version 34 `
  --version-code $VersionCode --version-name $VersionName
if ($LASTEXITCODE -ne 0) { Fail "aapt2 link failed" }

# Generate BuildConfig.java (non-Gradle build) so VERSION_NAME/VERSION_CODE are available at compile time.
$buildConfigDir = Join-Path $gen 'com\personalagentos\voiceinbox'  # android namespace com/personalagentos/voiceinbox
New-Item -ItemType Directory -Force -Path $buildConfigDir | Out-Null
$buildConfigContent = @"
package com.personalagentos.voiceinbox;

public final class BuildConfig {
  public static final String VERSION_NAME = "$VersionName";
  public static final int VERSION_CODE = $VersionCode;
}
"@
[System.IO.File]::WriteAllText((Join-Path $buildConfigDir 'BuildConfig.java'), $buildConfigContent,
    (New-Object System.Text.UTF8Encoding($false)))

$javaSources = @(Get-ChildItem -Recurse -Filter *.java (Join-Path $src 'java') | ForEach-Object FullName)
$javaSources += (Join-Path $gen 'com\personalagentos\voiceinbox\R.java')  # android namespace com/personalagentos/voiceinbox
$javaSources += (Join-Path $gen 'com\personalagentos\voiceinbox\BuildConfig.java')  # android namespace com/personalagentos/voiceinbox
& $javac -encoding UTF-8 -source 8 -target 8 -bootclasspath $androidJar -classpath "$okhttpJar;$okioJar" -d $classes @javaSources
if ($LASTEXITCODE -ne 0) { Fail "javac failed" }

& $jarTool cf $classesJar -C $classes .
if ($LASTEXITCODE -ne 0) { Fail "jar failed" }

# OkHttp/okio are d8 INPUTS, not --lib: --lib only sets the classpath and
# would leave them out of classes.dex (SPEC §7 correction 1, binding).
& (Join-Path $bt 'd8.bat') --release --lib $androidJar --min-api 26 --output $dex $classesJar $okhttpJar $okioJar
if ($LASTEXITCODE -ne 0) { Fail "d8 failed" }

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::Open($unsigned, [System.IO.Compression.ZipArchiveMode]::Update)
[System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
    $zip, (Join-Path $dex 'classes.dex'), 'classes.dex',
    [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
$zip.Dispose()

& (Join-Path $bt 'zipalign.exe') -f -p 4 $unsigned $aligned
if ($LASTEXITCODE -ne 0) { Fail "zipalign failed" }

& (Join-Path $bt 'apksigner.bat') sign --ks $Keystore --ks-key-alias $KeyAlias `
  --ks-pass "pass:$password" --key-pass "pass:$password" --out $outApk $aligned
if ($LASTEXITCODE -ne 0) { Fail "apksigner sign failed" }

& (Join-Path $bt 'apksigner.bat') verify $outApk
if ($LASTEXITCODE -ne 0) { Fail "apksigner verify failed" }

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$published = Join-Path $OutDir "VoiceInbox-$VersionName.apk"

# Downgrade gate: Android refuses an install whose versionCode is not higher than
# the installed one, and the system installer only says "package appears to be
# invalid". Nothing is copied into $OutDir until this passes, so a failed gate
# leaves the published set untouched.
$newBadging = Read-ApkBadging $outApk
if (-not $newBadging) { Fail "could not read package/versionCode from $outApk" }
foreach ($sibling in @(Get-ChildItem -Path $OutDir -Filter *.apk -File -ErrorAction SilentlyContinue)) {
  $siblingBadging = Read-ApkBadging $sibling.FullName
  if (-not $siblingBadging) {
    Write-Warning "downgrade gate: could not read versionCode from $($sibling.Name) - skipped"
    continue
  }
  if ($siblingBadging.Package -ne $newBadging.Package) { continue }
  if ($newBadging.VersionCode -le $siblingBadging.VersionCode) {
    Fail ("refusing to publish a downgrade: $($newBadging.Package) versionCode " +
      "$($newBadging.VersionCode) ($VersionName) is not greater than already-published " +
      "$($sibling.Name) versionCode $($siblingBadging.VersionCode)")
  }
}
Copy-Item -Force $outApk $published

# Build provenance sidecar - next to the BUILT apk (never into public/).
$headSha = (& git -C $repoRoot rev-parse HEAD).Trim()
$dirtyNow = @(& git -C $repoRoot status --porcelain -- $root).Count -gt 0
$sidecar = [ordered]@{
  versionName   = $VersionName
  versionCode   = [int]$VersionCode
  applicationId = $newBadging.Package
  commit        = $headSha
  dirty         = $dirtyNow
  builtAt       = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  gatewayUrl    = $GatewayUrl
}
$sidecarPath = Join-Path $build "VoiceInbox-$VersionName.json"
[System.IO.File]::WriteAllText($sidecarPath, ($sidecar | ConvertTo-Json),
    (New-Object System.Text.UTF8Encoding($false)))
Write-Host "Provenance $sidecarPath"

Write-Host ""
Write-Host "Built $outApk"
Write-Host "Published $published"
& (Join-Path $bt 'aapt2.exe') dump badging $outApk | Select-String -Pattern "^package:|^minSdkVersion|^targetSdkVersion|^application-label:|^uses-permission:" | ForEach-Object { $_.Line }
Write-Host ("SHA-256: " + (Get-BuildSha256Hex $outApk))
