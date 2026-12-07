# Reinicia SOLO el servicio de voz (no toca la tarea "Vehiculo IoT API"). Como Administrador:
#   powershell -ExecutionPolicy Bypass -File deploy\windows\reiniciar.ps1
$nombre = "Voz IoT 5.3"
Stop-ScheduledTask -TaskName $nombre -ErrorAction SilentlyContinue
Get-NetTCPConnection -LocalPort 8001 -State Listen -ErrorAction SilentlyContinue |
    ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 1
Start-ScheduledTask -TaskName $nombre
# En la EC2 el arranque puede tardar >4 s: se espera hasta 30 s.
$salud = $null
foreach ($i in 1..15) {
    Start-Sleep -Seconds 2
    try { $salud = Invoke-RestMethod -Uri "http://127.0.0.1:8001/voice/health" -TimeoutSec 3; break } catch {}
}
if ($salud) { $salud | ConvertTo-Json -Depth 4 }
else { Write-Host "No responde tras 30 s. Revisa logs\voz.log" -ForegroundColor Yellow }
