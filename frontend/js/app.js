// Orquestador (único módulo que conoce a todos): voz → IA → validación → confirmación → REST/WSS → UI.
// Los módulos de captura, IA, control, REST y WSS no dependen entre sí ni del DOM (SRP/DIP).
import {
  AI_PROVIDERS, AI_TIMEOUT_MS, CONSENT_KEY, CONTROL_CONFIG, CREDITS, DEFAULT_PROVIDER, HEALTH_INTERVAL_MS,
  RENEW_BEFORE_MS, SYMBOLS, VEHICLE_KEY, VOICE_API_BASE, VOICE_CONFIG, VOICE_ROUTES, WS_EVENT_TYPES, WS_RECONNECT, wsUrl
} from './config.js';
import * as api from './api-client.js';
import { createWsClient, WS_STATUS } from './ws-client.js';
import { createRestSender, mapSymbolsToCatalog } from './command-adapter.js';
import { classifyRecording, createAudioManager } from './audio-manager.js';
import { createAiClient } from './ai-client.js';
import { createLocalSender, createVoiceController, STATES } from './command-controller.js';
import { createUi } from './ui.js';

const ui = createUi();
const $ = (id) => document.getElementById(id);

const app = {
  local: true,
  session: null,
  vehicleId: null,
  catalogMap: null,
  apiOk: false,
  wsStatus: WS_STATUS.DESCONECTADO,
  provider: DEFAULT_PROVIDER,
  aiHealth: null,
  lastError: null,
  sent: null,                 // { symbol, at } última orden enviada
  lat: { ia: null, http: null, wss: null },
  requests: new Map(),        // id_solicitud → { symbol, sentAt }
  events: new Map(),          // id_solicitud → { tipo, at }
  renewTimer: null
};

ui.setValue('credito-practica', CREDITS.practica);
ui.setValue('credito-autor', `${CREDITS.autor} (${CREDITS.matricula}) · ${CREDITS.anio}`);
ui.fillProviders(AI_PROVIDERS, app.provider);
ui.fillPhraseTable(SYMBOLS);

// ===== Módulos =====
const localSender = createLocalSender(CONTROL_CONFIG.localLatencyMs);
let restSender = null;
const controller = createVoiceController({ config: CONTROL_CONFIG, symbols: SYMBOLS });
controller.setSender(localSender);
const audio = createAudioManager({
  config: VOICE_CONFIG,
  onLevel: ({ samples, level, elapsedMs }) => ui.drawWave(samples, level, elapsedMs, VOICE_CONFIG.maxRecordMs)
});
const ai = createAiClient({
  baseUrl: VOICE_API_BASE, routes: VOICE_ROUTES, timeoutMs: AI_TIMEOUT_MS, getToken: () => app.session?.token ?? null
});

const currentSender = () => (app.local ? localSender : restSender);
const etiqueta = (symbol) => SYMBOLS[symbol]?.etiqueta ?? symbol;
const modo = () => (app.local ? ' · simulado (sin red)' : '');

