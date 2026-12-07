# Práctica 5.3 · IA para IoT — control por voz

Aplicación web **independiente** que captura voz, la interpreta en español con **IA gratuita (Groq o Gemini)**
y **propone** un comando real del catálogo de la excavadora IoT. El comando solo se envía tras una
**confirmación explícita**, usando las APIs que ya están desplegadas en AWS (FastAPI en EC2 + RDS MySQL + WSS).

- Se agrega un **servicio auxiliar** FastAPI (`POST /voice/interpret`) que **no forma parte de las 21 APIs** y no
  modifica sus contratos, ni RDS, ni CONTROL (4.1), ni las prácticas 5.1 y 5.2. El vehículo físico queda desconectado.
- La IA **solo propone**. El navegador revalida la propuesta, el usuario la confirma y entonces se envía con
  REST. El evento WSS es el observador externo.
- La transcripción, la propuesta de la IA, la aceptación HTTP y el evento WSS son cuatro cosas distintas, y
  ninguna de ellas confirma un movimiento físico.

## Arquitectura

```
Navegador (GitHub Pages, HTTPS)                                       EC2 (Caddy TLS)
┌──────────────────────────────────────────────┐                    ┌──────────────────────────────────┐
│ audio-manager.js  getUserMedia + MediaRecorder│  FormData + Bearer │ /voice/*  → 127.0.0.1:8001       │
│   (MIME comprobado, 8 s, 2 MB, silencio)      │ ─────────────────► │  main.py   auth (GET /api/auth/yo│
│ ai-client.js      Fetch, timeout, errores     │ ◄───────────────── │            de la API existente), │
│                   (propuesta JSON validada)   │                    │            límite, tamaño/MIME/  │
│ command-controller.js  revalida y arbitra:    │                    │            firma/duración        │
│   DESARMADO→LISTO→GRABANDO→INTERPRETANDO→     │                    │  providers.py GroqProvider |     │
│   PROPUESTA→CONFIRMADO / ERROR                │                    │               GeminiProvider     │
│        │ confirmación                         │                    │  schemas.py  Pydantic estricto + │
│        ▼                                      │                    │              reglas propias      │
│ command-adapter.js → api-client.js (REST) ────┼──── POST …/ejecutar│ /api/*, /ws/* → 21 APIs (8000)   │
│ ws-client.js (evento WSS, observador) ◄───────┼──── wss://…/ws/…   │   (sin cambios)                  │
│ ui.js (solo DOM, textContent)                 │                    └──────────────────────────────────┘
└──────────────────────────────────────────────┘
```

`app.js` es el único orquestador. La captura, el proveedor, la interpretación, la validación, el control, REST y WSS
están separados (SRP). Los proveedores son adaptadores intercambiables con la misma interfaz (OCP/DIP), y el envío
local/REST se inyecta en el controlador.

## Árbol de archivos

