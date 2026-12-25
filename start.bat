@echo off
cd /d "%~dp0"
title Samepaste - keep this window open to sync
if not exist node_modules call npm install --omit=dev
curl -s -o nul -m 2 http://localhost:4747/ && (start "" http://localhost:4747/ & exit /b)
start "" cmd /c "timeout /t 2 >nul & start http://localhost:4747/"
node --disable-warning=ExperimentalWarning server\server.mjs
pause