// ===== Eventos del controlador → interfaz =====
controller.on((e) => {
  switch (e.type) {
    case 'state': {
      ui.setControlState(e.to);
      ui.log(`Estado: ${e.from} → ${e.to}${e.reason ? ` (${e.reason})` : ''}`, e.to === STATES.ERROR ? 'err' : 'info');
      $('chk-habilitar').checked = e.to !== STATES.DESARMADO && e.to !== STATES.ERROR;
      if (e.to !== STATES.ERROR) ui.showError(null);
      refreshUi();
      break;
    }
    case 'proposal': {
      const p = e.proposal;
      ui.showProposal(p, etiqueta(p.symbol));
      ui.setValue('v-propuesta', `${p.symbol}${p.tipo === 'movimiento' ? ` · ${p.duracionMs} ms` : ''} — pendiente de confirmar`);
      ui.setValue('v-codigo', codigoReal(p.symbol));
      ui.log(`Propuesta: ${etiqueta(p.symbol)} (código ${p.codigo}). Confirma para enviar.`, 'cmd');
      $('btn-confirmar').focus({ preventScroll: true });
      break;
    }
    case 'proposal-cleared':
      ui.showProposal(null);
      ui.log(`Propuesta invalidada: ${e.reason}.`, 'warn');
      if (!/confirmado/.test(e.reason)) ui.setValue('v-propuesta', `— (${e.reason})`);
      break;
    case 'rejected':
      if (e.transcripcion !== undefined) ui.setValue('v-propuesta', `RECHAZADA: ${e.reason}`);
      ui.setValue('v-codigo', '— (sin comando)');
      ui.log(`Rechazo sin movimiento: ${e.reason}.`, 'warn');
      break;
    case 'voice-stop':
      ui.setValue('v-propuesta', 'DETENER (por voz, sin confirmación)');
      ui.setValue('v-codigo', 'DETENER · ruta /detener');
      break;
    case 'sent':
      app.sent = { symbol: e.symbol, at: e.at };
      ui.setValue('v-enviado', `${etiqueta(e.symbol)} · código ${e.codigo}${modo()}`);
      ui.setValue('v-http', 'esperando…');
      ui.log(`Confirmado → enviando ${e.symbol} (código ${e.codigo})${modo()}.`, 'cmd');
      break;
    case 'response':
      app.lat.http = Math.round(e.latencyMs);
      ui.setValue('v-http', `${describeResponse(e.response)} · ${app.lat.http} ms`);
      ui.log(`Respuesta ${e.symbol}: ${describeResponse(e.response)} (aceptada ≠ ejecutada).`, 'ok');
      registrarRespuesta(e.symbol, e.response);
      renderLatencias();
      break;
    case 'stop-sent':
      ui.log(`DETENER → ${e.reason}${modo()}.`, e.internal ? 'cmd' : 'warn');
      break;
    case 'stop-response':
      ui.setValue('v-http', `DETENER: ${describeResponse(e.response)}`);
      registrarRespuesta('DETENER', e.response);
      break;
    case 'stop-failed':
      ui.log(`DETENER no confirmado por la API: ${e.error?.message ?? e.error}. No se puede afirmar que llegó.`, 'err');
      break;
    case 'stop-skipped':
      ui.log(`DETENER solo local: ${e.reason}.`, 'warn');
      break;
    case 'send-failed':
      app.lastError = e.error;
      ui.setValue('v-http', `falló: ${e.error?.message ?? e.error}`);
      break;
    case 'late':
      ui.log(`Respuesta tardía ignorada (${e.what}${e.symbol ? ` de ${e.symbol}` : ''}): no se reanuda nada.`, 'warn');
      break;
    case 'error':
      ui.showError(explicarError(app.lastError, e.reason));
      app.lastError = null;
      break;
    default:
  }
});

function codigoReal(symbol) {
  const d = SYMBOLS[symbol];
  if (!d) return '—';
  const idc = app.catalogMap?.[symbol]?.id_comando;
  return `${symbol} · código ${d.codigo}${idc ? ` · id_comando ${idc}` : app.local ? ' · (modo local)' : ''}`;
}

function describeResponse(r) {
  if (!r) return '—';
  if (r.simulated) return 'SIM · simulado localmente (no se llamó a la API)';
  return `HTTP ${r.status} · ${r.estado}${r.id_solicitud ? ` · id …${r.id_solicitud.slice(-6)}` : ''}`;
}

function renderLatencias() {
  const f = (x) => (Number.isFinite(x) ? `${x} ms` : '—');
  ui.setValue('v-latencias', `IA ${f(app.lat.ia)} · HTTP ${f(app.lat.http)} · evento WSS ${f(app.lat.wss)}`);
}

