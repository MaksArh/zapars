@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo === Обновление zalo-tg-realtor из Git ===
where git >nul 2>nul
if errorlevel 1 (
  echo [ERR] Git не найден. Установите Git for Windows: https://git-scm.com/download/win
  pause
  exit /b 1
)

if not exist ".git" (
  echo [ERR] Эта папка не является Git-репозиторием.
  echo Выполните один раз: git clone ^<URL-репозитория^>
  pause
  exit /b 1
)

git pull --ff-only
if errorlevel 1 (
  echo [ERR] Не удалось выполнить git pull.
  pause
  exit /b 1
)

echo.
echo Проверяю зависимости npm (на случай обновления package.json)...
call npm install --no-audit --no-fund
echo.
echo [OK] Готово! Перезапустите ZaloRealtor.exe (и парсер).
pause
