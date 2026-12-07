# Instala el servicio auxiliar de voz (Practica 5.3) en la EC2 Windows, junto a la API existente.
# No toca la API, su tarea programada, su .env ni RDS. Ejecutar en PowerShell como Administrador:
#   powershell -ExecutionPolicy Bypass -File deploy\windows\instalar.ps1
# Opcional: -Python "C:\ruta\python.exe" si 'python' no esta en el PATH.
param([string]$Python = "python")

$ErrorActionPreference = "Stop"
$raiz = Resolve-Path (Join-Path $PSScriptRoot "..\..")
$backend = Join-Path $raiz "backend"
$venv = Join-Path $backend ".venv"
$envFile = Join-Path $backend ".env"

Write-Host "== Python" -ForegroundColor Cyan
& $Python --version
if ($LASTEXITCODE -ne 0) { throw "No se encontro Python. Usa -Python con la ruta del python.exe de la API." }

Write-Host "== Entorno virtual propio (separado del de la API)" -ForegroundColor Cyan
if (-not (Test-Path (Join-Path $venv "Scripts\python.exe"))) { & $Python -m venv $venv }
$py = Join-Path $venv "Scripts\python.exe"
& $py -m pip install --upgrade pip --quiet
& $py -m pip install -r (Join-Path $backend "requirements.txt") --quiet
if ($LASTEXITCODE -ne 0) { throw "Fallo pip install" }

Write-Host "== .env" -ForegroundColor Cyan
if (-not (Test-Path $envFile)) {
    Copy-Item (Join-Path $backend ".env.example") $envFile
    Write-Host "Se creo backend\.env desde .env.example. Editalo y pon tus claves (notepad backend\.env)." -ForegroundColor Yellow
} else {
    Write-Host "backend\.env ya existe: no se modifica."
}
# Solo Administradores y SYSTEM pueden leer el .env (contiene las claves de IA).
icacls $envFile /inheritance:r /grant:r "*S-1-5-32-544:F" "*S-1-5-18:F" | Out-Null

Write-Host "== ffmpeg / ffprobe" -ForegroundColor Cyan
$ffdir = (Get-Content $envFile | Where-Object { $_ -match '^FFMPEG_DIR=' }) -replace '^FFMPEG_DIR=', ''
$ffprobe = if ($ffdir) { Join-Path $ffdir "ffprobe.exe" } else { (Get-Command ffprobe -ErrorAction SilentlyContinue).Source }
if ($ffprobe -and (Test-Path $ffprobe)) { Write-Host "ffprobe: $ffprobe" }
else { Write-Host "ffprobe NO encontrado: descomprime ffmpeg en C:\ffmpeg y pon FFMPEG_DIR=C:\ffmpeg\bin en backend\.env" -ForegroundColor Yellow }

Write-Host "== Puerto 8001" -ForegroundColor Cyan
$ocupado = Get-NetTCPConnection -LocalPort 8001 -State Listen -ErrorAction SilentlyContinue
if ($ocupado) { Write-Host "El puerto 8001 ya esta en uso (PID $($ocupado.OwningProcess -join ', '))." -ForegroundColor Yellow }
else { Write-Host "Libre." }

Write-Host "`nListo. Siguiente: probar a mano (docs\despliegue-ec2.md, paso 3) y luego registrar-tarea.ps1" -ForegroundColor Green
