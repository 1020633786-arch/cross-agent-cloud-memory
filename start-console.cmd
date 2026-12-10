@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"
where node >nul 2>nul
if %ERRORLEVEL% NEQ 0 (
  echo [INFO] Node.js 18+ not found. Launching setup-env.cmd ...
  call "%~dp0setup-env.cmd"
  exit /b %ERRORLEVEL%
)
for /f "tokens=1 delims=." %%a in ('node -v') do set "RAW_VER=%%a"
set "MAJOR=!RAW_VER:v=!"
if !MAJOR! LSS 18 (
  echo [INFO] Node.js version is below 18. Launching setup-env.cmd ...
  call "%~dp0setup-env.cmd"
  exit /b %ERRORLEVEL%
)
node "%~dp0ui\server.js" %*
