# Registra el servicio de voz como tarea programada de Windows (igual que la API "Vehiculo IoT API",
# pero con OTRO nombre y OTRO puerto). Arranca con Windows, corre como SYSTEM y escucha solo en 127.0.0.1:8001.
# Ejecutar en PowerShell como Administrador:
#   powershell -ExecutionPolicy Bypass -File deploy\windows\registrar-tarea.ps1
$ErrorActionPreference = "Stop"
$nombre = "Voz IoT 5.3"
$raiz = Resolve-Path (Join-Path $PSScriptRoot "..\..")
$backend = Join-Path $raiz "backend"
$py = Join-Path $backend ".venv\Scripts\python.exe"
$logs = Join-Path $raiz "logs"
if (-not (Test-Path $py)) { throw "Falta el entorno virtual: ejecuta primero deploy\windows\instalar.ps1" }
New-Item -ItemType Directory -Force $logs | Out-Null

# cmd /c para guardar la salida de uvicorn en logs\voz.log (no se guarda audio ni transcripciones).
$comando = "/c set PYTHONUNBUFFERED=1 && cd /d `"$backend`" && `"$py`" -m uvicorn main:app --host 127.0.0.1 --port 8001 --proxy-headers >> `"$logs\voz.log`" 2>&1"
$accion = New-ScheduledTaskAction -Execute "cmd.exe" -Argument $comando -WorkingDirectory $backend
$disparador = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
$ajustes = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew

if (Get-ScheduledTask -TaskName $nombre -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $nombre
    Unregister-ScheduledTask -TaskName $nombre -Confirm:$false
}
# Detener la tarea cierra cmd.exe pero puede dejar vivo a python: se libera el 8001 (solo el proceso de ESTE servicio).
Get-NetTCPConnection -LocalPort 8001 -State Listen -ErrorAction SilentlyContinue |
    ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
Register-ScheduledTask -TaskName $nombre -Action $accion -Trigger $disparador -Principal $principal -Settings $ajustes `
    -Description "Servicio auxiliar de voz (Practica 5.3) en 127.0.0.1:8001. Independiente de la API." | Out-Null
Start-ScheduledTask -TaskName $nombre
# En la EC2 el arranque puede tardar >4 s: se espera hasta 30 s.
$salud = $null
foreach ($i in 1..15) {
    Start-Sleep -Seconds 2
    try { $salud = Invoke-RestMethod -Uri "http://127.0.0.1:8001/voice/health" -TimeoutSec 3; break } catch {}
}

if ($salud) {
    Write-Host "Tarea '$nombre' corriendo. /voice/health:" -ForegroundColor Green
    $salud | ConvertTo-Json -Depth 4
} else {
    Write-Host "La tarea no responde tras 30 s. Revisa $logs\voz.log" -ForegroundColor Yellow
}
