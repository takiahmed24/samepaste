@echo off
cd /d "%~dp0"
title Start Samepaste with Windows
set "LINK=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Samepaste.lnk"
set "APP=%~dp0Samepaste.bat"
if exist "%LINK%" (
  echo Samepaste starts with Windows now.
  choice /m "Turn that off"
  if errorlevel 2 exit /b 0
  del "%LINK%"
  echo Off. You start it yourself with Samepaste.bat.
  pause
  exit /b 0
)
echo Samepaste can start by itself, in a small window, when you sign in to Windows.
choice /m "Turn that on"
if errorlevel 2 exit /b 0
powershell -NoProfile -Command "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:LINK); $s.TargetPath = $env:APP; $s.Arguments = 'quiet'; $s.WorkingDirectory = (Get-Location).Path; $s.WindowStyle = 7; $s.Save()"
if exist "%LINK%" (echo On. Run this file again to turn it off.) else (echo That did not work.)
pause
