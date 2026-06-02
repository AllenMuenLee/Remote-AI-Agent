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

set "LOCAL_IPV4="
for /f "usebackq delims=" %%I in (`powershell -NoProfile -Command "(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } | Select-Object -ExpandProperty IPAddress -First 1)"`) do set "LOCAL_IPV4=%%I"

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
start "Expo (dev)" cmd /k "cd /d ""%APP_DIR%"" && npx expo start --tunnel --port 8081 --clear"

echo [DEV] Started.
echo [DEV] Expo Go is starting in tunnel mode.
echo [DEV] Bridge URL for USB testing: http://127.0.0.1:8080
if defined LOCAL_IPV4 (
  echo [DEV] Bridge URL for LAN testing: http://%LOCAL_IPV4%:8080
) else (
  echo [DEV] Bridge LAN IP could not be detected automatically.
)

endlocal
