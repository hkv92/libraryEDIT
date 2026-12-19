@echo off
chcp 65001 >nul
title Build Dev - libraryEDIT

echo ========================================
echo    Build Dev - libraryEDIT
echo ========================================
echo.

:: Kill app and related processes
echo [1/3] Dang tat app neu dang chay...
taskkill /F /IM library-edit.exe /T 2>nul
for /f "tokens=5" %%a in ('netstat -aon ^| findstr ":1444 " 2^>nul') do taskkill /F /PID %%a 2>nul
timeout /t 2 >nul

:: Build Rust backend
echo.
echo [2/3] Building Rust backend...
cd /d "%~dp0\src-tauri"
cargo build
if %errorlevel% neq 0 (
    echo.
    echo [ERROR] Build failed! Check errors above.
    pause
    exit /b 1
)

:: Start dev mode
echo.
echo [3/3] Starting dev mode...
cd /d "%~dp0"
echo      - Frontend: Vite dev server port 1444 (auto-reload)
echo      - Backend: Built and running
echo.
echo      Press Ctrl+C to stop
echo.

npm run tauri dev
