@echo off
where node >nul 2>nul
if %ERRORLEVEL% NEQ 0 (
  echo [cmem] Node.js 18+ not found. Run setup-env.cmd or see docs\INSTALL-NODE.md
  exit /b 1
)
node "%~dp0cmem.js" %*
