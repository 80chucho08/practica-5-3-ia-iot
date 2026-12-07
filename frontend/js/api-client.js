// Cliente REST: URL base, Fetch con async/await, timeout y validación de JSON centralizados.
// Contratos verificados en /openapi.json de la API desplegada (v1.2.0):
//   POST /api/auth/login {email,password} → TokenSalida {access_token, expira_en, expira_absoluto, usuario}
//   POST /api/auth/renovar (Bearer) → TokenSalida      POST /api/auth/logout (Bearer) → 204
//   GET  /api/vehiculos/{id}/comandos (Bearer) → {total, comandos:[{id_comando, codigo, nombre, activo, tipo,…}]}
//   POST /api/vehiculos/{id}/comandos/{id_comando}/ejecutar (Bearer, sin body) → {mensaje, id_solicitud, estado}
//   POST /api/vehiculos/{id}/detener (Bearer) → {mensaje, id_solicitud, estado, demo_cancelada}
//   POST /api/ws/ticket {id_vehiculo} (Bearer) → {ticket, id_vehiculo, vigencia_s}
// GET solo consulta; toda escritura es POST. El token vive en sessionStorage, nunca en el código.
import { API_BASE, REQUEST_TIMEOUT_MS, ROUTES, SESSION_KEY, STOP_TIMEOUT_MS } from './config.js';

export class ApiError extends Error {
  /** kind: 'timeout' | 'network' | 'http' | 'json' */
  constructor(message, { kind, status = null, detail = null } = {}) {
    super(message); this.name = 'ApiError'; this.kind = kind; this.status = status; this.detail = detail;
  }
}

/**
 * Solicitud JSON con timeout. Abortar NO garantiza que el servidor cancele una orden ya recibida.
 * @param {string} path ruta relativa a API_BASE
 * @param {{method?:string, body?:object, token?:string, timeoutMs?:number, signal?:AbortSignal}} [opts]
 */
export async function request(path, { method = 'GET', body, token, timeoutMs = REQUEST_TIMEOUT_MS, signal } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('Tiempo agotado', 'TimeoutError')), timeoutMs);
  const onAbort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  let response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal, cache: 'no-store', credentials: 'omit'
    });
  } catch (error) {
    const timeout = controller.signal.reason?.name === 'TimeoutError';
    throw new ApiError(timeout ? `Sin respuesta en ${timeoutMs} ms` : 'Sin conexión con la API (red, CORS o instancia apagada)', { kind: timeout ? 'timeout' : 'network' });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  const text = await response.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch {
      throw new ApiError(`Respuesta no JSON (HTTP ${response.status})`, { kind: 'json', status: response.status });
    }
  }
  if (!response.ok) {
    const detail = typeof data?.detail === 'string' ? data.detail : JSON.stringify(data?.detail ?? data);
    throw new ApiError(`HTTP ${response.status}: ${detail}`, { kind: 'http', status: response.status, detail });
  }
  return { status: response.status, data };
}

/** Diagnóstico de la API (GET /). */
export async function checkApi() {
  // 8 s: la API en la EC2 puede tardar 1–5 s en responder (igual margen que el servicio de voz).
  const { status, data } = await request(ROUTES.apiHealth, { timeoutMs: 8000 });
  if (typeof data?.mensaje !== 'string') throw new ApiError('Respuesta de salud inesperada', { kind: 'json', status });
  return { status, mensaje: data.mensaje, entorno: data.entorno ?? null };
}

// ===== Sesión (token Bearer en sessionStorage) =====

function validarToken(data) {
  const ok = data && typeof data.access_token === 'string' && data.access_token.length > 10
    && typeof data.expira_en === 'string' && data.usuario && typeof data.usuario.rol === 'string';
  if (!ok) throw new ApiError('Respuesta de sesión inválida', { kind: 'json' });
  return {
    token: data.access_token,
    expiraEn: Date.parse(data.expira_en),
    expiraAbsoluto: Date.parse(data.expira_absoluto),
    usuario: { nombre: String(data.usuario.nombre ?? ''), rol: String(data.usuario.rol), email: String(data.usuario.email ?? '') }
  };
}

export async function login(email, password) {
  const correo = String(email ?? '').trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(correo) || !password) throw new ApiError('Correo o contraseña con formato inválido', { kind: 'json' });
  const { data } = await request(ROUTES.login, { method: 'POST', body: { email: correo, password } });
  return validarToken(data);
}

export async function renew(token) {
  const { data } = await request(ROUTES.renew, { method: 'POST', token });
  return validarToken(data);
}

export async function logout(token) {
  await request(ROUTES.logout, { method: 'POST', token, timeoutMs: 4000 });
}

