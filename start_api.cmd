@echo off
rem ==============================================================
rem  Start the OpenTTS API only (port 8189)
rem  Use this when the web UI is already running on 3100.
rem  Close this window to stop the API.
rem ==============================================================
setlocal
cd /d "%~dp0"

if exist "env\python.exe" (set "PY=%~dp0env\python.exe") else (set "PY=python")

if not exist "webui\server.py" (
  echo [ERROR] webui\server.py not found in %CD%
  pause
  exit /b 1
)

echo.
echo ============================================================
echo   OpenTTS API   http://127.0.0.1:8189
echo   Close this window to stop.
echo ============================================================
echo.

"%PY%" "webui\server.py"
echo.
echo API stopped.
pause
