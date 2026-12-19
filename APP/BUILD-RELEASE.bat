@echo off
chcp 65001 >nul
title Build Release - libraryEDIT

echo ========================================
echo    Build Release - libraryEDIT
echo ========================================
echo.

:: Kill app if running
echo [1/3] Dang tat app neu dang chay...
taskkill /F /IM library-edit.exe /T 2>nul
for /f "tokens=5" %%a in ('netstat -aon ^| findstr ":1444 " 2^>nul') do taskkill /F /PID %%a 2>nul
timeout /t 2 >nul

:: Build release
echo.
echo [2/3] Dang build release...
echo.
cd /d "%~dp0"
call npm run tauri build

:: Check result
echo.
if %ERRORLEVEL% EQU 0 (
    echo ========================================
    echo    BUILD THANH CONG!
    echo ========================================
    echo.
    echo File installer:
    echo   %~dp0src-tauri\target\release\bundle\nsis\
    echo.
    explorer "%~dp0src-tauri\target\release\bundle\nsis"
) else (
    echo ========================================
    echo    BUILD THAT BAI!
    echo ========================================
    echo.
    echo Kiem tra loi phia tren.
)

echo.
echo [3/3] Hoan tat.
echo.
