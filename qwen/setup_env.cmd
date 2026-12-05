@echo off
rem ==============================================================
rem  Set up the isolated Python env for Qwen3-TTS (run once)
rem
rem  Why a separate env: qwen-tts pins transformers==4.57.3 while
rem  CosyVoice pins 4.51.3. Sharing one env breaks CosyVoice.
rem
rem  After this, weights:
rem      env\python.exe download_models.py qwen
rem  And then: start_all.cmd  (launcher auto-starts this service)
rem ==============================================================
setlocal
cd /d "%~dp0.."

if not exist "env-qwen\python.exe" (
  echo [1/4] Creating Python 3.12 env at env-qwen ...
  conda create -p "%~dp0..\env-qwen" python=3.12 -y --solver classic
  if errorlevel 1 goto :failed
) else (
  echo [1/4] env-qwen already exists, skip
)

set "QP=%~dp0..\env-qwen\python.exe"

echo.
echo [2/4] pip / wheel
"%QP%" -m pip install --upgrade pip wheel
if errorlevel 1 goto :failed

echo.
echo [3/4] torch + torchaudio (cu121) - must come before qwen-tts
"%QP%" -m pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu121
if errorlevel 1 goto :failed

echo.
echo [4/4] qwen-tts
"%QP%" -m pip install -r qwen\requirements.txt
if errorlevel 1 goto :failed

echo.
echo === Verify ===
"%QP%" -c "import torch, qwen_tts; print('torch', torch.__version__, 'cuda', torch.cuda.is_available())"

echo.
echo Done. Next: download the weights with
echo   env\python.exe download_models.py qwen
pause
exit /b 0

:failed
echo.
echo [ERROR] Setup failed, see messages above.
pause
exit /b 1
