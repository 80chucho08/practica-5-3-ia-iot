// Validación y arbitraje de propuestas de voz + máquina de estados de seguridad. SIN DOM y SIN red:
// el envío (local simulado o REST real) se inyecta como "sender" (adaptador), así se reutiliza en CONTROL.
//
// Estados: DESARMADO · LISTO (habilitado, en espera) · GRABANDO · INTERPRETANDO · PROPUESTA · CONFIRMADO · ERROR
// Reglas:
//  - Inicia DESARMADO; habilitar es explícito (enable). Sin habilitación no se graba ni se confirma.
//  - La IA PROPONE; el navegador revalida (tipo, catálogo autorizado, catálogo real de la unidad, rango).
//  - Cada propuesta vigente exige confirmación explícita; caduca a `proposalTtlMs`. Una grabación nueva,
//    un cambio de modo/unidad o la página oculta la invalidan.
//  - Un solo movimiento activo: movimiento = comando + DETENER tras `duracion_ms` (pulso). Mientras dura,
//    no se graba ni se confirma otra cosa.
//  - DETENER es prioritario y directo (sin IA): invalida respuestas pendientes (llegan y se ignoran), cancela el
//    pulso y la propuesta, desarma y NO reanuda solo. Si la IA reconoce "alto", se detiene sin confirmación.
//  - Error de IA (429, timeout, JSON inválido), de envío o pérdida de WSS → ERROR: se invalida todo, se intenta
//    DETENER si hay canal y se exige rearme manual (reset). Nada se reenvía automáticamente.
//  - Una respuesta HTTP aceptada NO es ejecución física: aquí nunca se reporta como tal.

export const STATES = Object.freeze({
  DESARMADO: 'DESARMADO', LISTO: 'LISTO', GRABANDO: 'GRABANDO', INTERPRETANDO: 'INTERPRETANDO',
  PROPUESTA: 'PROPUESTA', CONFIRMADO: 'CONFIRMADO', ERROR: 'ERROR'
});

/** Adaptador de envío simulado (modo local): no usa red. */
export function createLocalSender(latencyMs = 100) {
  const wait = () => new Promise((r) => setTimeout(r, latencyMs));
  return {
    kind: 'local',
    supports() { return true; },
    async send(symbol, def) { await wait(); return { simulated: true, status: 'SIM', estado: 'simulado', codigo: def?.codigo }; },
    async stop() { await wait(); return { simulated: true, status: 'SIM', estado: 'simulado', codigo: 0 }; }
  };
}

/**
 * Revalida en el navegador lo que devolvió el servicio de IA. Pura. Nunca confía en el modelo.
 * @param {unknown} raw respuesta JSON del servicio auxiliar
 * @param {{symbols:object, supports?:(symbol:string)=>boolean, durationMinMs:number, durationMaxMs:number}} o
 * @returns {{ok:true, proposal:{symbol:string, codigo:number, tipo:string, duracionMs:number, transcripcion:string}}
 *          |{ok:false, reason:string, transcripcion?:string}}
 */
export function validateProposal(raw, { symbols, supports = () => true, durationMinMs, durationMaxMs }) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'respuesta de IA no es un objeto JSON' };
  const { valido, transcripcion, codigo, duracion_ms: dur } = raw;
  if (typeof valido !== 'boolean') return { ok: false, reason: 'campo "valido" no es booleano' };
  if (typeof transcripcion !== 'string' || transcripcion.length > 500) return { ok: false, reason: 'transcripción inválida' };
  if (!Number.isInteger(dur)) return { ok: false, reason: 'duracion_ms no es entero', transcripcion };
  if (!valido) {
    const motivo = typeof raw.motivo === 'string' && raw.motivo ? raw.motivo.slice(0, 300) : 'la IA no reconoció una orden válida';
    return { ok: false, reason: motivo, transcripcion };
  }
  if (typeof codigo !== 'string' || !Object.hasOwn(symbols, codigo)) return { ok: false, reason: 'código fuera del catálogo autorizado', transcripcion };
  const def = symbols[codigo];
  if (Number.isInteger(raw.codigo_real) && raw.codigo_real !== def.codigo) {
    return { ok: false, reason: 'el código real no coincide con el catálogo local', transcripcion };
  }
  if (def.tipo !== 'stop' && !supports(codigo)) return { ok: false, reason: `${codigo} no está en el catálogo real de la unidad`, transcripcion };
  let duracionMs = 0;
  if (def.tipo === 'movimiento') {
    if (dur < durationMinMs || dur > durationMaxMs) return { ok: false, reason: `duración fuera de rango (${durationMinMs}–${durationMaxMs} ms)`, transcripcion };
    duracionMs = dur;
  }
  return { ok: true, proposal: { symbol: codigo, codigo: def.codigo, tipo: def.tipo, duracionMs, transcripcion } };
}

