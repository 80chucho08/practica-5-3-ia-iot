# Guía de integración futura con CONTROL (4.1)

Esta práctica **no modifica CONTROL** (`vehiculo_iot_front/control-iot`). Esta guía describe cómo incorporar
después la voz junto al joystick, la visión por computadora (5.1) y los sensores (5.2), sin duplicar contratos ni
lógica.

## 1. Qué se copia y qué no

| Módulo de esta práctica | En CONTROL | Motivo |
|---|---|---|
| `audio-manager.js` | se copia → `assets/js/voz/` | sin DOM; `env` inyectable (navigator, MediaRecorder) |
| `ai-client.js` | se copia → `assets/js/voz/` | sin DOM; recibe `getToken` y `fetchImpl` |
| `command-controller.js` (`validateProposal`, `createVoiceController`) | se copia → `assets/js/voz/` | puro: recibe un *sender* inyectado |
| `command-adapter.js` | ya existe en 5.1/5.2: **un solo** adaptador compartido | símbolo → `id_comando` por código |
| `SYMBOLS`, `VOICE_CONFIG`, `CONTROL_CONFIG`, `VOICE_ROUTES` | se agregan a `core/config.js` | una sola fuente de configuración |
| `api-client.js`, `ws-client.js` | **no** se copian | CONTROL ya tiene `core/api.js`, `core/sesion.js` y `core/ws.js` |
| `ui.js`, `app.js` | **no** se copian; se escribe `voz/main.js` | la interfaz de CONTROL es otra |
| `backend/` (servicio auxiliar) | **no** cambia | sigue en `/voice/*`, separado de las 21 APIs |

## 2. Adaptador con el cliente REST de CONTROL

```js
// assets/js/voz/main.js (CONTROL)
import { request } from '../core/api.js';
import { obtenerToken } from '../core/sesion.js';
import { ROUTES, HTTP_METHODS, SYMBOLS, CONTROL_CONFIG, VOICE_CONFIG, VOICE_ROUTES, API_BASE } from '../core/config.js';
import { createRestSender, mapSymbolsToCatalog } from '../cv/command-adapter.js';
import { createAudioManager, classifyRecording } from './audio-manager.js';
import { createAiClient } from './ai-client.js';
import { createVoiceController } from './command-controller.js';

const catalogo = (await request(ROUTES.commands)).comandos.filter((c) => (c.tipo ?? 'fabrica') === 'fabrica');
const { map } = mapSymbolsToCatalog(SYMBOLS, catalogo);
const sender = createRestSender({
  execute: (id) => request(ROUTES.executeCommand(id), { method: HTTP_METHODS.executeCommand }),
  stop: () => request(ROUTES.stop, { method: HTTP_METHODS.stop }),
  catalogMap: map
});
const voz = createVoiceController({ config: CONTROL_CONFIG, symbols: SYMBOLS });
voz.setSender(sender);
const ai = createAiClient({ baseUrl: API_BASE, routes: VOICE_ROUTES, getToken: obtenerToken, timeoutMs: 25000 });
const audio = createAudioManager({ config: VOICE_CONFIG });
```

Así no se duplican contratos: el adaptador solo traduce `símbolo → id_comando`, y la ruta y el método salen del
`core/config.js` de CONTROL.

## 3. Selección exclusiva de la fuente de control

| Regla | Detalle |
|---|---|
| Una sola fuente activa | Selector `joystick | visión | sensores | voz`; solo la fuente elegida puede tener un *sender* asignado |
| DETENER al cambiar | Al cambiar de fuente: `fuenteAnterior.disarm('cambio de fuente')` → DETENER por REST → la nueva fuente queda **DESARMADA** |
| Sin mezcla | La voz no puede “corregir” un gesto en curso: mientras otra fuente tiene un movimiento activo, el botón Grabar queda deshabilitado |
| DETENER global | Un solo botón DETENER (y Escape) llama a `stop()` de la fuente activa **y** a la ruta `/detener`, aunque ninguna esté armada |
| Errores | ERROR en cualquier fuente desarma todas; el rearme es manual y por fuente |
| Voz + otras fuentes | La voz es **por propuesta + confirmación**, no continua; combina bien con joystick para órdenes discretas (luz, sonido, velocidad) |

## 4. Watchdog y parada física (requisito para conectar hardware)

- **Pulsos en el dispositivo**: hoy el pulso de 500–1000 ms lo termina el navegador con un DETENER. Antes de conectar
  hardware, el firmware debe aceptar la duración o tener un **watchdog**, de modo que se detenga solo si no llega un
  mantener-vivo en X ms.
- **Parada física**: se necesita una **parada física independiente** (interruptor que corte los motores) que no
  dependa de la red, la IA ni el navegador.
- **Qué significa cada respuesta**: una respuesta HTTP aceptada o un evento WSS **no** son ejecución física. La
  confirmación de movimiento tiene que venir del dispositivo (ACK con `id_solicitud`).

## 5. Pasos para integrar (cuando se autorice tocar CONTROL)

1. **Copiar los módulos**: crear `assets/js/voz/` con los tres módulos de la tabla y sus pruebas (`frontend/tests/*.test.js`).
2. **Configuración**: agregar `SYMBOLS`, `VOICE_CONFIG`, `CONTROL_CONFIG` y `VOICE_ROUTES` a `core/config.js` y
   comprobar con la prueba `catalogo.test.js` que coinciden con `backend/schemas.py`.
3. **Interfaz**: crear `voz/main.js` con el selector de fuente, el aviso de privacidad, Grabar/Finalizar/Cancelar,
   la propuesta con Confirmar y el DETENER compartido.
4. **CORS**: si CONTROL se publica en otro origen, agregarlo a `CORS_ORIGENES` del servicio de voz (y al de la API
   principal, si hace falta).
5. **Pruebas**: repetir las pruebas A–E de `docs/pruebas-funcionales.md` dentro de CONTROL, con el hardware desconectado.
