Option Explicit

' Silent boot-time launcher for ModelBoard backend.
' Runs start-board.mjs with --no-open (starts service if not running, never opens a browser tab).

Dim sh, fso, rootDir, profileDir, bunExe, nodeExe, scriptPath, cmd
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

rootDir = fso.GetParentFolderName(WScript.ScriptFullName)
profileDir = sh.ExpandEnvironmentStrings("%USERPROFILE%")
scriptPath = rootDir & "\start-board.mjs"

bunExe = profileDir & "\.cache\magpie\bun\1.5.0\magpie-bun.exe"

If fso.FileExists(bunExe) Then
  cmd = """" & bunExe & """ """ & scriptPath & """ --no-open"
Else
  nodeExe = ""
  If fso.FileExists(EnvProgFiles() & "\nodejs\node.exe") Then nodeExe = EnvProgFiles() & "\nodejs\node.exe"
  If nodeExe = "" And fso.FileExists(LocalAppData() & "\Programs\nodejs\node.exe") Then nodeExe = LocalAppData() & "\Programs\nodejs\node.exe"
  If nodeExe <> "" Then
    cmd = """" & nodeExe & """ """ & scriptPath & """ --no-open"
  Else
    ' Last resort: try node from system PATH via cmd
    cmd = "cmd /c node """ & scriptPath & """ --no-open"
  End If
End If

sh.CurrentDirectory = rootDir
sh.Run cmd, 0, False

Function EnvProgFiles()
  EnvProgFiles = CreateObject("WScript.Shell").ExpandEnvironmentStrings("%ProgramFiles%")
End Function

Function LocalAppData()
  LocalAppData = CreateObject("WScript.Shell").ExpandEnvironmentStrings("%LOCALAPPDATA%")
End Function
