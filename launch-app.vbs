Set shell = CreateObject("WScript.Shell")
hubDir = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & hubDir & "\launch-app.ps1"""
shell.Run cmd, 0, False

