@echo off
REM Double-click = keep the match data live. Use  run-matches.bat setup  once first. Turn your VPN off.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0run-matches.ps1" %*
