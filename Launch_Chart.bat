@echo off
setlocal
cd /d "%~dp0"

set "PATH=C:\Program Files\nodejs;%PATH%"

if not exist "backend\.venv\Scripts\python.exe" (
    echo [ERROR] Python virtual environment not found at backend\.venv\Scripts\python.exe
    pause
    exit /b 1
)

"backend\.venv\Scripts\python.exe" "backend\launcher.py"
endlocal
