@echo off
cd /d "%~dp0" || exit /b 1
for /L %%i in (1,1,30) do (
  call :probe
  if errorlevel 4 goto checkFailed
  if errorlevel 3 goto oldService
  if errorlevel 2 goto portConflict
  if not errorlevel 1 goto open
  if %%i==1 start "Bangumi Watch Planner" /min "%~dp0Bangumi-Watch-Planner.exe"
  timeout /t 1 /nobreak >nul
)
echo The service did not start. Keep this window open and review the error above.
goto failed

:probe
powershell.exe -NoProfile -NonInteractive -Command "$ErrorActionPreference = 'Stop'; try { $client = (Get-FileHash -LiteralPath 'dist\client\index.html' -Algorithm SHA256).Hash } catch { exit 4 }; try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:3777/api/auth/status' -MaximumRedirection 0 -TimeoutSec 2 } catch { if ($_.Exception.Status -eq 'ConnectFailure') { exit 1 }; exit 2 }; if ($r.Headers['X-BWP-App'] -ne 'bangumi-watch-planner') { exit 2 }; if ($r.Headers['X-BWP-Client'] -ne $client) { exit 3 }; exit 0"
exit /b %errorlevel%

:open
start "" "http://127.0.0.1:3777/"
exit /b 0

:oldService
echo The running planner does not match this package. Stop the old Bangumi Watch Planner service and reopen this launcher.
goto failed

:portConflict
echo Cannot verify the service using port 3777. Try again or close the other application.
goto failed

:checkFailed
echo Cannot verify the package. Check PowerShell and extract the entire ZIP before starting.

:failed
pause
exit /b 1
