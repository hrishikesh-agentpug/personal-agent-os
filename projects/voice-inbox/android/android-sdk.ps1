# Resolve-AndroidSdk: the Android SDK directory for this machine, never a literal path.
# Order: $env:ANDROID_HOME, $env:ANDROID_SDK_ROOT, $env:LOCALAPPDATA\Android\Sdk.
# A candidate counts only if it holds platform-tools\adb.exe.
function Resolve-AndroidSdk {
  $candidates = @($env:ANDROID_HOME, $env:ANDROID_SDK_ROOT)
  if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA 'Android\Sdk') }
  foreach ($c in $candidates) {
    if (-not $c) { continue }
    if (Test-Path (Join-Path $c 'platform-tools\adb.exe')) { return $c }
  }
  throw 'Android SDK not found: set ANDROID_HOME'
}
