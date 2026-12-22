@echo off
chcp 65001 >nul
cd /d "%~dp0"
set PY=
where py >nul 2>nul && set PY=py
if not defined PY (
  where python >nul 2>nul && set PY=python
)
if not defined PY (
  echo Не найден Python 3. Установите его с https://www.python.org/downloads/ и запустите start.bat снова.
  echo Либо откройте папку через любой статический сервер, например: npx serve
  pause
  goto :eof
)
rem Открыть браузер чуть позже, когда сервер уже поднимется.
start "" /min cmd /c "timeout /t 1 >nul & start "" http://localhost:5173/"
%PY% serve.py
