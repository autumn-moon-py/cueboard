@echo off
setlocal
chcp 936 >nul
set "ROOT=%~dp0"
set "NOTES=%~dp0..\ttrpg-notes"
set "ASR_PORT=8765"
set "BRIDGE_PORT=8766"

if not exist "%NOTES%\live.py" (
    echo [start] 未找到 ttrpg-notes: %NOTES%
    pause
    exit /b 1
)
if not exist "%NOTES%\.venv\Scripts\python.exe" (
    echo [start] 未找到 ttrpg-notes 虚拟环境: %NOTES%\.venv
    pause
    exit /b 1
)
where node >nul 2>nul
if errorlevel 1 (
    echo [start] 未找到 node
    pause
    exit /b 1
)
where pwsh >nul 2>nul
if errorlevel 1 (
    echo [start] 未找到 pwsh
    pause
    exit /b 1
)

start "TTRPG ASR" /D "%NOTES%" cmd /k "pwsh -NoProfile -ExecutionPolicy Bypass -File run_live.ps1 -Rulebook coc7 -Input cueboard -Port %ASR_PORT%"
start "ASR Bridge" /D "%ROOT%." cmd /k "node bridge\asr-bridge.mjs --asr http://127.0.0.1:%ASR_PORT% --port %BRIDGE_PORT%"

echo ASR 后端: http://127.0.0.1:%ASR_PORT%
echo 转写桥接: http://127.0.0.1:%BRIDGE_PORT%/events
endlocal
