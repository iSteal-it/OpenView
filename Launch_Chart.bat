@echo off
setlocal
cd /d "%~dp0"

set "PATH=C:\Program Files\nodejs;%PATH%"

if not exist "backend\.venv\Scripts\python.exe" (
    echo [ERROR] RawCharting is not set up yet. Double-click setup.bat first.
    pause
    exit /b 1
)

"backend\.venv\Scripts\python.exe" "backend\launcher.py"
endlocal
