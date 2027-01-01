@echo off
rem ModelBoard 手机桥接防火墙放行：为桥接端口添加入站 TCP 放行规则（需要管理员授权）。
rem 用法：allow-phone-link.bat [端口]（默认 3458）
setlocal
set PORT=%1
if "%PORT%"=="" set PORT=3458

netsh session >nul 2>&1
netsh advfirewall firewall show rule name="ModelBoard Phone Link" >nul 2>&1
if %errorlevel%==0 (
  echo [OK] 防火墙规则 "ModelBoard Phone Link" 已存在，无需重复添加。
  pause
  exit /b 0
)

echo 正在请求管理员权限添加防火墙入站规则（放行 TCP %PORT%）...
powershell -NoProfile -NonInteractive -Command "$act = Start-Process -FilePath 'netsh.exe' -ArgumentList @('advfirewall','firewall','add','rule','name=ModelBoard Phone Link','dir=in','action=allow','protocol=TCP','localport=%PORT%') -Verb RunAs -PassThru; if ($act) { exit $act.ExitCode } else { exit 1 }"
if %errorlevel%==0 (
  echo [OK] 防火墙规则添加成功：已放行 TCP %PORT% 入站。手机 App 现在可以连接本机看板。
) else (
  echo [未完成] 授权被取消或失败。可手动执行（管理员 CMD）：
  echo   netsh advfirewall firewall add rule name="ModelBoard Phone Link" dir=in action=allow protocol=TCP localport=%PORT%
)
pause
