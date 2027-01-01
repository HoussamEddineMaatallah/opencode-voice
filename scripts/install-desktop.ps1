# Cree le raccourci "OpenCode Voice" sur le Bureau et dans le menu Demarrer.
# Usage : .\scripts\install-desktop.ps1 [-ProjectDir C:\chemin\vers\projet]
param([string]$ProjectDir)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $ProjectDir) { $ProjectDir = $root }
$ProjectDir = (Resolve-Path $ProjectDir).Path
$node = (Get-Command node).Source

# Icone
Add-Type -AssemblyName System.Drawing
$dataDir = Join-Path $env:LOCALAPPDATA 'OpenCodeVoice'
New-Item -ItemType Directory -Force $dataDir | Out-Null
$iconPath = Join-Path $dataDir 'icon.ico'

$size = 256
$bmp = New-Object System.Drawing.Bitmap $size, $size
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = 'AntiAlias'
$rect = New-Object System.Drawing.Rectangle 8, 8, 240, 240
$fill = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, ([System.Drawing.Color]::FromArgb(155, 140, 255)), ([System.Drawing.Color]::FromArgb(34, 211, 238)), 45
$g.FillEllipse($fill, $rect)

$pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::White), 16
$pen.StartCap = 'Round'
$pen.EndCap = 'Round'
$g.FillEllipse([System.Drawing.Brushes]::White, 100, 54, 56, 56)
$g.FillRectangle([System.Drawing.Brushes]::White, 100, 82, 56, 42)
$g.FillEllipse([System.Drawing.Brushes]::White, 100, 96, 56, 56)
$g.DrawArc($pen, 72, 66, 112, 112, 0, 180)
$g.DrawLine($pen, 128, 178, 128, 206)
$g.Dispose()

# Un fichier .ico peut contenir directement une image PNG.
$png = New-Object System.IO.MemoryStream
$bmp.Save($png, [System.Drawing.Imaging.ImageFormat]::Png)
$bytes = $png.ToArray()
$out = New-Object System.IO.MemoryStream
$w = New-Object System.IO.BinaryWriter $out
$w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]1)
$w.Write([byte]0); $w.Write([byte]0); $w.Write([byte]0); $w.Write([byte]0)
$w.Write([uint16]1); $w.Write([uint16]32)
$w.Write([uint32]$bytes.Length); $w.Write([uint32]22)
$w.Write($bytes)
[System.IO.File]::WriteAllBytes($iconPath, $out.ToArray())
$bmp.Dispose()

# Raccourcis (conhost --headless evite la fenetre de terminal)
$shell = New-Object -ComObject WScript.Shell
foreach ($folder in @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'))) {
    $link = $shell.CreateShortcut((Join-Path $folder 'OpenCode Voice.lnk'))
    $link.TargetPath = Join-Path $env:SystemRoot 'System32\conhost.exe'
    $link.Arguments = "--headless `"$node`" `"$(Join-Path $root 'desktop.mjs')`""
    $link.WorkingDirectory = $ProjectDir
    $link.IconLocation = $iconPath
    $link.Description = 'Appels vocaux avec OpenCode'
    $link.Save()
    Write-Host "Raccourci cree : $($link.FullName)"
}
