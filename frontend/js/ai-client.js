// Cliente del servicio auxiliar de IA (sin DOM). Interfaz reutilizable e independiente del proveedor:
//   interpretAudio({blob, mime, durationMs, provider}) · interpretText({text, provider}) · health()
// Envía FormData por Fetch HTTPS con el token Bearer de la API existente. NO fija Content-Type: el navegador
// pone el multipart con su boundary. Nunca contiene claves de IA (viven solo en el servidor).
//
// Inyección de fallos (Prueba D): fault = 'cuota' | 'timeout' | 'json' simula la respuesta sin gastar cuota.

export class AiError extends Error {
  /** kind: 'cuota' | 'limite' | 'timeout' | 'network' | 'auth' | 'sesion_api' | 'audio' | 'config' | 'json' | 'http' | 'aborted' */
  constructor(message, { kind, status = null, retryAfter = null } = {}) {
    super(message); this.name = 'AiError'; this.kind = kind; this.status = status; this.retryAfter = retryAfter;
  }
}

const EXT = { 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'mp4', 'audio/mpeg': 'mp3', 'audio/wav': 'wav' };
export const extensionFor = (mime) => EXT[String(mime).split(';')[0].trim()] ?? 'bin';

/** Traduce una respuesta de error del servicio a AiError. Pura. */
export function errorFromResponse(status, data, retryAfterHeader = null) {
  const d = data?.detail;
  const tipo = typeof d?.tipo === 'string' ? d.tipo : null;
  const msg = typeof d?.mensaje === 'string' ? d.mensaje : typeof d === 'string' ? d : `HTTP ${status}`;
  const retryAfter = retryAfterHeader && /^\d+$/.test(retryAfterHeader) ? Number(retryAfterHeader) : null;
  let kind = 'http';
  if (status === 429) kind = tipo === 'limite' ? 'limite' : 'cuota';
  else if (status === 504 || tipo === 'timeout') kind = 'timeout';
  else if (status === 503 && tipo === 'auth') kind = 'sesion_api';  // el servicio no pudo consultar a la API
  else if (status === 401 || status === 403) kind = 'auth';
  else if (status === 413 || status === 415 || tipo === 'audio') kind = 'audio';
  else if (status === 503 && tipo === 'config') kind = 'config';
  else if (tipo === 'json_invalido') kind = 'json';
  return new AiError(`${msg} (HTTP ${status})`, { kind, status, retryAfter });
}

/**
 * @param {object} o
 * @param {string} o.baseUrl
 * @param {{interpret:string, health:string}} o.routes
 * @param {() => string|null} o.getToken
 * @param {number} o.timeoutMs
 * @param {typeof fetch} [o.fetchImpl]
 */
export function createAiClient({ baseUrl, routes, getToken, timeoutMs, fetchImpl = globalThis.fetch?.bind(globalThis) }) {
  let pending = null; // AbortController de la solicitud en vuelo (una a la vez)

  async function post(form, { signal, fault } = {}) {
    if (fault) return simulateFault(fault, timeoutMs);
    const token = getToken();
    if (!token) throw new AiError('Inicia sesión: el servicio de IA usa el mismo token de la API', { kind: 'auth' });
    pending?.abort(new DOMException('reemplazada', 'AbortError'));
    const ctl = new AbortController();
    pending = ctl;
    const timer = setTimeout(() => ctl.abort(new DOMException('Tiempo agotado', 'TimeoutError')), timeoutMs);
    const onAbort = () => ctl.abort(signal.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    let res;
    try {
      res = await fetchImpl(`${baseUrl}${routes.interpret}`, {
        method: 'POST', body: form, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: ctl.signal, cache: 'no-store', credentials: 'omit'
      });
    } catch (error) {
      const reason = ctl.signal.reason;
      if (reason?.name === 'TimeoutError') throw new AiError(`La IA no respondió en ${Math.round(timeoutMs / 1000)} s`, { kind: 'timeout' });
      if (ctl.signal.aborted) throw new AiError('Solicitud de IA cancelada', { kind: 'aborted' });
      throw new AiError('Sin conexión con el servicio de IA (red, CORS o servicio apagado)', { kind: 'network' });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (pending === ctl) pending = null;
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch {
      throw new AiError(`El servicio de IA respondió algo que no es JSON (HTTP ${res.status})`, { kind: 'json', status: res.status });
    }
    if (!res.ok) throw errorFromResponse(res.status, data, res.headers.get('Retry-After'));
    if (!data || typeof data !== 'object') throw new AiError('Respuesta de IA vacía', { kind: 'json', status: res.status });
    return data;
  }

  return {
    async interpretAudio({ blob, mime, durationMs, provider, signal, fault }) {
      const form = new FormData();
      form.append('proveedor', provider);
      form.append('duracion_ms', String(Math.round(durationMs)));
      form.append('audio', blob, `voz.${extensionFor(mime)}`);
      return post(form, { signal, fault });
    },
    async interpretText({ text, provider, signal, fault }) {
      const form = new FormData();
      form.append('proveedor', provider);
      form.append('texto', String(text).slice(0, 200));
      return post(form, { signal, fault });
    },
    /** Cancela la solicitud en vuelo (no garantiza nada en el servidor; la propuesta tardía se ignora). */
    abort() { pending?.abort(new DOMException('cancelada', 'AbortError')); },
    async health() {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 5000);
      try {
        const r = await fetchImpl(`${baseUrl}${routes.health}`, { signal: ctl.signal, cache: 'no-store', credentials: 'omit' });
        if (!r.ok) throw new AiError(`HTTP ${r.status}`, { kind: 'http', status: r.status });
        const d = await r.json();
        if (d?.servicio !== 'ok' || typeof d.proveedores !== 'object') throw new AiError('diagnóstico inesperado', { kind: 'json' });
        return d;
      } catch (error) {
        if (error instanceof AiError) throw error;
        throw new AiError('Servicio de IA sin conexión', { kind: 'network' });
      } finally { clearTimeout(timer); }
    }
  };
}

/** Fallos simulados para la Prueba D (sin red ni cuota). */
async function simulateFault(fault, timeoutMs) {
  await new Promise((r) => setTimeout(r, fault === 'timeout' ? Math.min(timeoutMs, 1500) : 300));
  if (fault === 'cuota') throw new AiError('SIMULADO: cuota gratuita del proveedor agotada (HTTP 429)', { kind: 'cuota', status: 429, retryAfter: 60 });
  if (fault === 'timeout') throw new AiError('SIMULADO: la IA no respondió a tiempo', { kind: 'timeout' });
  if (fault === 'json') {
    // JSON sintético con tipos erróneos: lo debe rechazar la validación como error de IA.
    throw new AiError('SIMULADO: la IA devolvió JSON fuera del esquema ({"valido":"sí","codigo":12})', { kind: 'json', status: 502 });
  }
  throw new AiError(`fallo simulado desconocido: ${fault}`, { kind: 'http' });
}
