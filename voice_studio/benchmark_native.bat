@echo off
setlocal
set "PY=%~dp0..\..\..\nikke_live_tool\tools\gpt-sovits-v5-cu128\runtime\python.exe"
if not exist "%PY%" (
  echo Missing runtime: "%PY%"
  pause
  exit /b 1
)
"%PY%" -B -u "%~dp0benchmark_native.py"
set "status=%errorlevel%"
echo Exit code %status%. Check SirenPet\logs\native-* for results.
pause
exit /b %status%
