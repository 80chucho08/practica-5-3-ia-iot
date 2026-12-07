# Reinicia SOLO el servicio de voz (no toca la tarea "Vehiculo IoT API"). Como Administrador:
#   powershell -ExecutionPolicy Bypass -File deploy\windows\reiniciar.ps1
$nombre = "Voz IoT 5.3"
Stop-ScheduledTask -TaskName $nombre -ErrorAction SilentlyContinue
Get-NetTCPConnection -LocalPort 8001 -State Listen -ErrorAction SilentlyContinue |
    ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 1
Start-ScheduledTask -TaskName $nombre
Start-Sleep -Seconds 4
try { Invoke-RestMethod -Uri "http://127.0.0.1:8001/voice/health" -TimeoutSec 5 | ConvertTo-Json -Depth 4 }
catch { Write-Host "No responde todavia. Revisa logs\voz.log" -ForegroundColor Yellow }
