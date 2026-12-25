$ErrorActionPreference = 'Stop'

$GuiDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RootDir = Split-Path -Parent $GuiDir
$CscPath = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'

if (-not (Test-Path $CscPath)) {
    throw "csc.exe not found at $CscPath"
}

$IconPath = Join-Path $GuiDir 'app.ico'
$IconGen = Join-Path $GuiDir 'generate-icon.ps1'
if (-not (Test-Path $IconPath)) {
    Write-Host 'Generating app.ico...' -ForegroundColor Cyan
    & $IconGen -OutPath $IconPath
}

$SourcePath = Join-Path $GuiDir 'ZaloRealtor.cs'
$ManifestPath = Join-Path $GuiDir 'app.manifest'
$OutExe = Join-Path $RootDir 'ZaloRealtor.exe'

Write-Host 'Compiling ZaloRealtor.exe (AnyCPU WinForms)...' -ForegroundColor Cyan
& $CscPath `
    /nologo `
    /target:winexe `
    /platform:anycpu `
    /optimize+ `
    /utf8output `
    /codepage:65001 `
    /win32manifest:$ManifestPath `
    /win32icon:$IconPath `
    /reference:System.dll `
    /reference:System.Core.dll `
    /reference:System.Drawing.dll `
    /reference:System.Windows.Forms.dll `
    /out:$OutExe `
    $SourcePath

if ($LASTEXITCODE -ne 0) {
    throw "Compilation failed with exit code $LASTEXITCODE"
}

Write-Host "Built: $OutExe ($((Get-Item $OutExe).Length) bytes)" -ForegroundColor Green
