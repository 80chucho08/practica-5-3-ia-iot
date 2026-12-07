# Despliegue del servicio auxiliar de voz en la EC2 Windows (HTTPS)

El servicio de voz corre en **la misma EC2 Windows** que la API, pero **aparte**:

| | API existente (no se toca) | Servicio de voz (nuevo) |
|---|---|---|
| Carpeta | la de `vehiculo_iot_api` | `practica-5-3-ia-iot` |
| Entorno virtual | el suyo | `backend\.venv` propio |
| `.env` | el suyo | `backend\.env` propio (claves de IA) |
| Proceso | tarea programada `Vehiculo IoT API` | tarea programada `Voz IoT 5.3` |
| Puerto | 8000 | `127.0.0.1:8001` (solo local) |
| Publicación | Caddy | el **mismo** Caddy, ruta `/voice/*` |

**No se abre el puerto 8001** ni en el Security Group ni en el Firewall de Windows. El tráfico de Internet entra solo
por Caddy (443).

Consumo: el reconocimiento de voz y la interpretación se hacen en los servidores de Groq y Gemini. El servicio solo
recibe el audio, lo valida y lo reenvía, así que ocupa unos 80–120 MB de RAM y casi nada de CPU cuando está en reposo.
En una instancia con 1 GB revisa la RAM libre en el Administrador de tareas después de arrancarlo.

> Todo se ejecuta por **Escritorio remoto** en la EC2, en **PowerShell como Administrador**.

## 1. Código, ffmpeg y entorno

```powershell
cd C:\                                   # o la carpeta donde tengas vehiculo_iot_api
git clone https://github.com/80chucho08/practica-5-3-ia-iot.git
cd practica-5-3-ia-iot
```

**ffmpeg / ffprobe** sirven para medir la duración real del audio (límite de 8 s) y para convertir el audio a WAV cuando
se usa Gemini con iPhone:

1. Descarga el **ffmpeg release essentials** (zip) desde la página oficial de ffmpeg (sección Windows → builds de gyan.dev).
2. Descomprímelo y renombra la carpeta a `C:\ffmpeg`. Debe existir `C:\ffmpeg\bin\ffprobe.exe`.
3. En `backend\.env` pon `FFMPEG_DIR=C:\ffmpeg\bin` (después del paso siguiente).

Sin ffmpeg el servicio funciona igual: usa la duración que reporta el navegador y Gemini rechaza el mp4 de iOS.

Instala el entorno (Python, venv, dependencias, `.env` protegido y revisión del puerto):

```powershell
powershell -ExecutionPolicy Bypass -File deploy\windows\instalar.ps1
# si 'python' no está en el PATH, usa el mismo de la API:
# powershell -ExecutionPolicy Bypass -File deploy\windows\instalar.ps1 -Python "C:\ruta\python.exe"
notepad backend\.env      # GROQ_API_KEY, GEMINI_API_KEY, FFMPEG_DIR
```

`.env` existe **solo** en la EC2 (y en tu PC para las pruebas locales). El script deja que solo Administradores y
SYSTEM puedan leerlo. Nunca se sube al repositorio.

**Opcional (recomendado):** como la API está en la misma máquina, el servicio puede validar el token directamente sin
salir a Internet. Así se evita la latencia que causaba el 503. Primero comprueba que la API responde localmente:

```powershell
curl.exe -s -o NUL -w "%{http_code}`n" http://127.0.0.1:8000/health/db     # debe imprimir 200
```

Si imprime 200, pon `API_BASE=http://127.0.0.1:8000` en `backend\.env`. Si no responde, deja el valor del dominio.

## 2. Probar a mano antes de crear la tarea

```powershell
cd backend
.\.venv\Scripts\python.exe -m uvicorn main:app --host 127.0.0.1 --port 8001
```

En **otra** ventana de PowerShell:

```powershell
Invoke-RestMethod http://127.0.0.1:8001/voice/health | ConvertTo-Json -Depth 4     # groq/gemini configurado: true; ffprobe: true

$login = Invoke-RestMethod -Method Post -Uri https://vehiculo-iot-itp.duckdns.org/api/auth/login `
  -ContentType 'application/json' -Body (@{ email = 'TU_CORREO'; password = (Read-Host 'Contraseña') } | ConvertTo-Json)
