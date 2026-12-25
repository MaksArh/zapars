param(
    [Parameter(Mandatory = $true)]
    [string]$OutPath
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

function New-RoundedRectPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $r * 2
    $path.AddArc($x, $y, $d, $d, 180, 90)
    $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

function Render-IconPng([int]$size) {
    $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.Clear([System.Drawing.Color]::Transparent)

    $pad = [float]($size * 0.05)
    $w = [float]($size - $pad * 2)
    $radius = [float]($size * 0.22)
    $bgPath = New-RoundedRectPath $pad $pad $w $w $radius

    $rect = New-Object System.Drawing.RectangleF($pad, $pad, $w, $w)
    $grad = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        $rect,
        [System.Drawing.Color]::FromArgb(255, 0, 128, 224),
        [System.Drawing.Color]::FromArgb(255, 16, 185, 129),
        [System.Drawing.Drawing2D.LinearGradientMode]::ForwardDiagonal
    )
    $g.FillPath($grad, $bgPath)

    # White house silhouette
    $whiteBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
    $roof = @(
        (New-Object System.Drawing.PointF([float]($size * 0.50), [float]($size * 0.19))),
        (New-Object System.Drawing.PointF([float]($size * 0.80), [float]($size * 0.45))),
        (New-Object System.Drawing.PointF([float]($size * 0.20), [float]($size * 0.45)))
    )
    $g.FillPolygon($whiteBrush, $roof)

    $bodyPath = New-RoundedRectPath ([float]($size * 0.28)) ([float]($size * 0.42)) ([float]($size * 0.44)) ([float]($size * 0.36)) ([float]($size * 0.05))
    $g.FillPath($whiteBrush, $bodyPath)

    # Door cut-in accent
    $doorBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 14, 148, 175))
    $doorPath = New-RoundedRectPath ([float]($size * 0.43)) ([float]($size * 0.56)) ([float]($size * 0.14)) ([float]($size * 0.22)) ([float]($size * 0.03))
    $g.FillPath($doorBrush, $doorPath)

    # Small Telegram-style green status dot badge
    $dotSize = [float]($size * 0.24)
    $dotX = [float]($size * 0.68)
    $dotY = [float]($size * 0.68)
    $g.FillEllipse($whiteBrush, $dotX - [float]($size * 0.03), $dotY - [float]($size * 0.03), $dotSize + [float]($size * 0.06), $dotSize + [float]($size * 0.06))
    $accentBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 34, 197, 94))
    $g.FillEllipse($accentBrush, $dotX, $dotY, $dotSize, $dotSize)

    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $bytes = $ms.ToArray()

    $accentBrush.Dispose()
    $doorBrush.Dispose()
    $whiteBrush.Dispose()
    $doorPath.Dispose()
    $bodyPath.Dispose()
    $grad.Dispose()
    $bgPath.Dispose()
    $g.Dispose()
    $bmp.Dispose()
    $ms.Dispose()
    return ,$bytes
}

$sizes = @(16, 32, 48, 256)
$images = @()
foreach ($s in $sizes) {
    $images += ,(Render-IconPng $s)
}

$dir = Split-Path -Parent $OutPath
if ($dir -and -not (Test-Path $dir)) {
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
}

$fs = [System.IO.File]::Open($OutPath, [System.IO.FileMode]::Create)
$bw = New-Object System.IO.BinaryWriter($fs)

# ICONDIR header
$bw.Write([uint16]0)
$bw.Write([uint16]1)
$bw.Write([uint16]$sizes.Count)

$offset = 6 + (16 * $sizes.Count)
for ($i = 0; $i -lt $sizes.Count; $i++) {
    $s = $sizes[$i]
    $data = $images[$i]
    $bSize = if ($s -ge 256) { [byte]0 } else { [byte]$s }
    $bw.Write($bSize)          # width
    $bw.Write($bSize)          # height
    $bw.Write([byte]0)         # color count
    $bw.Write([byte]0)         # reserved
    $bw.Write([uint16]1)       # planes
    $bw.Write([uint16]32)      # bpp
    $bw.Write([uint32]$data.Length)
    $bw.Write([uint32]$offset)
    $offset += $data.Length
}

for ($i = 0; $i -lt $sizes.Count; $i++) {
    $bw.Write($images[$i])
}

$bw.Flush()
$bw.Close()
$fs.Close()
Write-Host "Icon generated: $OutPath ($((Get-Item $OutPath).Length) bytes)" -ForegroundColor Green