/** Traduce la causa de un ERROR a algo accionable (IA, REST o WSS). */
function explicarError(err, reason = '') {
  const k = err?.kind; const st = err?.status; const det = String(err?.detail ?? err?.message ?? '');
  if (k === 'cuota') return { texto: `Cuota gratuita del proveedor agotada (429). ${det}`, accion: `No se activan pagos. Espera${err.retryAfter ? ` ${err.retryAfter} s` : ''} o cambia de proveedor; luego Rearme manual.` };
  if (k === 'limite') return { texto: `Límite de solicitudes del servicio de IA: ${det}`, accion: 'Espera un momento y usa Rearme manual.' };
  if (k === 'timeout' && /IA/.test(reason + det)) return { texto: `La IA no respondió a tiempo. ${det}`, accion: 'Repite la instrucción tras el Rearme manual (nada se reenvía solo).' };
  if (k === 'json') return { texto: `La IA devolvió una respuesta inválida. ${det}`, accion: 'Se descartó: ninguna orden salió. Rearme manual y repite.' };
  if (k === 'config') return { texto: det, accion: 'Configura la clave en el .env del servidor o cambia de proveedor.' };
  if (k === 'audio') return { texto: `El servidor rechazó el audio: ${det}`, accion: 'Graba de nuevo (máx. 8 s) tras el Rearme manual.' };
  if (k === 'sesion_api') return { texto: `El servicio de IA no pudo verificar tu sesión con la API de AWS: ${det}`, accion: 'La API está lenta o caída (revisa el indicador API AWS). Espera unos segundos, Rearme manual y repite.' };
  if (k === 'auth') return { texto: 'El servicio de IA no aceptó la sesión.', accion: 'Inicia sesión otra vez y usa Rearme manual.' };
  if (k === 'network' && /IA/.test(reason)) return { texto: 'No hay conexión con el servicio de IA.', accion: 'Revisa la red o el servicio en la EC2; luego Rearme manual.' };
  if (k === 'network' || k === 'timeout' || /pérdida de red|API no disponible/.test(reason)) {
    return { texto: 'La API no respondió (red o instancia EC2).', accion: 'No se puede afirmar que DETENER llegó. Revisa la conexión y usa Rearme manual.' };
  }
  if (st === 409 && /dispositivo WebSocket/i.test(det)) {
    return { texto: 'La API no tuvo a quién entregar el comando: no hay ESP ni observador con recibir_comandos=1.', accion: 'Reconecta el WebSocket de Postman con …?ticket=…&recibir_comandos=1 y usa Rearme manual.' };
  }
  if (st === 409) return { texto: `La API rechazó la orden (409): ${det}`, accion: 'Espera a que termine la orden anterior y usa Rearme manual.' };
  if (st === 401) return { texto: 'La sesión venció o fue cerrada (401).', accion: 'Inicia sesión otra vez y usa Rearme manual.' };
  if (st === 403) return { texto: `Sin permiso para ese comando o unidad (403): ${det}`, accion: 'Usa otra cuenta o evita ese comando; luego Rearme manual.' };
  if (st === 404) return { texto: 'La unidad o el comando no existen para esta cuenta (404).', accion: 'Elige otra unidad y usa Rearme manual.' };
  if (st === 504) return { texto: 'El ESP está conectado pero no confirmó el comando (504).', accion: 'Revisa el dispositivo; luego Rearme manual.' };
  if (/WSS desconectado/.test(reason)) return { texto: `Se cayó el WebSocket de esta app (${reason}).`, accion: 'Espera a que WSS vuelva a Conectado y usa Rearme manual.' };
  return { texto: reason || det || 'error desconocido', accion: 'Revisa la consola y usa Rearme manual.' };
}

// ===== Correlación solicitud REST ↔ evento WSS (por id_solicitud) =====
function registrarRespuesta(symbol, r) {
  if (!r?.id_solicitud) return;
  const sentAt = app.sent?.at ?? performance.now();
  app.requests.set(r.id_solicitud, { symbol, sentAt });
  const previo = app.events.get(r.id_solicitud);
  if (previo) ui.log(`Correlación: ${symbol} · evento ${previo.tipo} llegó ${Math.round(previo.at - sentAt)} ms tras la solicitud.`, 'ok');
  recortar(app.requests);
}
function recortar(map) { while (map.size > 50) map.delete(map.keys().next().value); }

function onWsEvent(evt) {
  const now = performance.now();
  const partes = [evt.tipo];
  if (evt.comando) partes.push(String(evt.comando));
  if (Number.isInteger(evt.codigo)) partes.push(`código ${evt.codigo}`);
  if (typeof evt.estado === 'string') partes.push(evt.estado);
  if (evt.tipo === 'dispositivo_estado') partes.push(evt.conectado ? 'ESP conectado' : 'ESP desconectado');
  if (typeof evt.id_solicitud === 'string') partes.push(`id …${evt.id_solicitud.slice(-6)}`);
  const texto = partes.join(' · ');
  ui.setValue('v-evento', `${texto} · ${new Date().toLocaleTimeString('es-MX', { hour12: false })}`);
  ui.log(`Evento WSS: ${texto}`, 'info');
  if (typeof evt.id_solicitud === 'string') {
    app.events.set(evt.id_solicitud, { tipo: evt.tipo, at: now });
    recortar(app.events);
    const req = app.requests.get(evt.id_solicitud);
    const base = req?.sentAt ?? app.sent?.at;
    if (base) {
      app.lat.wss = Math.round(now - base);
      renderLatencias();
      ui.log(`Correlación: ${req?.symbol ?? 'orden'} · ${evt.tipo} a ${app.lat.wss} ms de la solicitud (evento ≠ ejecución física).`, 'ok');
    }
  }
  if (evt.tipo === 'error') ui.log(`El backend reportó un error por WSS: ${String(evt.mensaje ?? '')}`, 'err');
}