```
practica-5-3-ia-iot/
├── index.html                  Redirección a frontend/ (GitHub Pages publica la raíz)
├── frontend/
│   ├── index.html              Interfaz (Bootstrap 5.3.3 por CDN con SRI)
│   ├── css/styles.css
│   ├── assets/favicon.svg
│   ├── js/
│   │   ├── app.js              Orquestador
│   │   ├── config.js           Contratos, catálogo autorizado, límites (SIN secretos)
│   │   ├── audio-manager.js    Captura: permisos, MIME, 8 s, 2 MB, onda, liberación de pistas
│   │   ├── ai-client.js        Cliente del servicio auxiliar (FormData, timeout, errores, fallos simulados)
│   │   ├── command-controller.js  Validación de propuestas + estados + pulso + DETENER (puro)
│   │   ├── command-adapter.js  Símbolo → id_comando real; sender REST inyectable (de la 5.2)
│   │   ├── api-client.js       REST de las 21 APIs (de la 5.2, mismo contrato)
│   │   ├── ws-client.js        WSS con ticket, reconexión limitada, filtro por unidad (de la 5.2)
│   │   └── ui.js               Solo DOM
│   └── tests/                  node:test (35 pruebas)
├── backend/                    Servicio auxiliar (entorno virtual propio)
│   ├── main.py                 FastAPI: /voice/health, /voice/interpret, /voice/docs
│   ├── providers.py            GroqProvider (Whisper + chat JSON) y GeminiProvider (audio → JSON)
│   ├── schemas.py              Catálogo autorizado, PropuestaIA (Pydantic estricto), reglas de rechazo
│   ├── audio.py                Tamaño, MIME, firma real, duración (ffprobe), conversión a WAV (ffmpeg)
│   ├── seguridad.py            Validación del token con la API existente + límite de peticiones
│   ├── requirements.txt / requirements-dev.txt
│   ├── .env.example            Variables SIN valores reales
│   └── tests/                  pytest (83 pruebas)
├── docs/
│   ├── despliegue-ec2.md       EC2 Windows: venv, .env, tarea programada, Caddy (HTTPS) y CORS
│   ├── integracion-control.md  Guía de integración futura con CONTROL (4.1), visión y sensores
│   └── pruebas-funcionales.md  Pruebas A–E: esperado vs. observado
├── deploy/windows/          instalar.ps1, registrar-tarea.ps1, reiniciar.ps1 (EC2 Windows)
├── servidor_local.py           Servidor estático en http://localhost:3000 (origen autorizado en CORS)
└── package.json                Solo scripts (sin dependencias)
```

## Contratos reales (backend `vehiculo_iot_api`, OpenAPI v1.2.0)

| Recurso | Valor |
|---|---|
| API HTTPS | `https://vehiculo-iot-itp.duckdns.org` · Swagger en `/docs` |
| WSS | `wss://vehiculo-iot-itp.duckdns.org/ws/vehiculos/{id}?ticket=…` (ticket de un solo uso; en Postman se agrega `&recibir_comandos=1`) |
| Autenticación | `POST /api/auth/login {email,password}` → Bearer (30 min, renovable), guardado en `sessionStorage` |
| Unidad | `GET /api/mis-vehiculos` (comprador/invitado) o `GET /api/vehiculos` (admin) |
| Catálogo | `GET /api/vehiculos/{id}/comandos` → `{comandos:[{id_comando, codigo, nombre, tipo, activo}]}` |
| Enviar comando | `POST /api/vehiculos/{id}/comandos/{id_comando}/ejecutar` (sin body) → `{mensaje, id_solicitud, estado}` |
| DETENER | `POST /api/vehiculos/{id}/detener` → `{mensaje, id_solicitud, estado, demo_cancelada}` |
| Ticket WSS | `POST /api/ws/ticket {id_vehiculo}` → `{ticket, vigencia_s}` |
| Salud | `GET /` (API) · `GET /health/db` (RDS; 503 si RDS no responde) |
| Códigos HTTP | 200/202 aceptado · 401 sesión · 403 rol/permiso · 404 unidad ajena · 409/503 según estado |

### Servicio auxiliar (nuevo, propuesto; no pertenece a las 21 APIs)

| Ruta | Descripción |
|---|---|
| `GET /voice/health` | Sin autenticación ni secretos: proveedores configurados, ffprobe/ffmpeg, límites |
| `POST /voice/interpret` | `multipart/form-data`: `proveedor` (`groq`\|`gemini`) + `audio` (archivo) **o** `texto` (prueba), `duracion_ms` opcional. Bearer obligatorio |
| `GET /voice/docs` | Swagger del servicio (no choca con `/docs` de la API principal) |

Respuesta 200 (propuesta, **no ejecutada**):

```json
{"valido": true, "transcripcion": "levanta el brazo", "codigo": "SUBIR_PALA", "codigo_real": 1,
 "tipo": "movimiento", "duracion_ms": 500, "motivo": null, "proveedor": "groq",
 "modelo": "whisper-large-v3-turbo + openai/gpt-oss-20b", "entrada": "audio",
 "latencia": {"stt_ms": 310, "ia_ms": 420, "total_ms": 760}}
```

