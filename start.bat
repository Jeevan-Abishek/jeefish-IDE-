@echo off
setlocal
cd /d "%~dp0"

echo ============================================
echo   Mini Antigravity IDE - Zero-Bloat Launcher
echo ============================================

where python >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Python was not found in PATH.
    echo Please install Python 3.8+ ^(for Windows 7: Python 3.8.10^) and check "Add Python to PATH".
    pause
    exit /b 1
)

if exist ".venv\Scripts\python.exe" (
    set "PY_EXE=.venv\Scripts\python.exe"
) else (
    set "PY_EXE=python"
)

"%PY_EXE%" -c "import fastapi, uvicorn, pydantic, dotenv, httpx" >nul 2>nul
if errorlevel 1 (
    echo [INFO] Installing lightweight dependencies ^(first-time setup^)...
    if not exist ".venv\Scripts\python.exe" (
        python -m venv .venv
        if exist ".venv\Scripts\python.exe" (
            set "PY_EXE=.venv\Scripts\python.exe"
        )
    )
    "%PY_EXE%" -m pip install --no-cache-dir -r requirements.txt
    if errorlevel 1 (
        echo [ERROR] Failed to install dependencies. Check your internet connection.
        pause
        exit /b 1
    )
)

echo [INFO] Starting Mini Antigravity on http://127.0.0.1:8000 ...
echo [INFO] Keep this window open while using the IDE. Press Ctrl+C to stop.

start "" /b cmd /c "ping -n 3 127.0.0.1 >nul & start http://127.0.0.1:8000"
"%PY_EXE%" -m uvicorn app:app --host 127.0.0.1 --port 8000 --log-level warning

pause
