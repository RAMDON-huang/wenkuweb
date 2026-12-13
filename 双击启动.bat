@echo off
chcp 65001 >nul
cd /d "%~dp0"
title WenkuWeb 本地预览 (http://127.0.0.1:4321)

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先前往 https://nodejs.org 安装 LTS 版本后重试。
  pause
  exit /b 1
)

echo 正在启动 WenkuWeb，稍后将自动打开浏览器 http://127.0.0.1:4321 ...
echo 如需停止服务，直接关闭本窗口即可。
echo.
start "" cmd /c "timeout /t 2 /nobreak >nul && start http://127.0.0.1:4321"
node server.js
pause
