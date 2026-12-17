@echo off
title OBS Remote
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed.
  echo Download the LTS version from https://nodejs.org, install it, then run this again.
  pause
  exit /b 1
)

if not exist node_modules (
  echo First run: installing, this takes a moment...
  call npm install --omit=dev --no-fund --no-audit
)

echo Starting OBS Remote. Keep this window open while you stream.
node host\host.js
pause