Los rechazos (negación, ambigüedad, varias órdenes, silencio, código inventado) también responden **200** con
`valido:false`, `codigo:null` y `motivo`. Los errores responden con `{"detail": {"tipo", "mensaje"}}`: 401 sesión,
413 mayor a 2 MB, 415 MIME o firma no permitidos, 400 duración mayor a 8 s, 429 `limite` (límite propio) o
`cuota` (cuota del proveedor, con `Retry-After`), 502 `json_invalido`/`proveedor`, 503 `config` y 504 `timeout`.

## Frases y códigos reales

| Comando | Código | Tipo | Frases de ejemplo |
|---|---|---|---|
| AVANZAR | 12 | movimiento | “avanza”, “ve hacia delante” |
| RETROCEDER | 10 | movimiento | “retrocede”, “da reversa” |
| ORUGAS_IZQUIERDA | 4 | movimiento | “gira a la izquierda” |
| ORUGAS_DERECHA | 2 | movimiento | “gira a la derecha” |
| CABINA_IZQUIERDA | 11 | movimiento | “gira la cabina a la izquierda”, “torreta a la izquierda” |
| CABINA_DERECHA | 9 | movimiento | “gira la cabina a la derecha” |
| SUBIR_PALA | 1 | movimiento | “sube la pala”, “levanta el brazo” |
| BAJAR_PALA | 3 | movimiento | “baja la pala”, “baja el brazo” |
| LUZ | 8 | toggle | “prende la luz”, “luces” |
| SONIDO | 6 | toggle | “toca el claxon” |
| VELOCIDAD_X2 | 7 | toggle | “velocidad doble” |
| CONTROL_ON_OFF | 5 | toggle | “enciende el control” |
| DETENER | 0 | stop (ruta propia) | “alto”, “detente”, “frena” |

- **Movimientos**: se envía un pulso simulado, es decir, el comando y luego DETENER a los 500 ms, o a los 1000 ms
  si se pide “un poco más”. Una duración fuera de 500–1000 ms se rechaza; no se recorta.
- **El código 13** (demo del firmware) queda excluido.
- **El id_comando** se toma del catálogo real de la unidad según el código. Si la unidad no tiene ese código, la
  propuesta se rechaza.
- **El catálogo** está en `backend/schemas.py` y en `frontend/js/config.js`; una prueba verifica que ambos sean iguales.

## Proveedores de IA gratuitos (tutorial)

Ninguna de las dos claves se publica. Se guardan solo en `backend/.env` (en EC2 o en tu PC), que está en `.gitignore`.
Ambos proveedores tienen cuotas gratuitas **limitadas**, sin garantía de que sigan existiendo. Si llega un 429, la app
lo informa como “cuota agotada” y **no se activa ningún pago**. AWS puede cobrar por su cuenta.

### Groq (por defecto): Whisper + modelo de chat

1. Entra a <https://console.groq.com/keys> con el **Free Plan**. No contrates Developer.
2. Pulsa **Create API Key** y copia la clave en `GROQ_API_KEY`.
3. `GROQ_STT_MODEL=whisper-large-v3-turbo`. Acepta webm, mp4, m4a, ogg y wav. En el plan gratuito permite hasta
   25 MB por archivo, y cada transcripción se cobra como mínimo 10 s.
4. `GROQ_CHAT_MODEL`: un modelo gratuito con modo JSON (`response_format={"type":"json_object"}`). La documentación
   actual usa `openai/gpt-oss-20b` y `llama-3.3-70b-versatile`. **Confirma en la consola** qué modelos ves en tu plan
   y sus límites (Settings → Limits). Con `gpt-oss` usa `GROQ_REASONING_EFFORT=low`.
5. Flujo: `audio.transcriptions.create(file=…, model=…, language="es", response_format="verbose_json")` →
   `chat.completions.create(…, response_format={"type":"json_object"})`. Se usa `verbose_json` en lugar de `json`
   porque trae `duration` y `no_speech_prob`, que sirven para rechazar audio largo o silencio sin gastar la llamada
   al modelo de chat.

### Gemini: audio multimodal directo + JSON

1. Entra a <https://aistudio.google.com/apikey> e inicia sesión. Crea la clave **en un proyecto sin facturación** y
   cópiala en `GEMINI_API_KEY`.
