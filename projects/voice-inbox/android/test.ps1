#Requires -Version 5.1
<#
  JVM tests for the wrapper's notification planner - no Android SDK, no
  device. Compiles NotificationPlanner + the test sources with the plain JDK
  and runs them; exits non-zero on any failed check.

  Run:  powershell -ExecutionPolicy Bypass -File test.ps1
#>
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot

function Find-JavaTool([string]$name) {
  $candidates = @()
  if ($env:JAVA_HOME) { $candidates += (Join-Path $env:JAVA_HOME "bin\$name.exe") }
  $candidates += @(Get-ChildItem "D:\Program Files\Eclipse Adoptium\jdk-*\bin\$name.exe" -ErrorAction SilentlyContinue |
      Sort-Object FullName -Descending | ForEach-Object FullName)
  $candidates += @(Get-ChildItem "C:\Program Files\*\jdk*\bin\$name.exe" -ErrorAction SilentlyContinue | ForEach-Object FullName)
  $cmd = Get-Command "$name" -ErrorAction SilentlyContinue
  if ($cmd) { $candidates += $cmd.Source }
  foreach ($c in $candidates) { if ($c -and (Test-Path $c)) { return $c } }
  throw "Could not find $name - set JAVA_HOME or put a JDK on PATH."
}

$javac = Find-JavaTool 'javac'
$java = Find-JavaTool 'java'

$out = Join-Path $root 'build\test-classes'
if (Test-Path $out) { Remove-Item -Recurse -Force $out }
New-Item -ItemType Directory -Force -Path $out | Out-Null

$sources = @(
  (Join-Path $root 'app\src\main\java\com\personalagentos\voiceinbox\NotificationPlanner.java'),  # android namespace com/personalagentos/voiceinbox
  (Join-Path $root 'app\src\main\java\com\personalagentos\voiceinbox\SetupPrompt.java'),  # android namespace com/personalagentos/voiceinbox
  (Join-Path $root 'app\src\main\java\com\personalagentos\voiceinbox\DictationTextCleaner.java'),  # android namespace com/personalagentos/voiceinbox
  (Join-Path $root 'app\src\main\java\com\personalagentos\voiceinbox\WsNudge.java'),  # android namespace com/personalagentos/voiceinbox
  # dictation-a11y (2026-11-18): the a11y pure seams
  (Join-Path $root 'app\src\main\java\com\personalagentos\voiceinbox\FieldFocusPolicy.java'),  # android namespace com/personalagentos/voiceinbox
  (Join-Path $root 'app\src\main\java\com\personalagentos\voiceinbox\A11yBubblePolicy.java'),  # android namespace com/personalagentos/voiceinbox
  (Join-Path $root 'app\src\main\java\com\personalagentos\voiceinbox\BubbleDenylist.java'),  # android namespace com/personalagentos/voiceinbox
  # dictation-a11y (2026-11-18): InsertPlan gains a real suite — now compiled here
  (Join-Path $root 'app\src\main\java\com\personalagentos\voiceinbox\InsertPlan.java'),  # android namespace com/personalagentos/voiceinbox
  # 1.4.5 (2026-11-16): web-permission persistence + field-gated bubble seams
  (Join-Path $root 'app\src\main\java\com\personalagentos\voiceinbox\WebPermissionPolicy.java'),  # android namespace com/personalagentos/voiceinbox
  # cloud-gateway WP-13 (2026-11-18): the APK pure core (no Android types)
  (Join-Path $root 'app\src\main\java\com\personalagentos\voiceinbox\Profile.java'),  # android namespace com/personalagentos/voiceinbox
  (Join-Path $root 'app\src\main\java\com\personalagentos\voiceinbox\DirectoryEntry.java'),  # android namespace com/personalagentos/voiceinbox
  (Join-Path $root 'app\src\main\java\com\personalagentos\voiceinbox\ProfileStore.java'),  # android namespace com/personalagentos/voiceinbox
  (Join-Path $root 'app\src\main\java\com\personalagentos\voiceinbox\PathChooser.java'),  # android namespace com/personalagentos/voiceinbox
  (Join-Path $root 'app\src\main\java\com\personalagentos\voiceinbox\GatewayHandoff.java'),  # android namespace com/personalagentos/voiceinbox
  (Join-Path $root 'app\src\main\java\com\personalagentos\voiceinbox\ProfileLabel.java'),  # android namespace com/personalagentos/voiceinbox
  (Join-Path $root 'app\src\main\java\com\personalagentos\voiceinbox\HealthProbe.java'),  # android namespace com/personalagentos/voiceinbox
  # auto-return to the direct path (2026-12-01): the pure policy + the page-side snippets
  (Join-Path $root 'app\src\main\java\com\personalagentos\voiceinbox\ReturnPolicy.java'),  # android namespace com/personalagentos/voiceinbox
  (Join-Path $root 'app\src\main\java\com\personalagentos\voiceinbox\SwitchSafetyShim.java'),  # android namespace com/personalagentos/voiceinbox
  # back guard: back never crosses into another profile's pages (2026-12-09)
  (Join-Path $root 'app\src\main\java\com\personalagentos\voiceinbox\ProfileHistoryPolicy.java')
)
$sources += @(Get-ChildItem -Recurse -Filter *.java (Join-Path $root 'test\java') | ForEach-Object FullName)

