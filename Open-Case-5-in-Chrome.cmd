@echo off
setlocal
set "DEMO_CHROME=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not exist "%DEMO_CHROME%" set "DEMO_CHROME=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not exist "%DEMO_CHROME%" set "DEMO_CHROME=%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"
if not exist "%DEMO_CHROME%" (
    echo Chrome could not be found. Open index.html in Chrome and select case 5.
    pause
    exit /b 1
)
set "DEMO_FILE=%~dp0index.html"
powershell.exe -NoProfile -Command "$url = ([uri]$env:DEMO_FILE).AbsoluteUri + '#ep-S8_unrelated_deploy'; Start-Process -FilePath $env:DEMO_CHROME -ArgumentList $url"
