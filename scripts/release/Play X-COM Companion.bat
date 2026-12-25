@echo off
setlocal EnableExtensions DisableDelayedExpansion
title X-COM Companion
rem Double-click launcher for OpenXcom Companion.
rem Runs Start-Companion.ps1 from this folder in Windows PowerShell. Unless your own or your
rem organization's policy says otherwise, PowerShell gets a RemoteSigned execution policy for
rem this one process only. Nothing is changed permanently, no administrator rights are needed
rem and download security marks are never removed. Advanced users can still run
rem Start-Companion.ps1 directly. Add -Verbose to either one for technical detail.

set "COMPANION_DIR=%~dp0"
set "COMPANION_START=%~dp0Start-Companion.ps1"
set "PS_EXE=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
set "RESULT=1"

if not exist "%COMPANION_START%" goto :missing_files
if not exist "%PS_EXE%" goto :missing_powershell

rem Read the effective execution policy. This runs no script file.
set "EP_SCOPE="
set "EP_VALUE="
for /f "tokens=1,2" %%A in ('%PS_EXE% -NoLogo -NoProfile -NonInteractive -Command "$g = @(Get-ExecutionPolicy -List | Where-Object { ($_.Scope -eq 'MachinePolicy' -or $_.Scope -eq 'UserPolicy') -and $_.ExecutionPolicy -ne 'Undefined' }); if ($g.Count -gt 0) { 'ORG ' + $g[0].ExecutionPolicy } else { 'LOCAL ' + (Get-ExecutionPolicy) }" 2^>nul') do (
  set "EP_SCOPE=%%A"
  set "EP_VALUE=%%B"
)

set "EP_ARGS=-ExecutionPolicy RemoteSigned"
if /i "%EP_SCOPE%"=="ORG" (
  rem A Group Policy setting always wins. Do not pass a policy; respect it.
  set "EP_ARGS="
  if /i "%EP_VALUE%"=="Restricted" goto :org_blocked
  if /i "%EP_VALUE%"=="AllSigned" goto :org_blocked
)
if /i "%EP_SCOPE%"=="LOCAL" if /i "%EP_VALUE%"=="AllSigned" goto :local_allsigned

%PS_EXE% -NoLogo -NoProfile %EP_ARGS% -File "%COMPANION_START%" %*
set "RESULT=%ERRORLEVEL%"
if "%RESULT%"=="0" exit /b 0

echo.
if "%RESULT%"=="3" (
  echo Companion closed, but reported the warning shown above.
  echo Keep local\m0\companion-on-demand-daemon-diagnostics.jsonl if you report it.
  goto :hold
)
echo Companion stopped because of the error shown above.
echo See "If something goes wrong" in RELEASE-README.md.
call :check_marks
goto :hold

:check_marks
dir /r "%COMPANION_START%" 2>nul | "%SystemRoot%\System32\find.exe" /i "Zone.Identifier" >nul
if errorlevel 1 exit /b 0
echo.
echo Windows marks these files as downloaded from the internet, so PowerShell may refuse
echo to run them. Do not lower your security settings. Instead:
echo   1. Check the ZIP against SHA256SUMS.txt as described in RELEASE-README.md.
echo   2. Right-click the verified ZIP, choose Properties, tick Unblock and click OK.
echo   3. Extract the ZIP again into a new folder and start from there.
exit /b 0

:missing_files
echo Start-Companion.ps1 was not found next to this file:
echo   "%COMPANION_DIR%"
echo.
echo Extract the whole ZIP first: right-click it and choose Extract All. Then double-click
echo "Play X-COM Companion.bat" inside the extracted folder. Do not copy this file elsewhere.
echo For a desktop icon, right-click it and choose Send to, Desktop (create shortcut).
goto :hold

:missing_powershell
echo Windows PowerShell was not found at:
echo   "%PS_EXE%"
echo Companion needs Windows PowerShell 5.1, which is part of Windows 10 and 11.
goto :hold

:org_blocked
echo Your organization's PowerShell policy (%EP_VALUE%) does not allow these unsigned scripts.
echo Companion will not try to get around it. Ask your administrator, or use a PC you manage.
goto :hold

:local_allsigned
echo The PowerShell execution policy on this PC is AllSigned. Companion's scripts are not
echo signed, and this launcher will not override that choice. To use Companion, run
echo Start-Companion.ps1 yourself under a policy you choose, as RELEASE-README.md explains.
goto :hold

:hold
echo.
echo Press any key to close this window.
pause >nul
exit /b %RESULT%
