@echo off
rem ==============================================================
rem  OpenTTS - one click launcher
rem  Starts:  API (port 8189)  +  Web UI (port 3100)
rem  Each service runs in its own console window.
rem  Close a console window to stop that service.
rem
rem  NOTE: keep this file pure ASCII. cmd.exe parses .cmd as GBK,
rem  so UTF-8 Chinese comments here would be treated as commands
rem  and fail with a pile of "not recognized" errors.
rem ==============================================================
setlocal
cd /d "%~dp0"

if exist "env\python.exe" (
  set "PY=%~dp0env\python.exe"
) else (
  set "PY=python"
)

"%PY%" -c "import sys" >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Python not found. Expected env\python.exe in this folder.
  pause
  exit /b 1
)

"%PY%" "%~dp0launcher.py" %*
set "RC=%ERRORLEVEL%"

if not "%RC%"=="0" (
  echo.
  echo Launcher exited with code %RC%.
  pause
)
exit /b %RC%
