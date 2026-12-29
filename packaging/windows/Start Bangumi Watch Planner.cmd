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
rem Allow time for Windows TCP retries. Only a refused connection means the port is free.
powershell.exe -NoProfile -NonInteractive -Command ^
  "$ErrorActionPreference = 'Stop';" ^
  "try {" ^
  "  $sha = [Security.Cryptography.SHA256]::Create();" ^
  "  $bytes = [IO.File]::ReadAllBytes('dist\client\index.html');" ^
  "  $client = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '')" ^
  "} catch { exit 4 };" ^
  "try {" ^
  "  $request = [Net.WebRequest]::Create('http://127.0.0.1:3777/api/auth/status');" ^
  "  $request.AllowAutoRedirect = $false; $request.Timeout = 5000; $request.Proxy = $null;" ^
  "  $r = $request.GetResponse()" ^
  "} catch {" ^
  "  $reason = $_.Exception.GetBaseException();" ^
  "  if ($reason.SocketErrorCode -eq 'ConnectionRefused') { exit 1 };" ^
  "  [Console]::WriteLine($reason.Message); exit 2" ^
  "};" ^
  "if ($r.StatusCode -ne 200 -or $r.Headers['X-BWP-App'] -ne 'bangumi-watch-planner') { exit 2 };" ^
  "if ($r.Headers['X-BWP-Client'] -ne $client) { exit 3 }; exit 0"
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