& $javac -encoding UTF-8 -d $out @sources
if ($LASTEXITCODE -ne 0) { throw "javac failed ($LASTEXITCODE)" }

# Every test class runs (WP-13, 2026-11-14 - previously only two were wired).
$testClasses = @(
  'NotificationPlannerTest',
  'WsNudgeParserTest',
  'SetupPromptTest',
  'InsertPlanTest',
  'BubblePositionMathTest',
  'DictationStateMachineTest',
  'DictationTextCleanerTest',
  'WebPermissionPolicyTest',
  # dictation-a11y (2026-11-18): policy suites + a11y pins (pin classes land in WP-02)
  'FieldFocusPolicyTest',
  'A11yBubblePolicyTest',
  'BubbleDenylistTest',
  'A11yManifestPinTest',
  'A11yBubbleWiringTest',
  # cloud-gateway WP-13 (2026-11-18)
  'ProfileStoreTest',
  'PathChooserTest',
  'GatewayHandoffTest',
  'ProfileLabelTest',
  'HealthProbeTest',
  'GatewayContractPinTest',
  # cloud-gateway WP-15 (2026-11-18) — reads files only; no new main source
  'NativeBridgeContractPinTest',
  # debug re-arm (2026-11-23)
  'DevAccessWiringTest',
  # launcher profile shortcuts (2026-11-23)
  'ProfileShortcutsWiringTest',
  # U-AND-NATIVE (2026-11-27): no session value crosses the JS bridge —
  # ticket/nonce over @JavascriptInterface, main-frame evaluateJavascript reply
  'MainFrameReplyTest',
  # 2026-12-01: session-reload shim + setup-card a11y-bind deferral pins
  'SessionReloadAndSetupDeferPinTest',
  # 2026-12-01: auto-return to the direct path (policy, page-side snippets, wiring)
  'ReturnPolicyTest',
  'SwitchSafetyShimTest',
  'ReturnWiringTest',
  # 2026-12-09: back guard - back stays inside the current profile's pages
  'ProfileHistoryPolicyTest',
  'ProfileHistoryWiringTest'
)
# GatewayContractPinTest reads <vi package>/relay/gateway-protocol.js (the WP-04
# codec) through this property; the other suites ignore it.
$pkgRoot = (Resolve-Path (Join-Path $root '..')).Path
# A11yBubbleWiringTest + A11yManifestPinTest read the service sources relative
# to the process cwd, so the suite is pinned to android/ regardless of where
# test.ps1 was invoked from.
Push-Location $root
try {
  foreach ($tc in $testClasses) {
    & $java "-Dvoiceinbox.pkg=$pkgRoot" -cp $out com.personalagentos.voiceinbox.$tc
    if ($LASTEXITCODE -ne 0) { throw "$tc failed ($LASTEXITCODE)" }
  }
} finally {
  Pop-Location
}
