@echo off
setlocal
cd /d "%~dp0"

if exist "backend\.venv\Scripts\python.exe" (
    "backend\.venv\Scripts\python.exe" "backend\stopper.py"
) else (
    echo [ERROR] Python virtual environment not found at backend\.venv\Scripts\python.exe
)

endlocal
