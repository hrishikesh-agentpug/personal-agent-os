' Watchdog for the mail intake receiver: starts it hidden unless the pid in
' receiver.lock is a live node.exe. Run by Task Scheduler at logon and every
' 5 minutes.
Set WshShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
' Task Scheduler gives no "Start in" directory, so set it: pkgDir is one level up.
pkgDir = fso.GetParentFolderName(scriptDir)
WshShell.CurrentDirectory = pkgDir

paHomeDir = WshShell.ExpandEnvironmentStrings("%PA_HOME%")
If paHomeDir = "%PA_HOME%" Or Len(Trim(paHomeDir)) = 0 Then
  paHomeDir = WshShell.ExpandEnvironmentStrings("%USERPROFILE%") & "\.pa"
End If
lockPath = paHomeDir & "\mail-intake\receiver.lock"
logDir = paHomeDir & "\mail-intake\logs"
watchdogLogPath = logDir & "\watchdog.log"

If PidIsLiveNode(ReadJsonPid(lockPath)) Then
  WScript.Quit 0
End If

WshShell.Run "node """ & pkgDir & "\receiver.mjs""", 0, False
EnsureFolder logDir
LogWatchdog watchdogLogPath, "receiver not running - started node receiver.mjs"

' Creates a folder and any missing parents.
Sub EnsureFolder(path)
  If Len(path) = 0 Then Exit Sub
  If fso.FolderExists(path) Then Exit Sub
  EnsureFolder fso.GetParentFolderName(path)
  On Error Resume Next
  fso.CreateFolder path
  On Error GoTo 0
End Sub

Sub LogWatchdog(path, msg)
  On Error Resume Next
  Dim f
  Set f = fso.OpenTextFile(path, 8, True)
  f.WriteLine Now & " " & msg
  f.Close
  On Error GoTo 0
End Sub

' Returns the digits following the first "pid": in the file, or 0.
Function ReadJsonPid(path)
  Dim text, at, i, ch, digits
  ReadJsonPid = 0
  If Not fso.FileExists(path) Then Exit Function
  On Error Resume Next
  text = fso.OpenTextFile(path, 1).ReadAll()
  If Err.Number <> 0 Then Err.Clear : Exit Function
  On Error GoTo 0
  at = InStr(text, """pid""")
  If at = 0 Then Exit Function
  digits = ""
  For i = at + 5 To Len(text)
    ch = Mid(text, i, 1)
    If ch >= "0" And ch <= "9" Then
      digits = digits & ch
    ElseIf Len(digits) > 0 Then
      Exit For
    End If
  Next
  If Len(digits) > 0 Then ReadJsonPid = CLng(digits)
End Function

' Liveness gate: true only when a live node.exe holds this PID. Anything else -
' missing lock file, unparseable PID, dead process, a non-node process that
' reused the PID, an unexpected tasklist result - reads as NOT live, so the
' worst case is one wasted launch that exits on the busy port. Never the
' reverse: a false "alive" would leave the service down forever.
Function PidIsLiveNode(pid)
  Dim cmdText, sys32
  PidIsLiveNode = False
  If Not IsNumeric(pid) Then Exit Function
  If CDbl(pid) <= 0 Then Exit Function
  ' Full System32 paths: a find.exe earlier on PATH (Git ships a GNU find) must
  ' not be able to misread a live pid as dead.
  sys32 = WshShell.ExpandEnvironmentStrings("%SystemRoot%") & "\System32\"
  cmdText = """" & sys32 & "cmd.exe"" /c """"" & sys32 & "tasklist.exe"" /NH /FI ""PID eq " & CLng(pid) & """ /FI ""IMAGENAME eq node.exe"" | """ & sys32 & "find.exe"" /I ""node.exe"" >nul"""
  PidIsLiveNode = (WshShell.Run(cmdText, 0, True) = 0)
End Function
