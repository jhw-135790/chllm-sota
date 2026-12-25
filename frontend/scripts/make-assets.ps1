param(
  [string]$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
)

Add-Type -AssemblyName System.Drawing

$photo = Join-Path $Root 'photo'
$out = Join-Path $Root 'assets'
if (-not (Test-Path -LiteralPath $out)) {
  New-Item -ItemType Directory -Path $out | Out-Null
}

$jpegCodec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() |
  Where-Object { $_.MimeType -eq 'image/jpeg' }
$qualityEncoder = [System.Drawing.Imaging.Encoder]::Quality

function Save-Jpeg {
  param([System.Drawing.Bitmap]$Bitmap, [string]$Path, [int]$Quality = 82)
  $parameters = New-Object System.Drawing.Imaging.EncoderParameters(1)
  $parameters.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter($qualityEncoder, $Quality)
  $Bitmap.Save($Path, $jpegCodec, $parameters)
  $parameters.Dispose()
}

# Crop + proportional resize (max height); alpha is composited onto white.
function Export-Crop {
  param(
    [string]$Source,
    [int]$X, [int]$Y, [int]$W, [int]$H,
    [int]$MaxH,
    [string]$Target,
    [int]$Quality = 82
  )
  $src = [System.Drawing.Bitmap]::FromFile($Source)
  try {
    $scale = if ($MaxH -gt 0 -and $H -gt $MaxH) { $MaxH / [double]$H } else { 1.0 }
    $nw = [int][Math]::Round($W * $scale)
    $nh = [int][Math]::Round($H * $scale)
    $dst = New-Object System.Drawing.Bitmap($nw, $nh, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
    try {
      $g = [System.Drawing.Graphics]::FromImage($dst)
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
      $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
      $g.Clear([System.Drawing.Color]::White)
      $destRect = New-Object System.Drawing.Rectangle(0, 0, $nw, $nh)
      $srcRect = New-Object System.Drawing.Rectangle($X, $Y, $W, $H)
      $g.DrawImage($src, $destRect, $srcRect, [System.Drawing.GraphicsUnit]::Pixel)
      $g.Dispose()
      Save-Jpeg -Bitmap $dst -Path $Target -Quality $Quality
    }
    finally {
      $dst.Dispose()
    }
  }
  finally {
    $src.Dispose()
  }
  Write-Output ("{0}  {1}x{2}" -f (Split-Path $Target -Leaf), $nw, $nh)
}

# ---- Kimi: front view from the turnaround sheet + wallpaper ----
$kimiSheet = Join-Path $photo 'kimi三视图.png'
Export-Crop -Source $kimiSheet -X 118 -Y 40 -W 740 -H 1350 -MaxH 1200 -Target (Join-Path $out 'kimi-portrait.jpg') -Quality 84
Export-Crop -Source $kimiSheet -X 336 -Y 30 -W 300 -H 300 -MaxH 192 -Target (Join-Path $out 'kimi-avatar.jpg') -Quality 86
Copy-Item -LiteralPath (Join-Path $photo 'kimi壁纸.jpg') -Destination (Join-Path $out 'kimi-cover.jpg') -Force
Write-Output 'kimi-cover.jpg  (copied as-is)'

# ---- DeepSeek: full-body illustration ----
$deepseek = Join-Path $photo 'deepseek娘大图形象.jpg'
Export-Crop -Source $deepseek -X 0 -Y 0 -W 1052 -H 1870 -MaxH 1200 -Target (Join-Path $out 'deepseek-portrait.jpg') -Quality 84
Export-Crop -Source $deepseek -X 310 -Y 60 -W 400 -H 400 -MaxH 192 -Target (Join-Path $out 'deepseek-avatar.jpg') -Quality 86
Export-Crop -Source $deepseek -X 0 -Y 0 -W 1052 -H 700 -MaxH 720 -Target (Join-Path $out 'deepseek-cover.jpg') -Quality 82

# ---- MiniMax: full-body illustration + close-up (bottom-right watermark cropped out) ----
$minimax = Join-Path $photo 'nimimax娘大图.jpg'
Export-Crop -Source $minimax -X 0 -Y 0 -W 1052 -H 1870 -MaxH 1200 -Target (Join-Path $out 'minimax-portrait.jpg') -Quality 84
Export-Crop -Source $minimax -X 270 -Y 0 -W 440 -H 440 -MaxH 192 -Target (Join-Path $out 'minimax-avatar.jpg') -Quality 86
Export-Crop -Source (Join-Path $photo 'minimax娘头像.jpg') -X 0 -Y 0 -W 1920 -H 1080 -MaxH 720 -Target (Join-Path $out 'minimax-cover.jpg') -Quality 82

# ---- Author note artwork: keep the original red poster intact ----
$authorArt = Join-Path $photo '作者的话配图.jpg'
Copy-Item -LiteralPath $authorArt -Destination (Join-Path $out 'author-cover.jpg') -Force
Write-Output 'author-cover.jpg  (copied as-is)'
