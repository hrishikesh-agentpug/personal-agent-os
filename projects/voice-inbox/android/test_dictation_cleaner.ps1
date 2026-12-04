$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot

function Find-JavaTool([string]$name) {
  $candidates = @()
  if ($env:JAVA_HOME) { $candidates += (Join-Path $env:JAVA_HOME "bin\$name.exe") }
  $candidates += @(Get-ChildItem "D:\Program Files\Eclipse Adoptium\jdk-*\bin\$name.exe" -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | ForEach-Object FullName)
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
  (Join-Path $root 'app\src\main\java\com\personalagentos\voiceinbox\DictationTextCleaner.java'),  # android namespace com/personalagentos/voiceinbox
  (Join-Path $root 'test\java\com\personalagentos\voiceinbox\DictationTextCleanerTest.java')  # android namespace com/personalagentos/voiceinbox
)

& $javac -encoding UTF-8 -d $out @sources
if ($LASTEXITCODE -ne 0) { throw "javac failed ($LASTEXITCODE)" }

& $java -cp $out com.personalagentos.voiceinbox.DictationTextCleanerTest
if ($LASTEXITCODE -ne 0) { throw "DictationTextCleanerTest failed ($LASTEXITCODE)" }