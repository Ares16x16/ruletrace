@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0CodexProtonVpn.ps1" -Mode Gui -CodexOnly -CoreOnly -Watch
endlocal