2. `GEMINI_MODEL`: elige en AI Studio un modelo que acepte **audio**, que devuelva **JSON** y que tenga **nivel
   gratuito** en tu cuenta. Revisa la tabla “Free tier” en <https://ai.google.dev/gemini-api/docs/pricing>. Al
   2026-12-07 aparecen gratis, por ejemplo, `gemini-3.5-flash-lite` y `gemini-3.1-flash-lite`.
3. Flujo: `client.models.generate_content(model, contents=[instrucción, types.Part.from_bytes(data, mime_type)],
   config=GenerateContentConfig(response_mime_type="application/json"))`.
4. Gemini documenta `audio/webm`, `ogg`, `wav`, `mp3`, `aac`, `flac` y `m4a`. El `audio/mp4` que graba Safari (iOS)
   se **convierte a WAV en el servidor** con ffmpeg.

### Instrucción común y validación independiente del modelo

La instrucción (`providers.construir_instruccion`) se arma a partir del catálogo y pide **un solo** objeto JSON con
`valido`, `transcripcion`, `codigo`, `duracion_ms` y `motivo`. Además, `schemas.validar_propuesta` aplica sus
propias reglas sin importar lo que diga el modelo:

1. **Tipos**: Pydantic en modo `strict` y `extra=forbid`. `"true"` no cuenta como bool, `500.0` no cuenta como int y
   no se aceptan campos de más.
2. **Catálogo y duración**: el código debe estar en el catálogo autorizado y los movimientos deben durar entre 500 y
   1000 ms.
3. **Transcripción**: la de Whisper manda sobre la que diga el modelo.
4. **Rechazos**: negaciones, varias órdenes, silencio, alucinaciones típicas de Whisper (“Gracias por ver el video”)
   y texto con rutas, SQL o código.
5. **JSON inválido**: si no se puede analizar o no cumple el esquema, responde 502, la app pasa a ERROR y se desarma.

## Ejecución local

```powershell
# 1) Servicio auxiliar (entorno virtual propio, separado de vehiculo_iot_api)
cd backend
python -m venv .venv
.venv\Scripts\activate            # Linux: source .venv/bin/activate
python -m pip install -r requirements-dev.txt
copy .env.example .env            # y llena GROQ_API_KEY / GEMINI_API_KEY
uvicorn main:app --host 127.0.0.1 --port 8001
# Swagger del servicio: http://127.0.0.1:8001/voice/docs  (Authorize → token de POST /api/auth/login)
python -m pytest                  # 81 pruebas, sin red ni cuotas

# 2) Frontend (otra terminal, en la raíz del repo)
python servidor_local.py 3000 localhost   # abre http://localhost:3000/frontend/
npm test                                  # 35 pruebas (Node ≥ 18)
```

- **Puerto 3000**: `http://localhost:3000` ya está autorizado en el CORS de la API y del servicio de voz.
- **URL del servicio**: en localhost el frontend usa `http://localhost:8001`; ya publicado usa
  `https://vehiculo-iot-itp.duckdns.org/voice/…`.
- **Live Server**: también sirve para ver la interfaz, pero su puerto (5500) no está en el CORS.
- **Probar cada proveedor en el servidor primero**: usa `/voice/docs` con `texto`, y luego con un audio corto.
  Nunca lo pruebes desde GitHub Pages sin antes confirmar que el servidor responde.

## Estados y seguridad

`DESARMADO` (inicio) · `LISTO` · `GRABANDO` · `INTERPRETANDO` · `PROPUESTA` · `CONFIRMADO` · `ERROR`

- **Arranque**: la app inicia **desarmada** y en **modo local**. Para grabar o confirmar hay que activar
  “Habilitar control por voz”.
- **Aviso de privacidad**: antes de la primera grabación hay que aceptarlo, porque la voz viaja al proveedor externo.
- **Confirmación**: cada propuesta vigente necesita su confirmación y caduca a los 15 s. Se invalida al grabar de
  nuevo o al cambiar de modo, proveedor o unidad. Si la página se oculta, además se desarma.
- **Un movimiento activo**: durante el pulso no se puede grabar ni confirmar otra orden. Cada confirmación envía una
  sola orden.
