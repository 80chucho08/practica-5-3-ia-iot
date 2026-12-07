// Configuración central de la práctica 5.3. SIN SECRETOS: aquí no van tokens, contraseñas ni claves de IA.
// Contratos REST/WSS del backend real (vehiculo_iot_api, OpenAPI v1.2.0), los mismos que verificaron 5.1 y 5.2.

// ===== Backend existente (no se modifica; solo se consume) =====
export const API_BASE = 'https://vehiculo-iot-itp.duckdns.org';
export const SWAGGER_URL = `${API_BASE}/docs`;
export const wsUrl = (idVehiculo) => `${API_BASE.replace(/^http/, 'ws')}/ws/vehiculos/${encodeURIComponent(idVehiculo)}`;
const v = (id) => `/api/vehiculos/${encodeURIComponent(id)}`;
export const ROUTES = Object.freeze({
  apiHealth: '/',
  dbHealth: '/health/db',
  login: '/api/auth/login',
  renew: '/api/auth/renovar',
  logout: '/api/auth/logout',
  wsTicket: '/api/ws/ticket',
  myVehicles: '/api/mis-vehiculos',
  allVehicles: '/api/vehiculos',
  catalog: (idVehiculo) => `${v(idVehiculo)}/comandos`,
  execute: (idVehiculo, idComando) => `${v(idVehiculo)}/comandos/${encodeURIComponent(idComando)}/ejecutar`,
  stop: (idVehiculo) => `${v(idVehiculo)}/detener`
});

// ===== Servicio auxiliar de IA (NUEVO, separado de las 21 APIs) =====
// En localhost se usa el servicio local (uvicorn en 127.0.0.1:8001); publicado, el proxy inverso (Caddy) de la
// EC2 enruta /voice/* del mismo dominio HTTPS al servicio auxiliar. La URL es fija: el token nunca se envía a
// un destino elegido por parámetros de la página.
const enLocal = ['localhost', '127.0.0.1'].includes(globalThis.location?.hostname);
export const VOICE_API_BASE = enLocal ? 'http://localhost:8001' : API_BASE;
export const VOICE_ROUTES = Object.freeze({ interpret: '/voice/interpret', health: '/voice/health', docs: '/voice/docs' });
export const AI_PROVIDERS = Object.freeze([
  Object.freeze({ id: 'groq', etiqueta: 'Groq · Whisper + chat (gratuito)', destino: 'Groq' }),
  Object.freeze({ id: 'gemini', etiqueta: 'Gemini · audio multimodal (gratuito)', destino: 'Google (Gemini)' })
]);
export const DEFAULT_PROVIDER = 'groq';

export const VEHICLE_KEY = 'voz-iot-unidad';
export const SESSION_KEY = 'voz-iot-sesion';     // sessionStorage: se borra al cerrar la pestaña
export const CONSENT_KEY = 'voz-iot-consentimiento';
export const REQUEST_TIMEOUT_MS = 8000;
export const STOP_TIMEOUT_MS = 4500;              // el backend espera el ACK del firmware hasta 3 s
export const AI_TIMEOUT_MS = 25000;               // el servicio auxiliar corta a ~20 s
export const HEALTH_INTERVAL_MS = 30000;
export const RENEW_BEFORE_MS = 5 * 60 * 1000;
export const WS_RECONNECT = Object.freeze({ baseMs: 1000, maxMs: 15000, maxAttempts: 6 });
export const WS_EVENT_TYPES = Object.freeze([
  'estado_inicial', 'dispositivo_estado', 'estado_actualizado', 'comando_individual', 'comando_individual_completado',
  'comando_demo', 'demo_iniciada', 'demo_completada', 'demo_cancelada', 'demo_error', 'reserva_finalizada', 'error'
]);

