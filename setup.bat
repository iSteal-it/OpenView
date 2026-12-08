@echo off
setlocal EnableExtensions
cd /d "%~dp0"

set "PATH=C:\Program Files\nodejs;%PATH%"

echo ============================================
echo   RawCharting Setup (Windows 64-bit)
echo ============================================
echo.

if /i "%PROCESSOR_ARCHITECTURE%"=="x86" if not defined PROCESSOR_ARCHITEW6432 (
    echo [ERROR] 64-bit Windows is required for RawCharting and MetaTrader 5.
    if /i not "%~1"=="--no-pause" pause
    exit /b 1
)

set "PY_EXE="
call :find_python

if defined PY_EXE goto :python_ready

if exist "backend\.venv\Scripts\python.exe" (
    "backend\.venv\Scripts\python.exe" -c "import sys; raise SystemExit(0 if sys.maxsize > 2**32 and sys.version_info >= (3, 10) else 1)" >nul 2>nul
    if not errorlevel 1 (
        set "PY_EXE=backend\.venv\Scripts\python.exe"
        goto :python_ready
    )
)

echo [0/4] 64-bit Python 3.10+ not found on this PC.
echo [0/4] Downloading official Python 3.13.3 (64-bit, ~27 MB) from python.org...
set "PY_URL=https://www.python.org/ftp/python/3.13.3/python-3.13.3-amd64.exe"
set "PY_INSTALLER=%TEMP%\rawcharting-python-3.13.3-amd64.exe"

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference = 'Stop'; " ^
  "$ProgressPreference = 'SilentlyContinue'; " ^
  "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; " ^
  "Invoke-WebRequest -Uri $env:PY_URL -OutFile $env:PY_INSTALLER -UseBasicParsing; " ^
  "if (-not (Test-Path $env:PY_INSTALLER) -or ((Get-Item $env:PY_INSTALLER).Length -lt 10000000)) { throw 'Downloaded installer appears incomplete.' }"
if errorlevel 1 (
    del /f /q "%PY_INSTALLER%" >nul 2>nul
    echo.
    echo [ERROR] Could not download Python automatically. Check your internet connection and try again,
    echo or install 64-bit Python 3.10+ manually from https://www.python.org/downloads/
    if /i not "%~1"=="--no-pause" pause
    exit /b 1
)

echo [0/4] Installing Python 3.13.3 for your Windows account ^(this may take 1-2 minutes^)...
start /wait "" "%PY_INSTALLER%" /quiet InstallAllUsers=0 InstallLauncherAllUsers=0 PrependPath=1 Include_test=0 Include_doc=0
set "INSTALL_RC=%ERRORLEVEL%"
del /f /q "%PY_INSTALLER%" >nul 2>nul

call :find_python
if not defined PY_EXE (
    echo.
    echo [ERROR] Automatic Python installation failed ^(code %INSTALL_RC%^).
    echo Please install 64-bit Python 3.10+ from https://www.python.org/downloads/ and re-run setup.bat.
    if /i not "%~1"=="--no-pause" pause
    exit /b 1
)

:python_ready
set "PY_VER="
for /f "delims=" %%V in ('call "%PY_EXE%" -c "import platform; print(platform.python_version())" 2^>nul') do set "PY_VER=%%V"
if defined PY_VER (
    echo Using Python %PY_VER% ^(64-bit^): %PY_EXE%
) else (
    echo Using Python ^(64-bit^): %PY_EXE%
)
echo.

if not exist "backend\.venv\Scripts\python.exe" (
    echo [1/4] Creating Python virtual environment...
    "%PY_EXE%" -m venv "backend\.venv"
    if errorlevel 1 (
        echo [ERROR] Failed to create backend\.venv
        if /i not "%~1"=="--no-pause" pause
        exit /b 1
    )
) else (
    echo [1/4] Using existing Python virtual environment.
)

echo [2/4] Downloading and installing backend dependencies...
"backend\.venv\Scripts\python.exe" -m pip --disable-pip-version-check install -r "backend\requirements.txt"
if errorlevel 1 (
    echo [ERROR] Failed to install backend Python packages. Check internet connection and re-run setup.bat.
    if /i not "%~1"=="--no-pause" pause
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
        if /i not "%~1"=="--no-pause" pause
        exit /b 1
    )
    pushd "frontend"
    call npm.cmd install
    if errorlevel 1 (
        popd
        echo [ERROR] npm install failed.
        if /i not "%~1"=="--no-pause" pause
        exit /b 1
    )
    call npm.cmd run build
    if errorlevel 1 (
        popd
        echo [ERROR] Frontend build failed.
        if /i not "%~1"=="--no-pause" pause
        exit /b 1
    )
    popd
)

echo [4/4] Initializing local config and dependency hashes...
if not exist "config.json" (
    if exist "config.example.json" (
        copy /y "config.example.json" "config.json" >nul
    )
)
"backend\.venv\Scripts\python.exe" -c "import sys; sys.path.insert(0, 'backend'); from updater import record_dependency_hashes; record_dependency_hashes()"

echo.
echo ============================================
echo   RawCharting Setup Complete!
echo ============================================
echo   1. Open MetaTrader 5 and log into your account.
echo   2. Double-click Launch_Chart.bat to start RawCharting.
echo   3. Double-click stopchart.bat anytime to stop RawCharting.
echo.
if /i not "%~1"=="--no-pause" pause
endlocal
exit /b 0

:find_python
set "PY_EXE="
for /f "delims=" %%I in ('where python 2^>nul') do call :check_py "%%~I"
if defined PY_EXE exit /b 0
for /f "delims=" %%I in ('where py 2^>nul') do (
    echo "%%~I" | find /i "\Microsoft\WindowsApps\" >nul
    if errorlevel 1 (
        for /f "delims=" %%E in ('call "%%~I" -3 -c "import sys; print(sys.executable)" 2^>nul') do call :check_py "%%~E"
        if defined PY_EXE exit /b 0
    )
)
for %%R in ("%LocalAppData%\Programs\Python" "%ProgramFiles%\Python" "%ProgramFiles%") do (
    if exist "%%~R\Python3*" (
        for /f "delims=" %%D in ('dir /b /ad /o-n "%%~R\Python3*" 2^>nul') do (
            call :check_py "%%~R\%%~D\python.exe"
            if defined PY_EXE exit /b 0
        )
    )
)
exit /b 0

:check_py
if defined PY_EXE exit /b 0
set "CAND=%~1"
if not defined CAND exit /b 0
if not exist "%CAND%" exit /b 0
echo "%CAND%" | find /i "\Microsoft\WindowsApps\" >nul
if not errorlevel 1 exit /b 0
"%CAND%" -c "import sys; raise SystemExit(0 if sys.maxsize > 2**32 and sys.version_info >= (3, 10) else 1)" >nul 2>nul
if not errorlevel 1 set "PY_EXE=%CAND%"
exit /b 0