// ===== Requisitos =====
function realReady() {
  if (!app.session) return 'Inicia sesión para el envío real.';
  if (!app.vehicleId) return 'Elige una unidad.';
  if (!app.apiOk) return 'La API no responde.';
  if (!app.catalogMap || !restSender) return 'El catálogo real aún no está cargado.';
  if (app.wsStatus !== WS_STATUS.CONECTADO) return 'Espera a que el WSS esté conectado (sin evento no hay verificación).';
  return '';
}
function motivoNoInterpretar() {
  const s = controller.getState().state;
  if (s === STATES.DESARMADO) return 'Activa “Habilitar control por voz” primero.';
  if (s === STATES.ERROR) return 'El control está en ERROR: usa Rearme manual.';
  if (s === STATES.CONFIRMADO) return 'Hay un movimiento activo: espera a que termine o pulsa DETENER.';
  if (s === STATES.INTERPRETANDO) return 'Espera la interpretación en curso.';
  if (!app.session) return 'Inicia sesión: el servicio de IA usa el mismo token de la API.';
  if (!$('chk-consentimiento').checked) return 'Acepta el aviso de privacidad (tu voz se envía al proveedor).';
  return '';
}

function refreshUi() {
  const st = controller.getState().state;
  const why = audio.recording ? undefined : (motivoNoInterpretar() || 'Listo: pulsa Grabar y di UNA orden (máx. 8 s).');
  ui.setRecordingUi({ recording: audio.recording, canRecord: !motivoNoInterpretar(), reason: why });
  $('txt-habilitar').textContent = st === STATES.DESARMADO
    ? (app.local ? 'Desarmado · modo local: las órdenes se simulan.' : (realReady() || 'Desarmado · listo para habilitar el envío real.'))
    : st === STATES.ERROR ? 'ERROR: usa Rearme manual.' : `Habilitado${app.local ? ' (modo local)' : ' (envío REAL a la API)'}.`;
}

// ===== Grabación e interpretación =====
async function grabar() {
  if (audio.recording) { audio.finish(); return; }
  const why = motivoNoInterpretar();
  if (why) { ui.log(why, 'warn'); ui.setValue('txt-mic', why); ui.nudge('btn-grabar-bar'); return; }
  const sup = audio.support();
  if (!sup.ok) { sinMicrofono(sup.reason); return; }
  if (!controller.beginRecording()) return;
  ui.resetWave(VOICE_CONFIG.maxRecordMs);
  const promesa = audio.start();
  ui.setRecordingUi({ recording: true, canRecord: true, reason: `Grabando (${sup.mime || 'formato del navegador'})… habla ahora; se detiene sola a los 8 s.` });
  ui.log(`Micrófono solicitado · ${sup.mime || 'MIME por defecto'} · proveedor ${app.provider}.`, 'info');
  let r;
  try {
    r = await promesa;
  } catch (error) {
    controller.cancelRecording(error.message);
    refreshUi();
    if (error.kind === 'cancelled') ui.log('Grabación cancelada: el audio se descartó.', 'warn');
    else if (['denied', 'no-device', 'unsupported', 'insecure'].includes(error.kind)) sinMicrofono(error.message);
    else ui.log(error.message, 'err');
    return;
  }
  refreshUi();
  const c = classifyRecording(r, VOICE_CONFIG);
  ui.log(`Grabación: ${(r.durationMs / 1000).toFixed(1)} s · ${(r.bytes / 1024).toFixed(1)} KB · ${r.mime} · nivel pico ${r.peakRms.toFixed(3)}.`, 'info');
  if (!c.ok) {
    controller.cancelRecording(c.reason);
    ui.setValue('v-transcripcion', '—');
    ui.setValue('v-propuesta', `RECHAZADA: ${c.reason}`);
    ui.log(`No se envía a la IA: ${c.reason}.`, 'warn');
    return;
  }
  await interpretar({ tipo: 'audio', grabacion: r });
}

function sinMicrofono(motivo) {
  ui.log(`${motivo}. Usa la entrada de TEXTO de prueba.`, 'err');
  ui.setValue('txt-mic', `${motivo}. Puedes usar la entrada de texto de prueba (abajo).`);
  $('panel-texto').open = true;
  $('txt-prueba').focus();
}

