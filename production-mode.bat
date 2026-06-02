@echo off
setlocal

set "ROOT=%~dp0"
set "SERVER_DIR=%ROOT%bridge-server"

echo [PROD] Starting Bridge Server with ngrok tunnel...

if not exist "%SERVER_DIR%\package.json" (
  echo [ERROR] Missing bridge-server\package.json
  pause
  exit /b 1
)

where npm >nul 2>nul
if errorlevel 1 (
  echo [ERROR] npm is not in PATH. Install Node.js first.
  pause
  exit /b 1
)

where ngrok >nul 2>nul
if errorlevel 1 (
  echo [ERROR] ngrok is not in PATH.
  echo [HINT] Install ngrok and run: ngrok config add-authtoken YOUR_TOKEN
  pause
  exit /b 1
)

echo [PROD] Opening Bridge Server window on port 8080...
start "Bridge Server (prod)" cmd /k "cd /d ""%SERVER_DIR%"" && set ""PORT=8080"" && set ""ENABLE_NGROK=1"" && npm run build && npm run start"

echo [PROD] The Bridge Server window will print the ngrok public URL when ready.

endlocal
