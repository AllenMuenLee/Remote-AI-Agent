@echo off
setlocal

set "ROOT=%~dp0"
set "SERVER_DIR=%ROOT%bridge-server"
set "APP_DIR=%ROOT%android-app"

echo [STOP] Stopping project services and freeing ports...

call :cleanup_pass
call :sleep_seconds 1
call :cleanup_pass
call :sleep_seconds 2
call :cleanup_pass

where adb >nul 2>nul
if errorlevel 1 (
  echo [WARN] adb not found. Skipping adb reverse cleanup.
) else (
  adb get-state >nul 2>nul
  if errorlevel 1 (
    echo [WARN] No adb device connected. Skipping adb reverse cleanup.
  ) else (
    adb reverse --remove-all >nul 2>nul
    if errorlevel 1 (
      echo [WARN] Failed to clear adb reverse rules.
    ) else (
      echo [OK] Cleared adb reverse rules.
    )
  )
)

echo [STOP] Done.
endlocal
exit /b 0

:kill_window_title
taskkill /F /FI "WINDOWTITLE eq %~1" /T >nul 2>nul
exit /b 0

:cleanup_pass
call :kill_window_title "Bridge Server (dev)"
call :kill_window_title "Bridge Server (prod)"
call :kill_window_title "Expo (dev)"
call :kill_window_title "ngrok tunnel"
call :kill_workspace_processes
call :kill_port 8080
call :kill_port 8081
call :kill_port 4040
exit /b 0

:kill_workspace_processes
powershell -NoProfile -ExecutionPolicy Bypass -Command "$root=[Regex]::Escape('%ROOT%'); $procs=Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine -match $root -and (($_.Name -eq 'node.exe') -or ($_.Name -eq 'ngrok.exe')) }; foreach ($p in $procs) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop } catch {} }"
exit /b 0

:kill_port
setlocal
set "TARGET_PORT=%~1"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$port=%TARGET_PORT%; $pids=@(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique); foreach ($id in $pids) { try { Stop-Process -Id $id -Force -ErrorAction Stop } catch {} }; if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) { exit 1 } else { exit 0 }"
set "EC=%ERRORLEVEL%"
if "%EC%"=="0" (
  echo [OK] Port %TARGET_PORT% is free.
) else (
  echo [WARN] Port %TARGET_PORT% is still in use.
)
endlocal & exit /b 0

:sleep_seconds
setlocal
set "SECONDS=%~1"
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Sleep -Seconds %SECONDS%"
endlocal & exit /b 0