async function interpretar(entrada) {
  const turn = controller.beginInterpreting();
  if (turn === null) return;
  const fault = $('sel-fallo').value || undefined;
  ui.setValue('v-transcripcion', 'interpretando…'); ui.setValue('v-propuesta', '—'); ui.setValue('v-codigo', '—'); ui.setJson(null);
  const t0 = performance.now();
  try {
    const raw = entrada.tipo === 'audio'
      ? await ai.interpretAudio({ blob: entrada.grabacion.blob, mime: entrada.grabacion.mime, durationMs: entrada.grabacion.durationMs, provider: app.provider, fault })
      : await ai.interpretText({ text: entrada.texto, provider: app.provider, fault });
    app.lat.ia = Math.round(performance.now() - t0);
    ui.setIndicator('ia', 'ok', `En línea · ${app.provider}`);
    ui.setJson(raw);
    const tr = typeof raw?.transcripcion === 'string' ? raw.transcripcion : '';
    ui.setValue('v-transcripcion', `${tr || '(sin palabras)'}${entrada.tipo === 'texto' ? '  [TEXTO DE PRUEBA]' : ''}`);
    const l = raw?.latencia ?? {};
    ui.setValue('v-lat-ia', `${app.lat.ia} ms total${Number.isFinite(l.stt_ms) ? ` · STT ${l.stt_ms} ms` : ''}${Number.isFinite(l.ia_ms) ? ` · modelo ${l.ia_ms} ms` : ''} · ${String(raw?.modelo ?? '')}`);
    renderLatencias();
    ui.log(`IA (${app.provider}) en ${app.lat.ia} ms: “${tr}” → ${raw?.valido ? raw.codigo : `no válido (${raw?.motivo ?? 'sin motivo'})`}.`, 'info');
    await controller.receiveInterpretation(turn, raw, (sym) => app.local || Boolean(app.catalogMap?.[sym]));
  } catch (error) {
    if (error.kind === 'aborted') return;
    ui.setValue('v-transcripcion', '—');
    ui.setValue('v-propuesta', `ERROR de IA: ${error.message}`);
    ui.setIndicator('ia', error.kind === 'cuota' || error.kind === 'limite' ? 'warn' : 'err',
      { cuota: 'Cuota agotada', limite: 'Límite', timeout: 'Timeout', sesion_api: 'API lenta', network: 'Sin conexión', json: 'JSON inválido', auth: 'Sesión', config: 'Sin configurar' }[error.kind] ?? 'Error');
    ui.log(`Error de IA (${error.kind}): ${error.message}`, 'err');
    app.lastError = error;
    await controller.aiFailed(turn, `IA: ${error.message}`);
  }
}

$('btn-grabar').addEventListener('click', grabar);
$('btn-grabar-bar').addEventListener('click', grabar);
$('btn-finalizar').addEventListener('click', () => audio.finish());
$('btn-cancelar').addEventListener('click', () => audio.cancel());
$('form-texto').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const texto = $('txt-prueba').value.trim();
  if (!texto) return;
  const why = motivoNoInterpretar();
  if (why) { ui.log(why, 'warn'); return; }
  ui.log(`TEXTO DE PRUEBA: “${texto}”`, 'warn');
  await interpretar({ tipo: 'texto', texto });
});

// ===== Propuesta =====
$('btn-confirmar').addEventListener('click', () => {
  const p = controller.getState().proposal;
  if (!p) { ui.log('No hay propuesta vigente.', 'warn'); return; }
  if (!app.local && realReady()) { ui.log(`No se envía: ${realReady()}`, 'err'); controller.cancelProposal('requisitos del envío real incompletos'); return; }
  controller.confirm(p.id);
});
$('btn-descartar').addEventListener('click', () => controller.cancelProposal('descartada por el usuario'));
setInterval(() => {
  controller.tick();
  const p = controller.getState().proposal;
  if (p) ui.setValue('txt-vigencia', String(Math.max(0, Math.ceil((p.expiresAt - performance.now()) / 1000))));
}, 250);

// ===== Habilitación, modo, proveedor =====
$('chk-habilitar').addEventListener('change', async (ev) => {
  if (ev.target.checked) {
    if (!app.local) {
      const why = realReady();
      if (why) { ev.target.checked = false; ui.log(`No se puede habilitar el envío real: ${why}`, 'err'); refreshUi(); return; }
    }
    controller.setSender(currentSender());
    if (!controller.enable()) ev.target.checked = false;
  } else {
    audio.cancel(); ai.abort();
    await controller.disarm('deshabilitado por el usuario');
  }
});
$('chk-local').addEventListener('change', async (ev) => {
  audio.cancel(); ai.abort();
  await controller.disarm('cambio de modo');
  app.local = ev.target.checked;
  controller.setSender(currentSender());
  ui.setIndicator('modo', app.local ? 'ok' : 'warn', app.local ? 'Local (simulado)' : 'REAL (API AWS)');
  ui.log(app.local ? 'Modo local: las órdenes confirmadas se simulan.' : 'Modo REAL: las órdenes confirmadas se envían a la API (hardware desconectado).', app.local ? 'info' : 'warn');
  refreshUi();
});
$('sel-proveedor').addEventListener('change', (ev) => {
  app.provider = ev.target.value;
  controller.cancelProposal('cambio de proveedor');
  const p = AI_PROVIDERS.find((x) => x.id === app.provider);
  ui.setValue('txt-destino', p?.destino ?? app.provider);
  ui.log(`Proveedor de IA: ${p?.etiqueta ?? app.provider}. Tu voz se enviará a ${p?.destino ?? app.provider}.`, 'info');
  pintarSaludIa();
});
$('sel-fallo').addEventListener('change', (ev) => {
  if (ev.target.value) ui.log(`Prueba D: la próxima interpretación simulará “${ev.target.selectedOptions[0].textContent}” (sin llamar a la IA).`, 'warn');
});
$('chk-consentimiento').checked = sessionStorage.getItem(CONSENT_KEY) === '1';
$('chk-consentimiento').addEventListener('change', (ev) => {
  sessionStorage.setItem(CONSENT_KEY, ev.target.checked ? '1' : '0');
  refreshUi();
});
$('btn-rearmar').addEventListener('click', () => {
  if (controller.reset()) ui.log('Rearme manual: DESARMADO. Nada se reenvió.', 'info');
});

