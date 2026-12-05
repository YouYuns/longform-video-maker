@echo off
chcp 65001 >nul
title 무료 AI 롱폼 영상 제작기
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [오류] Node.js가 설치되어 있지 않습니다.
  echo https://nodejs.org 에서 LTS 버전을 설치한 뒤 다시 실행해 주세요.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo ==================================================
  echo   최초 실행입니다! 필요한 무료 라이브러리를 자동 설치합니다...
  echo   (약 15~30초 소요됩니다)
  echo ==================================================
  echo.
  call npm install
  if errorlevel 1 (
    echo [오류] 라이브러리 설치에 실패했습니다. 인터넷 연결을 확인해 주세요.
    pause
    exit /b 1
  )
)

echo ==================================================
echo   무료 AI 롱폼 영상 제작기를 실행합니다...
echo   잠시 후 인터넷 브라우저가 자동으로 열립니다.
echo   (이 창을 닫으면 프로그램이 종료됩니다)
echo ==================================================
echo.

start "" /b cmd /c "timeout /t 2 /nobreak >nul && start http://localhost:8765"
node --use-system-ca server.js

echo.
echo 프로그램이 종료되었습니다.
pause
