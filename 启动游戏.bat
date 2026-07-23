@echo off
rem ============================================================
rem   BLACK GOLD OPS - One-click Launcher
rem   Double-click this file to play. No npm required.
rem ============================================================
cd /d "%~dp0"

rem Prefer system Node.js; fall back to the bundled runtime
set "NODE=node"
where node >nul 2>nul
if errorlevel 1 (
  set "NODE=C:\Users\Robot\AppData\Local\Programs\kimi-desktop\resources\resources\runtime\node.exe"
)

echo ============================================================
echo   BLACK GOLD OPS  -  Game Server
echo   URL: http://localhost:7100/
echo   The browser will open automatically.
echo   *** Close THIS window to quit the game ***
echo ============================================================

start "" "http://localhost:7100/"
"%NODE%" server.js --port 7100

echo.
echo Server stopped. If the port was occupied, close the other
echo server window first, or edit this file to use another port.
pause
