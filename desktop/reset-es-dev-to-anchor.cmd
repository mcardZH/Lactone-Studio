@echo off
setlocal
if not exist "%~dp0Ester-Studio.exe" exit /b 1
start "" "%~dp0Ester-Studio.exe" --es-reset-to-anchor
