@echo off
setlocal
cd /d "%~dp0" || exit /b 1
if exist ".venv\Scripts\python.exe" (
  ".venv\Scripts\python.exe" run.py --open-browser %*
) else (
  where python >nul 2>&1
  if errorlevel 1 (
    echo Python not found. Install Python 3.10 or later and add it to PATH.
    pause
    exit /b 1
  )
  python run.py --open-browser %*
)
if errorlevel 1 (
  echo See README.md for installation instructions.
  pause
  exit /b 1
)
