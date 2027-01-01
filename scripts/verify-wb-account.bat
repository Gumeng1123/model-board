@echo off
chcp 65001 >nul
setlocal
set "ROOT=%~dp0.."

if "%~1"=="" (
  echo [mode] Default (no args): restart backend then verify account fields.
  echo        Watch-only mode: verify-wb-account.bat --watch
  echo.
  node "%ROOT%\scripts\verify-wb-account.mjs" --restart
) else (
  node "%ROOT%\scripts\verify-wb-account.mjs" %*
)

echo.
echo Exit code: %ERRORLEVEL%
pause