// ===== Catálogo autorizado para voz =====
// DEBE coincidir con backend/schemas.py → CATALOGO (lo comprueba tests/catalogo.test.js).
// El id_comando real se obtiene del catálogo de la unidad (GET …/comandos) y se relaciona por CÓDIGO.
// tipo 'movimiento': pulso simulado (comando + DETENER tras duracion_ms) · 'toggle': pulso único · 'stop': ruta propia.
export const SYMBOLS = Object.freeze({
  AVANZAR: Object.freeze({ codigo: 12, tipo: 'movimiento', etiqueta: 'Avanzar', frases: ['avanza', 've hacia delante'] }),
  RETROCEDER: Object.freeze({ codigo: 10, tipo: 'movimiento', etiqueta: 'Retroceder', frases: ['retrocede', 'da reversa'] }),
  ORUGAS_IZQUIERDA: Object.freeze({ codigo: 4, tipo: 'movimiento', etiqueta: 'Orugas: girar a la izquierda', frases: ['gira a la izquierda'] }),
  ORUGAS_DERECHA: Object.freeze({ codigo: 2, tipo: 'movimiento', etiqueta: 'Orugas: girar a la derecha', frases: ['gira a la derecha'] }),
  CABINA_IZQUIERDA: Object.freeze({ codigo: 11, tipo: 'movimiento', etiqueta: 'Cabina: girar a la izquierda', frases: ['cabina a la izquierda'] }),
  CABINA_DERECHA: Object.freeze({ codigo: 9, tipo: 'movimiento', etiqueta: 'Cabina: girar a la derecha', frases: ['cabina a la derecha'] }),
  SUBIR_PALA: Object.freeze({ codigo: 1, tipo: 'movimiento', etiqueta: 'Subir pala', frases: ['sube la pala', 'levanta el brazo'] }),
  BAJAR_PALA: Object.freeze({ codigo: 3, tipo: 'movimiento', etiqueta: 'Bajar pala', frases: ['baja la pala', 'baja el brazo'] }),
  LUZ: Object.freeze({ codigo: 8, tipo: 'toggle', etiqueta: 'Luz (alternar)', frases: ['prende la luz', 'luces'] }),
  SONIDO: Object.freeze({ codigo: 6, tipo: 'toggle', etiqueta: 'Sonido', frases: ['toca el claxon'] }),
  VELOCIDAD_X2: Object.freeze({ codigo: 7, tipo: 'toggle', etiqueta: 'Velocidad ×2', frases: ['velocidad doble'] }),
  CONTROL_ON_OFF: Object.freeze({ codigo: 5, tipo: 'toggle', etiqueta: 'Control ON/OFF', frases: ['enciende el control'] }),
  DETENER: Object.freeze({ codigo: 0, tipo: 'stop', etiqueta: 'DETENER (APAGAR_TODO)', frases: ['alto', 'detente', 'frena'] })
});

// ===== Voz y control =====
export const VOICE_CONFIG = Object.freeze({
  maxRecordMs: 8000,          // la grabación se detiene sola a los 8 s
  maxBytes: 2 * 1024 * 1024,  // 2 MB (el servidor lo vuelve a comprobar)
  minRecordMs: 400,           // menos que esto = audio incompleto, no se envía
  silenceRms: 0.015,          // RMS pico por debajo de esto = silencio: no se gasta cuota de IA
  audioBitsPerSecond: 32000,
  mimeCandidates: ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4', 'audio/webm']
});
export const CONTROL_CONFIG = Object.freeze({
  durationMinMs: 500,         // duración simulada permitida para movimientos
  durationMaxMs: 1000,
  proposalTtlMs: 15000,       // una propuesta caduca si no se confirma a tiempo
  localLatencyMs: 120         // latencia simulada en modo local
});

export const LOG_MAX_LINES = 200;

export const CREDITS = Object.freeze({
  autor: 'Navarro Carbajal Jesus Alfonso',
  matricula: '22200964',
  practica: 'Práctica 5.3 · IA para IoT (control por voz)',
  anio: 2026
});
