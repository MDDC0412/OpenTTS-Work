@echo off
rem ==============================================================
rem  OpenTTS - install Python dependencies (run once)
rem
rem  Requires env\python.exe (Python 3.10) to already exist:
rem     conda create -p D:\OpenTTS\env python=3.10 -y --solver classic
rem
rem  Three steps, order matters:
rem    1. torch from the cu121 index  (PyPI default would give the CPU build)
rem    2. everything else
rem    3. openai-whisper separately   (its setup.py needs pkg_resources,
rem       which setuptools >= 81 removed; so pin setuptools < 81 and
rem       disable build isolation for that one package)
rem ==============================================================
setlocal
cd /d "%~dp0"

if not exist "env\python.exe" (
  echo [ERROR] env\python.exe not found.
  echo         Create it first:
  echo         conda create -p "%~dp0env" python=3.10 -y --solver classic
  pause
  exit /b 1
)

set "PY=%~dp0env\python.exe"

echo.
echo === [1/4] pip / setuptools / wheel ===
"%PY%" -m pip install --upgrade pip wheel
"%PY%" -m pip install "setuptools<81"

echo.
echo === [2/4] torch 2.3.1 + torchaudio (cu121) ===
"%PY%" -m pip install torch==2.3.1 torchaudio==2.3.1 --index-url https://download.pytorch.org/whl/cu121
if errorlevel 1 goto :failed

echo.
echo === [3/4] CosyVoice requirements (Windows list) ===
"%PY%" -m pip install -r requirements-win.txt
if errorlevel 1 goto :failed

echo.
echo === [4/4] openai-whisper (no build isolation) ===
"%PY%" -m pip install openai-whisper==20231117 --no-build-isolation
if errorlevel 1 goto :failed

echo.
echo === Verify ===
"%PY%" -c "import torch; print('torch', torch.__version__, 'cuda', torch.cuda.is_available())"
"%PY%" -c "import fastapi, uvicorn, soundfile, modelscope, onnxruntime, whisper; print('deps OK')"

echo.
echo All done. Now run: download_models.py
echo   env\python.exe download_models.py
pause
exit /b 0

:failed
echo.
echo [ERROR] Installation failed. See the messages above.
echo         If it was a network issue, retry; pip resumes finished wheels.
pause
exit /b 1