// ===== DETENER (directo, sin IA) =====
async function detener(origen) {
  audio.cancel(); ai.abort();
  ui.log(`DETENER solicitado (${origen}).`, 'warn');
  await controller.stop(origen);
}
$('btn-stop').addEventListener('click', () => detener('botón DETENER'));
document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); detener('tecla Escape'); } });

// Ocultar la página: cancela grabación y propuestas y desarma (con DETENER si había movimiento).
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'hidden') return;
  audio.cancel(); ai.abort();
  controller.disarm('página oculta');
});
window.addEventListener('pagehide', () => { audio.cancel(); controller.disarm('página cerrada'); });
$('btn-limpiar').addEventListener('click', () => ui.clearLog());

// ===== WSS =====
let ws = { close() {}, connect() {}, simulateDrop() { return false; }, status: WS_STATUS.DESCONECTADO };
function crearWs(idVehiculo) {
  ws.close();
  ws = createWsClient({
    url: wsUrl(idVehiculo), vehicleId: idVehiculo, eventTypes: WS_EVENT_TYPES, reconnect: WS_RECONNECT,
    getTicket: () => (app.session ? api.getWsTicket(app.session.token, idVehiculo) : Promise.reject(new Error('sin sesión'))),
    onStatus: ({ status, detail }) => {
      app.wsStatus = status;
      const nivel = status === WS_STATUS.CONECTADO ? 'ok' : status === WS_STATUS.CONECTANDO ? 'warn' : status === WS_STATUS.ERROR ? 'err' : 'off';
      const texto = { conectado: 'Conectado', conectando: 'Conectando…', desconectado: 'Desconectado', error: 'Error' }[status];
      ui.setIndicator('wss', nivel, texto);
      if (detail) ui.log(`WSS ${texto.toLowerCase()}: ${detail}`, nivel === 'err' ? 'err' : 'info');
      else if (status === WS_STATUS.CONECTADO) ui.log(`WSS conectado a la unidad ${idVehiculo} (observador).`, 'ok');
      refreshUi();
    },
    onClose: ({ code, reason, intentional }) => {
      // Sin WSS no hay evento verificable: en modo real se invalida la propuesta, se intenta DETENER y se exige rearme.
      const s = controller.getState().state;
      if (!intentional && !app.local && s !== STATES.DESARMADO && s !== STATES.ERROR) {
        audio.cancel(); ai.abort();
        controller.fail(`WSS desconectado (cierre ${code}${reason ? ` · ${reason}` : ''})`);
      }
    },
    onEvent: onWsEvent
  });
  return ws;
}
$('btn-wss').addEventListener('click', () => { if (app.session && app.vehicleId) ws.connect(); });
$('btn-wss-caida').addEventListener('click', () => {
  ui.log('Prueba D: simulando caída del WSS…', 'warn');
  if (!ws.simulateDrop()) ui.log('No hay WSS abierto que cerrar.', 'warn');
});

// ===== Sesión =====
const loginForm = $('form-login');
loginForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const email = $('login-email'); const password = $('login-password'); const btn = $('btn-login');
  btn.disabled = true;
  try {
    const s = await api.login(email.value, password.value);
    password.value = '';
    iniciarSesion(s);
    ui.log(`Sesión iniciada: ${s.usuario.nombre} (${s.usuario.rol}).`, 'ok');
  } catch (error) {
    password.value = '';
    ui.log(`No se pudo iniciar sesión: ${error.message}`, 'err');
  } finally { btn.disabled = false; }
});
$('btn-logout').addEventListener('click', () => cerrarSesion('sesión cerrada por el usuario', true));
const selUnidad = $('sel-unidad');
selUnidad.addEventListener('change', () => elegirUnidad(Number(selUnidad.value)));

