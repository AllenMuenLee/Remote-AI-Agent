@echo off
setlocal

set "ROOT=%~dp0"
set "SERVER_DIR=%ROOT%bridge-server"

echo [PROD] Starting Bridge Server + ngrok tunnel...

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
start "Bridge Server (prod)" cmd /k "cd /d ""%SERVER_DIR%"" && set PORT=8080 && npm run build && npm run start"

timeout /t 3 /nobreak >nul

echo [PROD] Opening ngrok tunnel window...
start "ngrok tunnel" cmd /k "ngrok http 8080"

echo [PROD] ngrok inspector will be at http://127.0.0.1:4040
start "" "http://127.0.0.1:4040"

endlocal
