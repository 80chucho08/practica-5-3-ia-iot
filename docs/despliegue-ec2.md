# Despliegue del servicio auxiliar de voz en EC2 (HTTPS)

El servicio auxiliar corre **aparte** de las 21 APIs: tiene su propia carpeta, su propio entorno virtual, su propio
`.env` y su propio proceso, y escucha en `127.0.0.1:8001`. Para publicarlo se usa el **Caddy que ya existe**
(TLS de `vehiculo-iot-itp.duckdns.org`). Caddy enruta `/voice/*` al servicio y deja todo lo demás igual. **No se
abre el puerto 8001 en el Security Group.**

> Antes de empezar: la instancia EC2 debe estar encendida y `https://vehiculo-iot-itp.duckdns.org/` debe responder.

## 1. Código y entorno virtual

```bash
ssh -i tu-llave.pem ubuntu@<ip-o-dominio>
sudo apt update && sudo apt install -y ffmpeg python3-venv     # ffprobe/ffmpeg: duración real y conversión a WAV
git clone https://github.com/80chucho08/practica-5-3-ia-iot.git ~/practica-5-3-ia-iot
cd ~/practica-5-3-ia-iot/backend
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
cp .env.example .env
nano .env            # GROQ_API_KEY, GROQ_CHAT_MODEL, GEMINI_API_KEY, GEMINI_MODEL
chmod 600 .env
```

`.env` existe **solo** en la EC2 (y en tu PC para las pruebas locales). Nunca se sube al repositorio.

## 2. Probar cada proveedor en el servidor (antes que nada)

```bash
uvicorn main:app --host 127.0.0.1 --port 8001
# en otra sesión SSH:
curl -s http://127.0.0.1:8001/voice/health | python3 -m json.tool          # configurado: true en ambos
TOKEN=$(curl -s -X POST https://vehiculo-iot-itp.duckdns.org/api/auth/login \
  -H 'Content-Type: application/json' -d '{"email":"…","password":"…"}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["access_token"])')
curl -s -H "Authorization: Bearer $TOKEN" -F proveedor=groq   -F texto="sube la pala" http://127.0.0.1:8001/voice/interpret
curl -s -H "Authorization: Bearer $TOKEN" -F proveedor=gemini -F texto="no avances"   http://127.0.0.1:8001/voice/interpret
```

- **Resultado esperado**: `SUBIR_PALA` con `valido:true` en la primera y `valido:false` (“orden negada”) en la segunda.
- **Si aparece `429` con `tipo: cuota`**: la cuota gratuita se agotó. **No** actives pagos; espera.
- **Para revisar el Swagger** (`/voice/docs`) desde tu PC sin exponer el puerto, usa un túnel:
  `ssh -L 8001:127.0.0.1:8001 ubuntu@…` y abre `http://localhost:8001/voice/docs`.

## 3. Servicio systemd

`/etc/systemd/system/voz-iot.service`:

```ini
[Unit]
Description=Servicio auxiliar de voz (Practica 5.3)
After=network-online.target

[Service]
User=ubuntu
WorkingDirectory=/home/ubuntu/practica-5-3-ia-iot/backend
ExecStart=/home/ubuntu/practica-5-3-ia-iot/backend/.venv/bin/uvicorn main:app --host 127.0.0.1 --port 8001 --proxy-headers
Restart=on-failure
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now voz-iot
sudo systemctl status voz-iot --no-pager
journalctl -u voz-iot -n 50 --no-pager     # registra proveedor, usuario, código y latencia; no guarda audio ni transcripciones
```

## 4. Caddy: `/voice/*` → 127.0.0.1:8001

Edita el `Caddyfile` existente (normalmente `/etc/caddy/Caddyfile`). **Agrega** el bloque `handle /voice/*` antes
del proxy actual y no cambies lo demás:

```caddyfile
vehiculo-iot-itp.duckdns.org {
    # Servicio auxiliar de voz (Práctica 5.3) — NO es parte de las 21 APIs
    handle /voice/* {
        request_body {
            max_size 3MB
        }
        reverse_proxy 127.0.0.1:8001
    }

    # … lo que ya existía (API principal en 127.0.0.1:8000, /ws/*, etc.) sin cambios …
}
```

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
curl -s https://vehiculo-iot-itp.duckdns.org/voice/health          # mismo certificado TLS del dominio
curl -s -o /dev/null -w '%{http_code}\n' https://vehiculo-iot-itp.duckdns.org/   # la API principal sigue respondiendo
```

## 5. CORS

Lo controla `CORS_ORIGENES` en el `.env` del servicio. Por defecto vale
`https://80chucho08.github.io,http://localhost:3000,http://127.0.0.1:3000`. Se autoriza solo el **origen**, sin la
subruta del repo. El CORS de la API principal **no se toca**, porque ese origen ya está autorizado ahí. CORS no
reemplaza la autenticación: cada petición necesita el Bearer.

## 6. Actualizar

```bash
cd ~/practica-5-3-ia-iot && git pull
source backend/.venv/bin/activate && python -m pip install -r backend/requirements.txt
sudo systemctl restart voz-iot
```

## Costos

Groq y Gemini se usan en sus planes gratuitos, sin facturación. El límite propio del servicio (8 por minuto y 150 por
día por usuario, 15 por minuto en total) protege esas cuotas. La EC2, el tráfico y RDS sí pueden generar costos de
AWS independientes de la IA.