function iniciarSesion(s) {
  app.session = s;
  api.sessionStore.save(s);
  loginForm.hidden = true; $('sesion-activa').hidden = false;
  ui.setValue('sesion-usuario', `${s.usuario.nombre} · ${s.usuario.rol}`);
  programarRenovacion();
  cargarUnidades();
  refreshUi();
}

async function cargarUnidades() {
  try {
    const unidades = await api.listVehicles(app.session.token, app.session.usuario.rol);
    if (unidades.length === 0) {
      selUnidad.replaceChildren(new Option('Sin unidades asignadas', ''));
      selUnidad.disabled = true;
      ui.log('La cuenta no tiene unidades asignadas.', 'err');
      return;
    }
    selUnidad.disabled = false;
    selUnidad.replaceChildren(...unidades.map((u) => {
      const esp = u.dispositivo_conectado === null ? '' : u.dispositivo_conectado ? ' · ESP conectado' : ' · ESP desconectado';
      return new Option(`#${u.id_vehiculo} · ${u.nombre || 'sin nombre'}${u.tipo_unidad ? ` (${u.tipo_unidad})` : ''}${esp}`, String(u.id_vehiculo));
    }));
    const guardada = Number(sessionStorage.getItem(VEHICLE_KEY));
    const elegida = unidades.some((u) => u.id_vehiculo === guardada) ? guardada : unidades[0].id_vehiculo;
    selUnidad.value = String(elegida);
    elegirUnidad(elegida);
  } catch (error) {
    ui.log(`No se pudieron consultar las unidades: ${error.message}`, 'err');
    if (error.status === 401) cerrarSesion('La sesión no es válida. Inicia sesión de nuevo.');
  }
}

async function elegirUnidad(id) {
  if (!Number.isInteger(id) || id <= 0 || id === app.vehicleId) return;
  if (!app.local) { audio.cancel(); ai.abort(); await controller.disarm('cambio de unidad'); }
  app.vehicleId = id;
  sessionStorage.setItem(VEHICLE_KEY, String(id));
  app.catalogMap = null; restSender = null;
  controller.setSender(currentSender());
  ui.log(`Unidad seleccionada: #${id}.`, 'info');
  refreshUi();
  await cargarCatalogo();
  crearWs(id).connect();
}

async function cerrarSesion(motivo, avisarServidor = false) {
  audio.cancel(); ai.abort();
  await controller.disarm(motivo);
  ws.close();
  clearTimeout(app.renewTimer);
  const token = app.session?.token;
  app.session = null; app.catalogMap = null; restSender = null; app.vehicleId = null;
  controller.setSender(currentSender());
  selUnidad.replaceChildren();
  api.sessionStore.clear();
  loginForm.hidden = false; $('sesion-activa').hidden = true;
  ui.setValue('sesion-catalogo', '—');
  if (avisarServidor && token) { try { await api.logout(token); } catch { /* la sesión vence sola */ } }
  ui.setIndicator('wss', 'off', 'Sin conectar');
  ui.log(motivo, 'info');
  refreshUi();
}

function programarRenovacion() {
  clearTimeout(app.renewTimer);
  const espera = Math.max(5000, app.session.expiraEn - Date.now() - RENEW_BEFORE_MS);
  app.renewTimer = setTimeout(async () => {
    try {
      const s = await api.renew(app.session.token);
      app.session = s; api.sessionStore.save(s);
      ui.log('Token renovado.', 'info');
      programarRenovacion();
    } catch (error) {
      cerrarSesion(`La sesión terminó (${error.message}). Inicia sesión de nuevo.`);
    }
  }, espera);
}

async function cargarCatalogo() {
  try {
    const idVehiculo = app.vehicleId;
    const catalogo = await api.getCatalog(app.session.token, idVehiculo);
    if (idVehiculo !== app.vehicleId) return;
    const { map, missing } = mapSymbolsToCatalog(SYMBOLS, catalogo);
    if (Object.keys(map).length === 0) throw new Error('ningún código autorizado coincide con el catálogo de la unidad');
    app.catalogMap = map;
    restSender = createRestSender({
      execute: (id) => api.executeCommand(app.session.token, idVehiculo, id),
      stop: () => api.stopVehicle(app.session.token, idVehiculo),
      catalogMap: map
    });
    controller.setSender(currentSender());
    const total = Object.keys(SYMBOLS).length - 1;
    ui.setValue('sesion-catalogo', `${Object.keys(map).length}/${total} códigos mapeados`);
    ui.log(`Catálogo real: ${catalogo.length} comandos de fábrica activos · ${catalogo.map((c) => `${c.codigo}=${c.nombre}`).join(', ')}`, 'ok');
    ui.log(`Mapa: ${Object.entries(map).map(([s, c]) => `${s}→id ${c.id_comando}`).join(', ')}`, 'info');
    if (missing.length) ui.log(`Sin comando en el catálogo (se rechazará si la IA lo propone): ${missing.join(', ')}`, 'warn');
  } catch (error) {
    app.catalogMap = null;
    ui.setValue('sesion-catalogo', 'error');
    ui.log(`No se pudo cargar el catálogo: ${error.message}`, 'err');
    if (error.status === 401) cerrarSesion('La sesión no es válida. Inicia sesión de nuevo.');
  }
  refreshUi();
}

