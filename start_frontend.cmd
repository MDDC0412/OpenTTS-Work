@echo off
rem ==============================================================
rem  Start the OpenTTS web UI only (port 3100)
rem  Use this when the API is already running on 8189.
rem ==============================================================
setlocal
cd /d "%~dp0"

if exist "env\python.exe" (set "PY=%~dp0env\python.exe") else (set "PY=python")

if not exist "frontend\index.html" (
  echo [ERROR] frontend\index.html not found in %CD%
  pause
  exit /b 1
)

"%PY%" "webui\serve_frontend.py" --port 3100
pause
