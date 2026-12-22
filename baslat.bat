@echo off
setlocal
cd /d "%~dp0"

echo ============================================
echo   SABIS Topluluk Takvimi baslatiliyor...
echo ============================================
echo.

where node >nul 2>nul
if errorlevel 1 (
    echo [HATA] Node.js bulunamadi.
    echo Lutfen https://nodejs.org adresinden Node.js 20.12+ veya 22+ LTS kurun.
    echo.
    pause
    exit /b 1
)

if not exist "node_modules" (
    echo node_modules bulunamadi, bagimliliklar kuruluyor...
    call npm install
    if errorlevel 1 (
        echo.
        echo [HATA] npm install basarisiz oldu.
        pause
        exit /b 1
    )
)

echo Tarayici aciliyor: http://localhost:3456
start "" /min powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 2; Start-Process 'http://localhost:3456'"

echo Sunucu baslatiliyor...
echo Kapatmak icin bu pencerede Ctrl+C'ye basin veya pencereyi kapatin.
echo.
call npm start

echo.
echo Sunucu durdu.
pause
endlocal
