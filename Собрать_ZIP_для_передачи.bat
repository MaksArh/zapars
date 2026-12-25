@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo Собираю чистый ZIP-архив для передачи (без node_modules, browsers, data и .env)...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$root = (Get-Location).Path; " ^
  "$stage = Join-Path $env:TEMP ('zalo-tg-realtor-pkg-' + [guid]::NewGuid().ToString('N')); " ^
  "$outZip = Join-Path $root 'zalo-tg-realtor-portable.zip'; " ^
  "if (Test-Path $outZip) { Remove-Item $outZip -Force }; " ^
  "New-Item -ItemType Directory -Path $stage -Force | Out-Null; " ^
  "$exclude = @('node_modules', 'browsers', 'data', '.git', '.env', 'zalo-tg-realtor-portable.zip'); " ^
  "Get-ChildItem -Path $root -Force | Where-Object { $exclude -notcontains $_.Name -and $_.Extension -ne '.zip' } | ForEach-Object { Copy-Item $_.FullName -Destination (Join-Path $stage $_.Name) -Recurse -Force }; " ^
  "Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $outZip -Force; " ^
  "Remove-Item $stage -Recurse -Force; " ^
  "Write-Host ('[OK] Готово: ' + $outZip) -ForegroundColor Green"
echo.
pause
