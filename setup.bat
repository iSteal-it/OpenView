@echo off
setlocal
cd /d "%~dp0"

set "PATH=C:\Program Files\nodejs;%PATH%"

echo ============================================
echo   OpenView Setup (Windows 64-bit)
echo ============================================
echo.

set "PY_CMD="
where python >nul 2>nul && set "PY_CMD=python"
if "%PY_CMD%"=="" (
    where py >nul 2>nul && set "PY_CMD=py -3"
)

if "%PY_CMD%"=="" (
    echo [ERROR] Python 3.10+ (64-bit) was not found in PATH.
    echo Please install 64-bit Python from https://www.python.org/downloads/ and check "Add Python to PATH".
    pause
    exit /b 1
)

%PY_CMD% -c "import sys, struct; assert struct.calcsize('P')*8 == 64, '32-bit Python is not supported by MetaTrader 5'; assert sys.version_info >= (3, 10), 'Python 3.10+ is required'"
if errorlevel 1 (
    echo [ERROR] 64-bit Python 3.10 or newer is required for MetaTrader 5 integration.
    pause
    exit /b 1
)

if not exist "backend\.venv\Scripts\python.exe" (
    echo [1/4] Creating Python virtual environment...
    %PY_CMD% -m venv "backend\.venv"
    if errorlevel 1 (
        echo [ERROR] Failed to create backend\.venv
        pause
        exit /b 1
    )
) else (
    echo [1/4] Using existing Python virtual environment.
)

echo [2/4] Installing backend dependencies...
"backend\.venv\Scripts\python.exe" -m pip install --upgrade pip >nul 2>nul
"backend\.venv\Scripts\python.exe" -m pip install -r "backend\requirements.txt"
if errorlevel 1 (
    echo [ERROR] Failed to install backend Python packages.
    pause
    exit /b 1
)

if exist "frontend\dist\index.html" (
    echo [3/4] Prebuilt frontend detected - Node.js not required.
) else (
    echo [3/4] Prebuilt frontend not found - installing Node packages and building...
    where npm.cmd >nul 2>nul
    if errorlevel 1 (
        echo [ERROR] Node.js was not found in PATH and no prebuilt frontend\dist exists.
        echo Either download the prebuilt Release ZIP from GitHub Releases,
        echo or install Node.js LTS from https://nodejs.org/ and re-run setup.bat.
        pause
        exit /b 1
    )
    pushd "frontend"
    call npm.cmd install
    if errorlevel 1 (
        popd
        echo [ERROR] npm install failed.
        pause
        exit /b 1
    )
    call npm.cmd run build
    if errorlevel 1 (
        popd
        echo [ERROR] Frontend build failed.
        pause
        exit /b 1
    )
    popd
)

echo [4/4] Initializing local config & dependency hashes...
if not exist "config.json" (
    if exist "config.example.json" (
        copy /y "config.example.json" "config.json" >nul
    )
)
"backend\.venv\Scripts\python.exe" -c "import sys; sys.path.insert(0, 'backend'); from updater import record_dependency_hashes; record_dependency_hashes()"

echo.
echo Setup complete!
echo Open MetaTrader 5 and log in, then double-click Launch_Chart.bat to start OpenView.
pause
endlocal
