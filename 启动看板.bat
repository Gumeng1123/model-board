@echo off
setlocal EnableExtensions
chcp 65001 >nul

set "NODE_EXE="
where node >nul 2>nul
if %errorlevel%==0 (
  for /f "delims=" %%N in ('where node 2^>nul') do (
    if not defined NODE_EXE if exist "%%N" set "NODE_EXE=%%N"
  )
)

if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles(x86)%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE_EXE (
  for /d %%D in ("%LOCALAPPDATA%\Doubao\User Data\sandbox_runtime\bases\*") do (
    if not defined NODE_EXE if exist "%%D\node\node.exe" set "NODE_EXE=%%D\node\node.exe"
  )
)

if not defined NODE_EXE (
  echo [ModelBoard] 未找到 Node.js 可执行文件。
  echo 请安装 Node.js 22 或更高版本（https://nodejs.org/），或将 node.exe 加入 PATH 后重试。
  pause
  exit /b 1
)

"%NODE_EXE%" "%~dp0start-board.mjs"
if errorlevel 1 (
  echo [ModelBoard] 启动失败（需 Node.js ^>= 22）。详细日志见 %USERPROFILE%\.config\model-board\service.log
  pause
  exit /b 1
)
endlocal
