$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent $ScriptDir
$DataDir = Join-Path $ProjectRoot 'data'
$RuntimeFile = Join-Path $DataDir 'runtime.json'
$EnvFile = Join-Path $ProjectRoot '.env'
$LogFile = Join-Path $DataDir 'parser.log'
$ErrLogFile = Join-Path $DataDir 'parser.err.log'
$BrowsersPath = Join-Path $ProjectRoot 'browsers'
$KeepAwakeScript = Join-Path $ScriptDir 'keep-awake.ps1'

function Is-ProcessAlive([int]$ProcId) {
    if ($ProcId -le 0) { return $false }
    return [bool](Get-Process -Id $ProcId -ErrorAction SilentlyContinue)
}

function Stop-Safely([int]$ProcId) {
    if (Is-ProcessAlive $ProcId) {
        Stop-Process -Id $ProcId -Force -ErrorAction SilentlyContinue
    }
}

# Проверяем, запущен ли парсер сейчас (режим свитчера ВКЛ/ВЫКЛ)
if (Test-Path $RuntimeFile) {
    try {
        $runtime = Get-Content $RuntimeFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $nodePid = [int]($runtime.nodePid)
        $awakePid = [int]($runtime.awakePid)

        if (Is-ProcessAlive $nodePid) {
            Write-Host ''
            Write-Host '================================================' -ForegroundColor Yellow
            Write-Host '  Останавливаю Zalo -> Telegram парсер...' -ForegroundColor Yellow
            Write-Host '================================================' -ForegroundColor Yellow

            Stop-Safely $awakePid
            Stop-Safely $nodePid

            # На случай дочерних процессов Chromium
            Start-Sleep -Milliseconds 500
            Remove-Item $RuntimeFile -Force -ErrorAction SilentlyContinue

            Write-Host ''
            Write-Host '  [ВЫКЛ] Парсер остановлен.' -ForegroundColor Red
            Write-Host '  Анти-сон Windows отключён (ноутбук снова спит обычно).' -ForegroundColor Gray
            Write-Host ''
            exit 0
        } else {
            Stop-Safely $awakePid
            Remove-Item $RuntimeFile -Force -ErrorAction SilentlyContinue
        }
    } catch {
        Remove-Item $RuntimeFile -Force -ErrorAction SilentlyContinue
    }
}

# Проверка установки
if (-not (Test-Path (Join-Path $ProjectRoot 'node_modules'))) {
    Write-Host ''
    Write-Host '  [ОШИБКА] Сначала запустите 1_УСТАНОВИТЬ.bat!' -ForegroundColor Red
    Write-Host ''
    exit 1
}

if (-not (Test-Path $BrowsersPath)) {
    Write-Host ''
    Write-Host '  [ВНИМАНИЕ] Папка .\browsers не найдена.' -ForegroundColor Yellow
    Write-Host '  Запустите 1_УСТАНОВИТЬ.bat, чтобы скачать Chromium для Zalo.' -ForegroundColor Yellow
    Write-Host ''
    exit 1
}

if (-not (Test-Path $EnvFile)) {
    Copy-Item (Join-Path $ProjectRoot '.env.example') $EnvFile
    Write-Host ''
    Write-Host '  [ВНИМАНИЕ] Создан файл .env — заполните TELEGRAM_BOT_TOKEN и TELEGRAM_FORUM_CHAT_ID.' -ForegroundColor Yellow
    Start-Process notepad.exe $EnvFile
    exit 1
}

$envText = Get-Content $EnvFile -Raw -Encoding UTF8
if ($envText -notmatch 'TELEGRAM_BOT_TOKEN=\S+' -or $envText -notmatch 'TELEGRAM_FORUM_CHAT_ID=-100\d+') {
    Write-Host ''
    Write-Host '  [ВНИМАНИЕ] Заполните TELEGRAM_BOT_TOKEN и TELEGRAM_FORUM_CHAT_ID в .env!' -ForegroundColor Yellow
    Start-Process notepad.exe $EnvFile
    exit 1
}

New-Item -ItemType Directory -Path $DataDir -Force | Out-Null

# Устанавливаем путь к портативному браузеру строго внутри этой папки
$env:PLAYWRIGHT_BROWSERS_PATH = $BrowsersPath

Write-Host ''
Write-Host '================================================' -ForegroundColor Cyan
Write-Host '  Запускаю Zalo -> Telegram парсер...' -ForegroundColor Cyan
Write-Host '================================================' -ForegroundColor Cyan

$nodeProc = Start-Process -FilePath 'node' `
    -ArgumentList '--no-warnings', 'src/index.js' `
    -WorkingDirectory $ProjectRoot `
    -RedirectStandardOutput $LogFile `
    -RedirectStandardError $ErrLogFile `
    -WindowStyle Hidden `
    -PassThru

Start-Sleep -Seconds 2

if (-not (Is-ProcessAlive $nodeProc.Id)) {
    Write-Host ''
    Write-Host '  [ОШИБКА] Парсер не смог запуститься. Лог ошибок:' -ForegroundColor Red
    if (Test-Path $ErrLogFile) {
        Get-Content $ErrLogFile -Tail 25 -Encoding UTF8
    }
    Write-Host ''
    exit 1
}

$awakeProc = Start-Process -FilePath 'powershell.exe' `
    -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', $KeepAwakeScript, '-WatchPid', $nodeProc.Id `
    -WorkingDirectory $ProjectRoot `
    -PassThru

$runtimeData = @{
    nodePid   = $nodeProc.Id
    awakePid  = $awakeProc.Id
    startedAt = (Get-Date).ToString('o')
} | ConvertTo-Json

[System.IO.File]::WriteAllText($RuntimeFile, $runtimeData, [System.Text.UTF8Encoding]::new($false))

Write-Host ''
Write-Host '  [ВКЛ] Парсер РАБОТАЕТ!' -ForegroundColor Green
Write-Host "  PID процесса: $($nodeProc.Id)" -ForegroundColor Gray
Write-Host '  Анти-сон Windows активен (экран может гаснуть, система не уснёт).' -ForegroundColor Gray
Write-Host "  Лог: $LogFile" -ForegroundColor Gray
Write-Host ''
Write-Host '  Чтобы ВЫКЛЮЧИТЬ парсер — просто снова запустите ВКЛ_ВЫКЛ_ПАРСЕР.bat' -ForegroundColor Cyan
Write-Host ''
