@echo off
cd /d "%~dp0web"
py -m http.server 8000
pause
