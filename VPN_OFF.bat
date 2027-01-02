@echo off
chcp 65001 >nul
rem только Xray из папок Nexora, чужие клиенты не трогаем (запускать от имени администратора)
powershell -NoProfile -Command "Get-Process xray -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '*Nexora*' } | Stop-Process -Force"
reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings" /v ProxyEnable /t REG_DWORD /d 0 /f >nul
echo Xray остановлен, системный прокси выключен.
pause
