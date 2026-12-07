// Cliente WSS (sin DOM). Contrato real del backend:
//   1) POST /api/ws/ticket {id_vehiculo} con Bearer → ticket de un solo uso (30 s).
//   2) wss://…/ws/vehiculos/{id}?ticket=… (rol observador por omisión). Rechazo: cierre 4401/4403.
//   3) Eventos JSON con "tipo" e "id_vehiculo".
// Reglas: cada intento pide un ticket NUEVO; reconexión con espera creciente y límite; se filtra por
// vehículo y tipo; NUNCA reenvía comandos al reconectar (este cliente solo escucha).

export const WS_STATUS = Object.freeze({
  DESCONECTADO: 'desconectado', CONECTANDO: 'conectando', CONECTADO: 'conectado', ERROR: 'error'
});

/** Valida y filtra un mensaje crudo. Pura. Devuelve el evento o null. */
export function parseWsMessage(raw, vehicleId, allowedTypes) {
  if (typeof raw !== 'string' || raw.length > 256 * 1024) return null;
  let msg;
  try { msg = JSON.parse(raw); } catch { return null; }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return null;
  if (typeof msg.tipo !== 'string' || !allowedTypes.includes(msg.tipo)) return null;
  // 'error' puede llegar sin id_vehiculo; el resto debe ser de esta unidad.
  if (msg.tipo !== 'error' && msg.id_vehiculo !== vehicleId) return null;
  return msg;
}

/** Espera de reconexión: base·2^intento con tope y ±20 % de variación. Pura salvo `rand`. */
export function backoffDelay(attempt, { baseMs, maxMs }, rand = Math.random) {
  const d = Math.min(maxMs, baseMs * 2 ** attempt);
  return Math.min(maxMs, Math.round(d * (0.8 + 0.4 * rand())));
}

/**
 * @param {object} o
 * @param {string} o.url           wss://…/ws/vehiculos/{id}
 * @param {number} o.vehicleId
 * @param {string[]} o.eventTypes
 * @param {() => Promise<string>} o.getTicket   pide un ticket nuevo por intento
 * @param {{baseMs:number,maxMs:number,maxAttempts:number}} o.reconnect
 * @param {(s:{status:string, detail?:string, attempt?:number, delayMs?:number}) => void} [o.onStatus]
 * @param {(evt:object) => void} [o.onEvent]
 * @param {(c:{code:number, reason:string, intentional:boolean}) => void} [o.onClose]
 * @param {typeof WebSocket} [o.WebSocketImpl]
 */
export function createWsClient(o) {
  const WS = o.WebSocketImpl ?? globalThis.WebSocket;
  let ws = null;
  let status = WS_STATUS.DESCONECTADO;
  let attempt = 0;
  let timer = null;
  let intentional = false;
  let session = 0; // invalida callbacks de conexiones anteriores

  const setStatus = (s, extra = {}) => { status = s; o.onStatus?.({ status: s, ...extra }); };

  async function open() {
    const mine = ++session;
    setStatus(WS_STATUS.CONECTANDO, { attempt });
    let ticket;
    try {
      ticket = await o.getTicket();
    } catch (error) {
      if (mine !== session) return;
      // 4xx (sin sesión, sin permiso, unidad ajena): reintentar no cambia nada; se detiene aquí.
      if (error?.status >= 400 && error?.status < 500) {
        setStatus(WS_STATUS.ERROR, { detail: `ticket rechazado: ${error.message}; sin reintentos` });
        return;
      }
      setStatus(WS_STATUS.ERROR, { detail: `ticket: ${error?.message ?? error}` });
      schedule();
      return;
    }
    if (mine !== session || intentional) return;
    const socket = new WS(`${o.url}?ticket=${encodeURIComponent(ticket)}`);
    ws = socket;
    socket.onopen = () => {
      if (mine !== session) return;
      attempt = 0;
      setStatus(WS_STATUS.CONECTADO);
    };
    socket.onmessage = (ev) => {
      if (mine !== session) return;
      const evt = parseWsMessage(ev.data, o.vehicleId, o.eventTypes);
      if (evt) o.onEvent?.(evt);
    };
    socket.onerror = () => { /* el detalle llega en onclose */ };
    socket.onclose = (ev) => {
      if (mine !== session) return;
      ws = null;
      o.onClose?.({ code: ev.code, reason: ev.reason ?? '', intentional });
      setStatus(WS_STATUS.DESCONECTADO, { detail: `cierre ${ev.code}${ev.reason ? ` · ${ev.reason}` : ''}` });
      if (!intentional) schedule();
    };
  }

  function schedule() {
    clearTimeout(timer);
    if (intentional) return;
    if (attempt >= o.reconnect.maxAttempts) {
      setStatus(WS_STATUS.ERROR, { detail: `sin conexión tras ${attempt} intentos; reconecta manualmente` });
      return;
    }
    const delayMs = backoffDelay(attempt, o.reconnect);
    attempt += 1;
    setStatus(WS_STATUS.DESCONECTADO, { detail: `reintento ${attempt}/${o.reconnect.maxAttempts} en ${(delayMs / 1000).toFixed(1)} s`, attempt, delayMs });
    timer = setTimeout(open, delayMs);
  }

  return {
    get status() { return status; },
    connect() {
      intentional = false;
      attempt = 0;
      clearTimeout(timer);
      if (ws) { session += 1; try { ws.close(1000, 'reconexión'); } catch { /* */ } ws = null; }
      return open();
    },
    /** Prueba D: cierra el socket como si se cayera la red (NO intencional → desarme + reconexión). */
    simulateDrop() {
      if (!ws) return false;
      try { ws.close(4000, 'caída simulada para pruebas'); } catch { return false; }
      return true;
    },
    close() {
      intentional = true;
      clearTimeout(timer);
      session += 1;
      if (ws) { try { ws.close(1000, 'cierre del cliente'); } catch { /* */ } }
      ws = null;
      setStatus(WS_STATUS.DESCONECTADO, { detail: 'cerrado por el usuario' });
    }
  };
}
