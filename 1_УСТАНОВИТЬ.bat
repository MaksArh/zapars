@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo ========================================================
echo   Установка Zalo -^> Telegram-форум помощника
echo ========================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
    echo [!] Node.js не найден.
    where winget >nul 2>nul
    if errorlevel 1 (
        echo Установите Node.js LTS с сайта https://nodejs.org/ и запустите этот файл снова.
        pause
        exit /b 1
    )
    set /p INSTALL_NODE="Установить Node.js LTS автоматически через winget? (y/n): "
    if /i "%INSTALL_NODE%"=="y" (
        winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
        echo.
        echo Node.js установлен. Закройте это окно и запустите 1_УСТАНОВИТЬ.bat снова.
        pause
        exit /b 0
    ) else (
        echo Установка отменена.
        pause
        exit /b 1
    )
)

echo [1/4] Устанавливаю зависимости npm...
call npm install
if errorlevel 1 (
    echo [ОШИБКА] Не удалось выполнить npm install.
    pause
    exit /b 1
)

echo.
echo [2/4] Устанавливаю легковесный Chromium внутрь папки .\browsers...
set "PLAYWRIGHT_BROWSERS_PATH=%~dp0browsers"
call npx playwright install chromium
if errorlevel 1 (
    echo [ОШИБКА] Не удалось установить Chromium.
    pause
    exit /b 1
)

echo.
echo [3/4] Проверяю файл настроек .env...
if not exist ".env" (
    copy ".env.example" ".env" >nul
    echo Создан файл .env из .env.example.
) else (
    echo Файл .env уже существует — оставляю ваши настройки.
)

echo.
echo [4/4] Проверяю локальный ИИ Ollama (необязательно)...
where ollama >nul 2>nul
if errorlevel 1 (
    echo [i] Ollama пока не установлен. Без него перевод работает через Google fallback.
    echo     Для умного локального перевода сленга ^(2PN, full NT, 12tr^) рекомендуется Ollama.
    where winget >nul 2>nul
    if not errorlevel 1 (
        set /p INSTALL_OLLAMA="Установить Ollama и модель qwen2.5:3b сейчас? (y/n): "
        if /i "%INSTALL_OLLAMA%"=="y" (
            winget install -e --id Ollama.Ollama --accept-package-agreements --accept-source-agreements
            echo После перезапуска окна выполните: ollama pull qwen2.5:3b
        )
    )
) else (
    echo [OK] Ollama найден.
    set /p PULL_MODEL="Скачать/обновить модель qwen2.5:3b (~2 ГБ)? (y/n): "
    if /i "%PULL_MODEL%"=="y" (
        ollama pull qwen2.5:3b
    )
)

echo.
echo ========================================================
echo   Установка завершена!
echo   1. Заполните TELEGRAM_BOT_TOKEN и TELEGRAM_FORUM_CHAT_ID в файле .env
echo   2. Запустите ВКЛ_ВЫКЛ_ПАРСЕР.bat
echo ========================================================
echo.
pause
