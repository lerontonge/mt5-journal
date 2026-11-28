' Runs mt5-weekend.ps1 without flashing a window. Started by the "MT5 weekend pause" scheduled task.
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
CreateObject("WScript.Shell").Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & here & "\mt5-weekend.ps1""", 0, False
