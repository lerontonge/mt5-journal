@echo off
rem Restarts the Trading Journal. A restore from a backup (Settings) finishes during the restart.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0restart-journal.ps1"
