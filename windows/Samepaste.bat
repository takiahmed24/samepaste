@echo off
cd /d "%~dp0"
title Samepaste - keep this window open to sync
if not exist node\node.exe (
  echo Unzip the whole folder first, then start Samepaste again.
  pause
  exit /b 1
)
if not defined SAMEPASTE_DATA set "SAMEPASTE_DATA=%LOCALAPPDATA%\Samepaste"
if not defined SAMEPASTE_PORT set "SAMEPASTE_PORT=4747"
set "PAGE=http://localhost:%SAMEPASTE_PORT%/"
curl -s -o nul -m 2 %PAGE%
if not errorlevel 1 (
  if not "%~1"=="quiet" start "" %PAGE%
  exit /b 0
)
if not "%~1"=="quiet" start "" /min cmd /c "curl -s -o nul --retry 60 --retry-delay 1 --retry-connrefused %PAGE% & start %PAGE%"
node\node.exe --disable-warning=ExperimentalWarning server\server.mjs
pause
