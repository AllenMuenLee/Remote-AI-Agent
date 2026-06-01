@echo off
setlocal

set "ROOT=%~dp0"
set "SERVER_DIR=%ROOT%bridge-server"
set "APP_DIR=%ROOT%android-app"

echo [DEV] Starting Bridge Server + Expo...

if not exist "%SERVER_DIR%\package.json" (
  echo [ERROR] Missing bridge-server\package.json
  pause
  exit /b 1
)

if not exist "%APP_DIR%\package.json" (
  echo [ERROR] Missing android-app\package.json
  pause
  exit /b 1
)

where npm >nul 2>nul
if errorlevel 1 (
  echo [ERROR] npm is not in PATH. Install Node.js first.
  pause
  exit /b 1
)

where adb >nul 2>nul
if errorlevel 1 (
  echo [WARN] adb not found. Skipping USB port forwarding.
) else (
  echo [DEV] Configuring adb reverse for USB testing...
  adb start-server >nul 2>nul
  adb reverse tcp:8080 tcp:8080 >nul 2>nul
  if errorlevel 1 (
    echo [WARN] Failed to run: adb reverse tcp:8080 tcp:8080
  ) else (
    echo [OK] adb reverse tcp:8080 tcp:8080
  )
  adb reverse tcp:8081 tcp:8081 >nul 2>nul
  if errorlevel 1 (
    echo [WARN] Failed to run: adb reverse tcp:8081 tcp:8081
  ) else (
    echo [OK] adb reverse tcp:8081 tcp:8081
  )
)

echo [DEV] Opening Bridge Server window on port 8080...
start "Bridge Server (dev)" cmd /k "cd /d ""%SERVER_DIR%"" && set PORT=8080 && npm run dev"

echo [DEV] Opening Expo window on port 8081...
start "Expo (dev)" cmd /k "cd /d ""%APP_DIR%"" && npx expo start --port 8081 --clear"

echo [DEV] Started.
echo [DEV] If you are USB-only, you can use 127.0.0.1 in the app.

endlocal
