@echo off
setlocal
cd /d "%~dp0"

set "PATH=C:\Program Files\nodejs;%PATH%"

where npm.cmd >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js / npm.cmd is required to build the release bundle.
    if /i not "%~1"=="--no-pause" pause
    exit /b 1
)

if not exist "frontend\node_modules" (
    echo Installing frontend dependencies...
    pushd "frontend"
    call npm.cmd install
    if errorlevel 1 (
        popd
        if /i not "%~1"=="--no-pause" pause
        exit /b 1
    )
    popd
)

echo Building production frontend bundle...
pushd "frontend"
call npm.cmd run build
if errorlevel 1 (
    popd
    echo [ERROR] Frontend build failed.
    if /i not "%~1"=="--no-pause" pause
    exit /b 1
)
popd

echo Packaging clean release archive (excluding data, secrets, .venv, node_modules)...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference = 'Stop'; " ^
  "$ProgressPreference = 'SilentlyContinue'; " ^
  "$ver = (Get-Content 'version.json' -Raw | ConvertFrom-Json).version; " ^
  "$relDir = Join-Path (Get-Location) 'release'; " ^
  "$stage = Join-Path $relDir 'stage'; " ^
  "$zipPath = Join-Path $relDir ('RawCharting-v' + $ver + '-win64.zip'); " ^
  "if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }; " ^
  "if (Test-Path $zipPath) { Remove-Item $zipPath -Force }; " ^
  "New-Item -ItemType Directory -Path $stage | Out-Null; " ^
  "foreach ($f in @('.gitignore','README.md','version.json','config.example.json','Launch_Chart.bat','stopchart.bat','setup.bat')) { if (Test-Path $f) { Copy-Item $f -Destination $stage } }; " ^
  "$bDst = Join-Path $stage 'backend'; New-Item -ItemType Directory -Path $bDst | Out-Null; " ^
  "Get-ChildItem 'backend' -File | Where-Object { $_.Extension -in @('.py','.txt') } | Copy-Item -Destination $bDst; " ^
  "$fDst = Join-Path $stage 'frontend'; New-Item -ItemType Directory -Path $fDst | Out-Null; " ^
  "foreach ($ff in @('index.html','package.json','package-lock.json','tsconfig.json','vite.config.ts')) { if (Test-Path (Join-Path 'frontend' $ff)) { Copy-Item (Join-Path 'frontend' $ff) -Destination $fDst } }; " ^
  "Copy-Item 'frontend\src' -Destination (Join-Path $fDst 'src') -Recurse; " ^
  "Copy-Item 'frontend\dist' -Destination (Join-Path $fDst 'dist') -Recurse; " ^
  "Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zipPath -Force; " ^
  "Remove-Item $stage -Recurse -Force; " ^
  "if (-not (Test-Path $zipPath)) { throw ('Failed to create ' + $zipPath) }; " ^
  "Write-Host ('Created release package: ' + $zipPath)"

if errorlevel 1 (
    echo [ERROR] Failed to create release zip.
    if /i not "%~1"=="--no-pause" pause
    exit /b 1
)

echo.
echo Upload the zip file in release\ to a GitHub Release tagged with v^<version^> from version.json.
if /i not "%~1"=="--no-pause" pause
endlocal
