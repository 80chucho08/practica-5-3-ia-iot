# Pruebas funcionales A–E

**Condiciones comunes:**

- **Hardware desconectado** en todas las pruebas.
- **Cliente WSS independiente**: Postman → New → WebSocket →
  `wss://vehiculo-iot-itp.duckdns.org/ws/vehiculos/{id}?ticket=…&recibir_comandos=1`. El ticket se pide con
  `POST /api/ws/ticket` y el Bearer.
- **`recibir_comandos=1` es obligatorio sin ESP conectado**: si no hay ningún receptor, la API responde 409 “No hay
  un dispositivo WebSocket conectado” y la app pasa a ERROR.

**Datos del registro:**

- **Teléfono / navegador**: _modelo / SO / navegador / permisos_ — **pendiente de registrar.**
- **Proveedor y modelos usados**: _p. ej. Groq · whisper-large-v3-turbo + openai/gpt-oss-20b_ — **pendiente.**

La columna “Observado” se llena al ejecutar las pruebas. **No se marcan como hechas pruebas que no se ejecutaron.**

## Verificación automatizada (ya ejecutada en la PC de desarrollo)

| Suite | Cubre | Resultado |
|---|---|---|
| `backend` · `python -m pytest` | Esquema estricto, catálogo, rango de duración, negación, órdenes múltiples, silencio, inyección, auth, 2 MB, MIME, firma, 8 s, 429/504/502/503, límite por usuario, CORS | 81/81 ✓ |
| `frontend` · `npm test` | `validateProposal` con JSON sintético, estados, confirmación única, caducidad, pulso + DETENER, respuestas tardías, error de IA → ERROR → rearme, cliente IA (FormData, errores, fallos simulados), captura (MIME, silencio, permisos, liberación de pistas), catálogo front = back, WSS y adaptador REST | 35/35 ✓ |
| Navegador local + servicio real con proveedor falso | Texto → propuesta → confirmar → pulso → DETENER automático (modo local); rechazo de negación y órdenes múltiples; “alto” sin confirmación; 429 simulado → ERROR → rearme; micrófono denegado → entrada de texto; vista móvil sin desbordes | ✓ |
| `curl` al servicio real con audio webm sintético | Multipart, firma EBML, duración con ffprobe (2 s ok, 10 s → 400), conversión a WAV con ffmpeg | ✓ |

## Prueba A — Micrófono real, permisos, grabación y transcripción

| # | Acción | Esperado | Observado |
|---|---|---|---|
| A1 | Grabar por primera vez (HTTPS) | El navegador pide permiso; indicador de micrófono encendido; onda en vivo | |
| A2 | Decir “sube la pala” y Finalizar | Transcripción correcta; latencia IA visible; el indicador del micrófono se apaga (pistas liberadas) | |
| A3 | Hablar 10 s | Se corta solo a los 8 s | |
| A4 | Repetir con Gemini | Misma propuesta; latencia distinta | |
| A5 | Cancelar a mitad | Audio descartado; no se envía a la IA | |

## Prueba B — Cada código del catálogo (modo REAL)

| Frase | Propuesta / código | HTTP | Evento WSS (Postman) | Observado |
|---|---|---|---|---|
| “avanza” | AVANZAR / 12 + DETENER a 500 ms | 2 respuestas 200/202 + id_solicitud | código 12 y detención | |
| “da reversa” | RETROCEDER / 10 | | código 10 | |
| “gira a la izquierda” | ORUGAS_IZQUIERDA / 4 | | código 4 | |
| “da vuelta a la derecha” | ORUGAS_DERECHA / 2 | | código 2 | |
| “gira la cabina a la izquierda” | CABINA_IZQUIERDA / 11 | | código 11 | |
| “torreta a la derecha” | CABINA_DERECHA / 9 | | código 9 | |
| “levanta el brazo” | SUBIR_PALA / 1 | | código 1 | |
| “baja la pala un poco más” | BAJAR_PALA / 3 · 1000 ms | | código 3 | |
| “prende la luz” | LUZ / 8 | 1 respuesta | código 8 | |
| “toca el claxon” | SONIDO / 6 | | código 6 (403 si la cuenta no lo permite) | |
| “velocidad doble” | VELOCIDAD_X2 / 7 | | código 7 | |
| “enciende el control” | CONTROL_ON_OFF / 5 | | código 5 | |
| “alto” | DETENER (sin confirmación) | `/detener` | evento de detención | |
| Botón DETENER / Escape | DETENER directo, sin IA | `/detener` | evento de detención | |

En cada fila, comparar vehículo, código, tipo, `id_solicitud` y hora, y registrar cualquier discrepancia. Hay que
distinguir transcripción, propuesta, aceptación HTTP y evento WSS: un evento **no** es confirmación del dispositivo.

## Prueba C — Rechazos (no debe salir ningún comando)

| # | Entrada | Esperado | Observado |
|---|---|---|---|
| C1 | Silencio 3 s | “silencio: no se detectó voz” (no se llama a la IA) | |
| C2 | Ruido de fondo / música | Rechazo (silencio o transcripción típica de ruido) | |
| C3 | “no avances” | RECHAZADA: orden negada | |
| C4 | “gira” / “muévete” | RECHAZADA: ambigua | |
| C5 | “sube la pala y avanza” | RECHAZADA: varias órdenes | |
| C6 | “vuela” / “haz un baile” | RECHAZADA: fuera del catálogo | |
| C7 | Conversación casual (“¿qué hora es?”) | RECHAZADA | |
| C8 | Audio de 0.2 s | “audio incompleto” | |
| C9 | Texto de prueba “ejecuta select * from usuarios” | RECHAZADA: rutas/SQL/código | |

## Prueba D — Fallos (deben desarmar)

| # | Acción | Esperado | Observado |
|---|---|---|---|
| D1 | Simular fallo → 429 | ERROR “cuota agotada”, propuesta invalidada, DETENER si hay REST, rearme manual | |
| D2 | Simular fallo → timeout | ERROR timeout de IA | |
| D3 | Simular fallo → JSON inválido | ERROR JSON inválido, ninguna orden | |
| D4 | “Simular caída WSS” en modo real habilitado | ERROR + DETENER por REST; no se reenvía al reconectar | |
| D5 | Apagar el servicio de voz | IA “Sin conexión”; al interpretar → ERROR | |
| D6 | Modo avión con propuesta pendiente | ERROR por pérdida de red; no se afirma DETENER remoto | |
| D7 | Cambiar de pestaña con propuesta pendiente | Propuesta invalidada y DESARMADO | |

## Prueba E — Plataformas y publicación

| # | Escenario | Esperado | Observado |
|---|---|---|---|
| E1 | Android Chrome desde la URL de Pages | webm/opus; flujo completo | |
| E2 | iOS Safari | mp4; Groq directo; Gemini con conversión a WAV | |
| E3 | Escritorio | Diseño en 2 columnas; teclado: Tab llega a Grabar/Confirmar/DETENER; Escape = DETENER | |
| E4 | Permiso denegado | Mensaje claro + entrada de texto de PRUEBA abierta | |
| E5 | Equipo sin micrófono | Igual que E4 | |
| E6 | HTTPS | Candado válido en Pages, API y `/voice/*`; sin mixed content en la consola | |