/** Persistencia mínima de la sesión en sessionStorage (no en localStorage ni en el repo). */
export const sessionStore = {
  load() {
    try {
      const s = JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? 'null');
      if (!s || typeof s.token !== 'string' || !(s.expiraEn > Date.now())) return null;
      return s;
    } catch { return null; }
  },
  save(s) { sessionStorage.setItem(SESSION_KEY, JSON.stringify(s)); },
  clear() { sessionStorage.removeItem(SESSION_KEY); }
};

// ===== Unidades, catálogo y comandos =====

function validarUnidad(id) {
  if (!Number.isInteger(id) || id <= 0) throw new ApiError(`id_vehiculo inválido: ${id}`, { kind: 'json' });
  return id;
}

/**
 * Unidades que la cuenta puede usar: el admin consulta todas; el comprador, solo las suyas.
 * @returns {Promise<Array<{id_vehiculo:number, nombre:string, numero_serie:string, tipo_unidad:string, dispositivo_conectado:boolean|null}>>}
 */
export async function listVehicles(token, rol) {
  const { data } = await request(rol === 'admin' ? ROUTES.allVehicles : ROUTES.myVehicles, { token });
  if (!Array.isArray(data?.vehiculos)) throw new ApiError('Lista de unidades inválida', { kind: 'json' });
  return data.vehiculos
    .filter((u) => Number.isInteger(u?.id_vehiculo) && u.id_vehiculo > 0 && Number(u.activo ?? 1) === 1)
    .map((u) => ({
      id_vehiculo: u.id_vehiculo,
      nombre: String(u.nombre ?? ''),
      numero_serie: String(u.numero_serie ?? ''),
      tipo_unidad: String(u.tipo_unidad ?? ''),
      dispositivo_conectado: typeof u.dispositivo_conectado === 'boolean' ? u.dispositivo_conectado : null
    }));
}

/**
 * Catálogo real de la unidad: solo comandos de fábrica activos con id y código enteros.
 * @returns {Promise<Array<{id_comando:number, codigo:number, nombre:string}>>}
 */
export async function getCatalog(token, idVehiculo) {
  const { data } = await request(ROUTES.catalog(validarUnidad(idVehiculo)), { token });
  if (!Array.isArray(data?.comandos)) throw new ApiError('Catálogo sin lista de comandos', { kind: 'json' });
  return data.comandos
    .filter((c) => (c?.tipo ?? 'fabrica') === 'fabrica' && Number(c?.activo ?? 1) === 1)
    .filter((c) => Number.isInteger(c.id_comando) && c.id_comando > 0 && Number.isInteger(Number(c.codigo)))
    .map((c) => ({ id_comando: c.id_comando, codigo: Number(c.codigo), nombre: String(c.nombre ?? '') }));
}

function validarOrden(data, status) {
  if (typeof data?.id_solicitud !== 'string' || typeof data?.estado !== 'string') {
    throw new ApiError('Respuesta de comando sin id_solicitud/estado', { kind: 'json', status });
  }
  return { status, estado: data.estado, id_solicitud: data.id_solicitud, mensaje: String(data.mensaje ?? '') };
}

/** Envía un comando del catálogo (POST, nunca GET). */
export async function executeCommand(token, idVehiculo, idComando) {
  if (!Number.isInteger(idComando) || idComando <= 0) throw new ApiError(`id_comando inválido: ${idComando}`, { kind: 'json' });
  const { status, data } = await request(ROUTES.execute(validarUnidad(idVehiculo), idComando), { method: 'POST', token });
  return validarOrden(data, status);
}

/** DETENER prioritario (APAGAR_TODO en el firmware). */
export async function stopVehicle(token, idVehiculo) {
  const { status, data } = await request(ROUTES.stop(validarUnidad(idVehiculo)), { method: 'POST', token, timeoutMs: STOP_TIMEOUT_MS });
  return validarOrden(data, status);
}

/** Ticket de un solo uso (30 s) para abrir el WSS. */
export async function getWsTicket(token, idVehiculo) {
  const { data } = await request(ROUTES.wsTicket, { method: 'POST', token, body: { id_vehiculo: validarUnidad(idVehiculo) } });
  if (typeof data?.ticket !== 'string' || data.ticket.length < 8) throw new ApiError('Ticket WSS inválido', { kind: 'json' });
  return data.ticket;
}

/** Diagnóstico real de RDS (GET /health/db). 503 = la API responde pero RDS no. */
export async function checkRds() {
  const { status, data } = await request(ROUTES.dbHealth, { timeoutMs: 6000 });
  if (data?.conexion !== 'exitosa') throw new ApiError('RDS no confirmó la conexión', { kind: 'json', status });
  return { status, version: data.version_mysql ?? null };
}