- **DETENER** (botón rojo o tecla Escape) va **directo, sin IA**. Cancela la grabación, la IA en vuelo, la propuesta
  y el pulso; ignora las respuestas tardías y no reanuda nada. Si la IA reconoce “alto” o “detente”, detiene sin
  pedir confirmación, porque detener siempre es seguro.
- **Fallos**: un 429, un timeout de la IA, un JSON inválido, la caída del WSS, un fallo REST o la pérdida de red
  pasan la app a **ERROR**. Se invalida todo, se intenta DETENER si REST sigue accesible y hay que hacer un
  **rearme manual**. Nada se reenvía al reconectar.
- **Watchdog**: no se confía en que el navegador cierre la orden. El futuro watchdog y la parada física independiente
  tienen que vivir en el **dispositivo**.

## Compatibilidad Android / iOS

| Plataforma | Notas |
|---|---|
| Android · Chrome | `audio/webm;codecs=opus`. El permiso se pide en el primer Grabar. Si se negó: candado de la URL → Permisos → Micrófono. |
| iOS 14.3+ · Safari | `audio/mp4` (AAC). Groq lo acepta tal cual; para Gemini el servidor lo convierte a WAV con ffmpeg. Si se negó: Ajustes → Safari → Micrófono. |
| Escritorio | Chrome, Edge y Firefox graban webm/ogg. Sin micrófono o sin permiso se abre la **entrada de texto de prueba**, marcada como tal. |
| Sin HTTPS | El micrófono se bloquea (salvo en localhost) y la app lo informa. |

## Publicación

- **Frontend**: GitHub → Settings → Pages → *Deploy from a branch* → `main` / `(root)`. La raíz redirige a
  `frontend/`. Las rutas son relativas y hay `.nojekyll`. El origen `https://80chucho08.github.io` ya está en el CORS
  de la API y del servicio de voz.
- **Servicio auxiliar**: se publica en EC2 detrás del Caddy existente, en `/voice/*` del mismo dominio HTTPS. El
  puerto 8001 solo escucha en 127.0.0.1. Pasos completos en [docs/despliegue-ec2.md](docs/despliegue-ec2.md).

## Checklist de seguridad

- [x] **Secretos**: el repo no lleva claves de IA, AWS ni RDS, ni contraseñas. `.env` está en `.gitignore` y
  `.env.example` va sin valores.
- [x] **Transporte**: HTTPS para la página, la API y la IA, y WSS para los eventos. No hay mixed content.
- [x] **Autenticación del servicio de IA**: usa el mismo Bearer de la API, validado con `GET /api/auth/yo`. En memoria
  solo se guarda un hash del token.
- [x] **Límites de peticiones**: 8 por minuto y 150 por día por usuario, y 15 por minuto en total, para proteger la
  cuota gratuita.
- [x] **Audio**: máximo 2 MB y 8 s, con un MIME permitido y firma real del archivo. Hay timeout de IA. El audio no se
  guarda y el log no incluye la transcripción.
- [x] **Respuesta de la IA**: no se aceptan rutas, SQL ni código. Se usa Pydantic estricto, catálogo y rango, y luego
  se revalida en el navegador.
- [x] **CORS**: solo el origen de Pages y localhost:3000. CORS no reemplaza la autenticación.
- [x] **Interfaz**: los mensajes remotos se escriben con `textContent` y los identificadores se validan.
- [x] **RDS**: el navegador nunca accede a MySQL. RDS aparece como “Sin verificar” si no hay diagnóstico.
- [x] **Privacidad**: el aviso de que la voz se envía al proveedor externo debe aceptarse antes de grabar.

## Integración futura

Ver [docs/integracion-control.md](docs/integracion-control.md). Ahí se describe cómo se reutilizan
`audio-manager.js`, `ai-client.js` y `command-controller.js`, y cómo se usa el adaptador con el cliente REST de
CONTROL. También cubre la selección exclusiva de fuente (joystick, visión, sensores o voz) con DETENER al cambiar, y
el watchdog en el dispositivo.

## Créditos

Navarro Carbajal Jesus Alfonso (22200964) · 2026.
