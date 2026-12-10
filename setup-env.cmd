@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"
echo ============================================================
echo   Cross-Agent Cloud Memory - Node.js 18+ Setup Wizard
echo   Chinese Guide: docs\INSTALL-NODE.md
echo ============================================================
echo.
where node >nul 2>nul
if %ERRORLEVEL% EQU 0 (
  for /f "tokens=1 delims=." %%a in ('node -v') do set "RAW_VER=%%a"
  set "MAJOR=!RAW_VER:v=!"
  for /f "delims=" %%v in ('node -v') do set "FULL_VER=%%v"
  if !MAJOR! GEQ 18 (
    echo [OK] Detected Node.js !FULL_VER! - ready to run!
    echo.
    set /p "RUN_UI=Launch local Web Console now? (Y/n): "
    if /i "!RUN_UI!" NEQ "n" call "%~dp0start-console.cmd"
    exit /b 0
  ) else (
    echo [WARN] Detected Node.js !FULL_VER!, but Node.js 18+ is required.
  )
) else (
  echo [INFO] Node.js 18+ was not found on this machine.
)
echo.
echo Choose an installation option:
echo   [1] Auto-install Node.js LTS via winget (Recommended)
echo   [2] Open China fast mirror (npmmirror.com) to download .msi
echo   [3] Open official nodejs.org download page
echo   [4] Open Chinese setup guide (docs\INSTALL-NODE.md)
echo   [0] Exit
echo.
set /p "CHOICE=Enter choice [1]: "
if "%CHOICE%"=="" set "CHOICE=1"
if "%CHOICE%"=="1" (
  where winget >nul 2>nul
  if %ERRORLEVEL% NEQ 0 (
    echo [INFO] winget not found. Opening China fast mirror...
    start "" "https://npmmirror.com/mirrors/node/latest-v22.x/"
    pause
    exit /b 0
  )
  winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
  echo [DONE] Close this window and double-click start-console.cmd after install.
  pause
  exit /b 0
)
if "%CHOICE%"=="2" (
  start "" "https://npmmirror.com/mirrors/node/latest-v22.x/"
  pause
  exit /b 0
)
if "%CHOICE%"=="3" (
  start "" "https://nodejs.org/"
  pause
  exit /b 0
)
if "%CHOICE%"=="4" (
  start "" notepad "%~dp0docs\INSTALL-NODE.md"
  exit /b 0
)
exit /b 0