// ===== Diagnóstico real de API, RDS e IA =====
function pintarSaludIa() {
  const h = app.aiHealth;
  if (!h) return;
  const prov = h.proveedores?.[app.provider];
  if (!prov) { ui.setIndicator('ia', 'err', 'Proveedor desconocido'); return; }
  ui.setIndicator('ia', prov.configurado ? 'ok' : 'warn', prov.configurado ? `En línea · ${app.provider}` : `${app.provider} sin clave`);
}
async function revisarSalud() {
  await Promise.all([revisarAws(), revisarIa()]);
  refreshUi();
}
async function revisarAws() {
  try {
    const r = await api.checkApi();
    app.apiOk = true;
    revisarAws.fallos = 0;
    ui.setIndicator('api', 'ok', `En línea${r.entorno ? ` (${r.entorno})` : ''}`);
  } catch (error) {
    // La API en la EC2 a veces tarda varios segundos: un diagnóstico lento aislado no desarma el control.
    // Solo dos fallos SEGUIDOS (≈30 s sin API) pasan a ERROR. Las órdenes reales siguen fallando por sí mismas.
    revisarAws.fallos = (revisarAws.fallos ?? 0) + 1;
    if (app.apiOk !== false || !revisarAws.avisado) ui.log(`API AWS no disponible: ${error.message}`, 'err');
    revisarAws.avisado = true;
    app.apiOk = false;
    ui.setIndicator('api', 'err', revisarAws.fallos >= 2 ? 'Sin conexión' : 'Lenta / reintentando');
    const s = controller.getState().state;
    if (revisarAws.fallos >= 2 && !app.local && s !== STATES.DESARMADO && s !== STATES.ERROR) {
      controller.fail(`API no disponible (2 diagnósticos seguidos): ${error.message}`);
    }
  }
  try {
    await api.checkRds();
    ui.setIndicator('rds', 'ok', 'Conectada');
  } catch (error) {
    ui.setIndicator('rds', error.status === 503 ? 'err' : 'off', error.status === 503 ? 'Sin conexión' : 'Sin verificar');
  }
}
async function revisarIa() {
  try {
    const previo = app.aiHealth;
    app.aiHealth = await ai.health();
    if (!previo) {
      const conf = Object.entries(app.aiHealth.proveedores).map(([n, p]) => `${n} ${p.configurado ? '✓' : '✗'}`).join(' · ');
      ui.log(`Servicio de IA (${VOICE_API_BASE}): ${conf} · ffprobe ${app.aiHealth.ffprobe ? '✓' : '✗'}.`, 'ok');
    }
    pintarSaludIa();
  } catch (error) {
    if (app.aiHealth !== null || !revisarIa.avisado) ui.log(`Servicio de IA no disponible (${VOICE_API_BASE}): ${error.message}`, 'err');
    revisarIa.avisado = true;
    app.aiHealth = null;
    ui.setIndicator('ia', 'err', 'Sin conexión');
  }
}
revisarSalud();
setInterval(revisarSalud, HEALTH_INTERVAL_MS);
window.addEventListener('offline', () => {
  ui.log('El navegador perdió la red.', 'err');
  app.apiOk = false; ui.setIndicator('api', 'err', 'Sin red');
  audio.cancel(); ai.abort();
  const s = controller.getState().state;
  if (!app.local && s !== STATES.DESARMADO && s !== STATES.ERROR) controller.fail('pérdida de red (no se puede afirmar DETENER remoto)');
});
window.addEventListener('online', () => { ui.log('Red recuperada: el control sigue sin armar hasta el rearme manual.', 'info'); revisarSalud(); });

// ===== Arranque =====
{
  const s = api.sessionStore.load();
  if (s) { iniciarSesion(s); ui.log('Sesión restaurada de esta pestaña.', 'info'); }
  const sup = audio.support();
  if (!sup.ok) sinMicrofono(`Micrófono no disponible: ${sup.reason}`);
}
ui.setControlState(STATES.DESARMADO);
renderLatencias();
refreshUi();
ui.log('Aplicación lista: DESARMADO y en modo local. Inicia sesión, acepta el aviso y habilita el control por voz.', 'info');