/**
 * @param {object} o
 * @param {object} o.config CONTROL_CONFIG
 * @param {object} o.symbols SYMBOLS
 * @param {() => number} [o.now]
 * @param {(fn:Function, ms:number) => any} [o.schedule]
 * @param {(id:any) => void} [o.cancel]
 */
export function createVoiceController({
  config, symbols, now = () => performance.now(),
  schedule = (fn, ms) => setTimeout(fn, ms), cancel = (id) => clearTimeout(id)
}) {
  const listeners = new Set();
  let state = STATES.DESARMADO;
  let sender = null;            // local o REST; se puede cambiar aunque esté desarmado (DETENER directo)
  let proposal = null;          // { ...proposal, id, expiresAt }
  let pulse = null;             // { symbol, timer }
  let generation = 0;           // invalida respuestas tardías (IA o HTTP)
  let proposalSeq = 0;
  let errorReason = null;

  const emit = (type, data = {}) => { for (const l of listeners) l({ type, ...data }); };
  const setState = (s, reason = '') => {
    if (state === s) return;
    const from = state; state = s;
    emit('state', { from, to: s, reason });
  };
  const clearProposal = (reason) => {
    if (!proposal) return;
    const p = proposal; proposal = null;
    emit('proposal-cleared', { proposal: p, reason });
  };
  const clearPulse = () => { if (pulse) { cancel(pulse.timer); pulse = null; } };

  async function sendStop(reason, { internal = false } = {}) {
    if (!sender) { emit('stop-skipped', { reason: 'sin canal de envío' }); return null; }
    emit('stop-sent', { reason, internal });
    try {
      const r = await sender.stop();
      emit('stop-response', { reason, response: r, internal });
      return r;
    } catch (error) {
      emit('stop-failed', { reason, error, internal });
      return null;
    }
  }

  const api = {
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    getState() {
      return { state, proposal, pulse: pulse ? { symbol: pulse.symbol } : null, errorReason, hasSender: Boolean(sender) };
    },
    setSender(s) { sender = s; },
    /** Habilitación explícita. */
    enable() {
      if (state !== STATES.DESARMADO) return false;
      if (!sender) { emit('rejected', { reason: 'sin canal de envío (elige modo local o completa la sesión real)' }); return false; }
      generation += 1;
      setState(STATES.LISTO, 'habilitado');
      return true;
    },
    /** Desarma (cambio de modo, página oculta, unidad…). Si había un movimiento, lo detiene. */
    async disarm(reason) {
      if (state === STATES.DESARMADO || state === STATES.ERROR) { clearProposal(reason); return; }
      generation += 1;
      const hadPulse = Boolean(pulse);
      clearPulse(); clearProposal(reason);
      setState(STATES.DESARMADO, reason);
      if (hadPulse) await sendStop(`desarme: ${reason}`);
    },
    canRecord() { return state === STATES.LISTO || state === STATES.PROPUESTA; },
    beginRecording() {
      if (!api.canRecord()) return false;
      clearProposal('nueva grabación');
      setState(STATES.GRABANDO);
      return true;
    },
    cancelRecording(reason = 'grabación cancelada') {
      if (state !== STATES.GRABANDO) return;
      setState(STATES.LISTO, reason);
    },
    /** Desde GRABANDO (audio) o LISTO/PROPUESTA (texto de prueba). Devuelve el número de turno o null. */
    beginInterpreting() {
      if (state !== STATES.GRABANDO && !api.canRecord()) return null;
      clearProposal('nueva interpretación');
      generation += 1;
      setState(STATES.INTERPRETANDO);
      return generation;
    },
    /**
     * Resultado del servicio de IA. Si el turno ya no es vigente (DETENER, desarme), se ignora.
     * @param {number} turn @param {unknown} raw @param {(symbol:string)=>boolean} [supports]
     */
    async receiveInterpretation(turn, raw, supports) {
      if (turn !== generation || state !== STATES.INTERPRETANDO) { emit('late', { what: 'interpretación' }); return null; }
      const v = validateProposal(raw, { symbols, supports, durationMinMs: config.durationMinMs, durationMaxMs: config.durationMaxMs });
      if (!v.ok) {
        emit('rejected', { reason: v.reason, transcripcion: v.transcripcion ?? '' });
        setState(STATES.LISTO, 'propuesta rechazada');
        return v;
      }
      if (v.proposal.tipo === 'stop') {
        // Detener siempre es seguro: no espera confirmación.
        emit('voice-stop', { proposal: v.proposal });
        await api.stop('DETENER por voz');
        return v;
      }
      proposalSeq += 1;
      proposal = { ...v.proposal, id: proposalSeq, expiresAt: now() + config.proposalTtlMs };
      setState(STATES.PROPUESTA);
      emit('proposal', { proposal });
      return v;
    },
    /** La IA falló (429, timeout, JSON inválido, red): invalida y pasa a ERROR. */
    async aiFailed(turn, reason) {
      if (turn !== generation) { emit('late', { what: 'error de IA' }); return; }
      await api.fail(reason);
    },
    cancelProposal(reason = 'propuesta descartada') {
      if (state !== STATES.PROPUESTA) return;
      clearProposal(reason);
      setState(STATES.LISTO, reason);
    },
    /** Revisa la caducidad de la propuesta (llamar periódicamente). */
    tick() {
      if (state === STATES.PROPUESTA && proposal && now() >= proposal.expiresAt) api.cancelProposal('propuesta caducada');
    },
    /** Confirmación explícita de la propuesta VIGENTE. Envía UNA orden. */
    async confirm(proposalId) {
      api.tick();
      if (state !== STATES.PROPUESTA || !proposal || proposal.id !== proposalId) {
        emit('rejected', { reason: 'no hay una propuesta vigente que confirmar' });
        return false;
      }
      const p = proposal; proposal = null;
      const turn = ++generation;
      setState(STATES.CONFIRMADO, `confirmado ${p.symbol}`);
      const def = symbols[p.symbol];
      const sentAt = now();
      if (p.tipo === 'movimiento') {
        // El pulso se mide desde el envío: al vencer, DETENER (aunque la respuesta HTTP aún no llegue).
        pulse = {
          symbol: p.symbol,
          timer: schedule(async () => {
            if (turn !== generation || !pulse) return;
            pulse = null;
            await sendStop(`fin del pulso de ${p.duracionMs} ms`, { internal: true });
            if (turn === generation && state === STATES.CONFIRMADO) setState(STATES.LISTO, 'pulso terminado');
          }, p.duracionMs)
        };
      }
      emit('sent', { symbol: p.symbol, codigo: def.codigo, proposal: p, at: sentAt });
      try {
        const r = await sender.send(p.symbol, def);
        if (turn !== generation) { emit('late', { what: 'respuesta HTTP', symbol: p.symbol, response: r }); return true; }
        emit('response', { symbol: p.symbol, response: r, latencyMs: now() - sentAt });
        if (p.tipo === 'toggle' && state === STATES.CONFIRMADO) setState(STATES.LISTO, 'orden aceptada');
      } catch (error) {
        if (turn !== generation) { emit('late', { what: 'error HTTP', symbol: p.symbol }); return true; }
        emit('send-failed', { symbol: p.symbol, error });
        await api.fail(`envío de ${p.symbol} falló: ${error?.message ?? error}`);
      }
      return true;
    },
    /** DETENER directo y prioritario (botón, Escape o voz). Desarma y no reanuda. */
    async stop(reason = 'DETENER') {
      generation += 1;
      clearPulse(); clearProposal(reason);
      if (state !== STATES.ERROR) setState(STATES.DESARMADO, reason);
      return sendStop(reason);
    },
    /** Fallo: invalida, intenta DETENER (si hay canal) y exige rearme manual. */
    async fail(reason) {
      generation += 1;
      const hadActivity = Boolean(pulse) || state === STATES.CONFIRMADO;
      clearPulse(); clearProposal(reason);
      errorReason = reason;
      setState(STATES.ERROR, reason);
      emit('error', { reason });
      if (hadActivity || sender?.kind === 'rest') await sendStop(`por error: ${reason}`);
    },
    /** Rearme manual: ERROR → DESARMADO (no reenvía nada). */
    reset() {
      if (state !== STATES.ERROR) return false;
      errorReason = null;
      setState(STATES.DESARMADO, 'rearme manual');
      return true;
    }
  };
  return api;
}
