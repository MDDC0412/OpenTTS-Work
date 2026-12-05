@echo off
rem ==============================================================
rem  Start the Qwen3-TTS service only (port 8193)
rem  Needs: env-qwen + models\Qwen3-TTS-12Hz-1.7B-CustomVoice
rem  Normally start_all.cmd launches this for you.
rem ==============================================================
setlocal
cd /d "%~dp0.."

if not exist "env-qwen\python.exe" (
  echo [ERROR] env-qwen not found. Run qwen\setup_env.cmd first.
  pause
  exit /b 1
)
if not exist "qwen\service.py" (
  echo [ERROR] qwen\service.py not found.
  pause
  exit /b 1
)

echo.
echo ============================================================
echo   Qwen3-TTS service   http://127.0.0.1:8193
echo   Close this window to stop.
echo ============================================================
echo.

"env-qwen\python.exe" "qwen\service.py"
echo.
echo Qwen3-TTS stopped.
pause