curl.exe -s -H "Authorization: Bearer $($login.access_token)" -F proveedor=groq   -F "texto=sube la pala" http://127.0.0.1:8001/voice/interpret
curl.exe -s -H "Authorization: Bearer $($login.access_token)" -F proveedor=gemini -F "texto=no avances"   http://127.0.0.1:8001/voice/interpret
```

- **Resultado esperado:** `SUBIR_PALA` con `valido:true` en la primera y `valido:false` (orden negada) en la segunda.
- **Si aparece `429` con `tipo: cuota`:** se agotó la cuota gratuita. **No** actives pagos; espera.
- **Swagger:** abre `http://127.0.0.1:8001/voice/docs` en el navegador de la propia EC2.

Detén uvicorn con **Ctrl+C**.

## 3. Tarea programada (arranca con Windows)

```powershell
cd ..        # raíz de practica-5-3-ia-iot
powershell -ExecutionPolicy Bypass -File deploy\windows\registrar-tarea.ps1
```

El script registra la tarea `Voz IoT 5.3`, que corre como SYSTEM, arranca al iniciar Windows y se reintenta sola si
falla. Luego la arranca y muestra `/voice/health`. La salida queda en `logs\voz.log`, que registra proveedor, usuario,
código y latencia, pero no audio ni transcripciones.

- **Reiniciar solo la voz:**
  ```powershell
  powershell -ExecutionPolicy Bypass -File deploy\windows\reiniciar.ps1
  ```
- **Ver el registro:**
  ```powershell
  Get-Content logs\voz.log -Tail 50
  ```

La tarea `Vehiculo IoT API` no se modifica.

## 4. Caddy: `/voice/*` → 127.0.0.1:8001

Localiza el Caddy que ya corre y su Caddyfile:

```powershell
Get-CimInstance Win32_Process -Filter "Name='caddy.exe'" | Select-Object ExecutablePath, CommandLine
```

`ExecutablePath` es la ruta del ejecutable y `CommandLine` muestra `--config …\Caddyfile`. Si no aparece `--config`, el
Caddyfile está en la misma carpeta que `caddy.exe`.

1. **Haz una copia** del Caddyfile.
2. Ábrelo con `notepad` y **agrega** el bloque `handle /voice/*` dentro del sitio, **antes** de lo que ya existe.
3. No cambies nada más:

```caddyfile
vehiculo-iot-itp.duckdns.org {
    # Servicio auxiliar de voz (Práctica 5.3) — NO es parte de las 21 APIs
    handle /voice/* {
        request_body {
            max_size 3MB
        }
        reverse_proxy 127.0.0.1:8001
    }

    # … lo que ya existía (reverse_proxy a 127.0.0.1:8000, /ws/*, etc.) SIN cambios …
}
```

Valida la configuración y recárgala sin cortar la API (sustituye las rutas por las del paso anterior):

```powershell
& "C:\ruta\caddy.exe" validate --config "C:\ruta\Caddyfile"
& "C:\ruta\caddy.exe" reload   --config "C:\ruta\Caddyfile"
```

`reload` aplica el cambio en caliente a través de la API de administración local de Caddy, así que no se reinicia el
proceso. Si `validate` falla, restaura la copia.

Verifica desde tu PC o tu celular:

```powershell
curl.exe -s https://vehiculo-iot-itp.duckdns.org/voice/health
curl.exe -s -o NUL -w "%{http_code}`n" https://vehiculo-iot-itp.duckdns.org/health/db
```

La primera prueba usa el mismo certificado TLS del dominio. La segunda comprueba que la API sigue respondiendo y debe
dar 200.

## 5. CORS

Lo controla `CORS_ORIGENES` en el `.env` del servicio. Por defecto vale
`https://80chucho08.github.io,http://localhost:3000,http://127.0.0.1:3000`. Se autoriza solo el **origen**, sin la
subruta del repo. El CORS de la API principal **no se toca**. CORS no reemplaza la autenticación: cada petición
necesita el Bearer.

## 6. Actualizar después de un push

```powershell
cd C:\practica-5-3-ia-iot
git pull
.\backend\.venv\Scripts\python.exe -m pip install -r backend\requirements.txt --quiet
powershell -ExecutionPolicy Bypass -File deploy\windows\reiniciar.ps1
```

## Costos

Groq y Gemini se usan en sus planes gratuitos, sin facturación. El límite propio del servicio (8 por minuto y 150 por
día por usuario, 15 por minuto en total) protege esas cuotas. La EC2, el tráfico y RDS sí pueden generar costos de
AWS independientes de la IA, pero el servicio de voz no agrega instancias ni puertos.
