// Captura de audio (sin DOM): getUserMedia + MediaRecorder + analizador para la onda y el nivel.
// Interfaz reutilizable: support() · start() → Promise<grabación> · finish() · cancel() · recording
// Reglas: solo desde un gesto del usuario; MIME comprobado con isTypeSupported; corte automático a los 8 s;
// límite de 2 MB; las pistas del micrófono se liberan SIEMPRE (al terminar, cancelar o fallar).

/** Primer MIME soportado de la lista (o '' para dejar que el navegador elija). Pura salvo isTypeSupported. */
export function pickMimeType(candidates, isTypeSupported) {
  if (typeof isTypeSupported !== 'function') return '';
  for (const m of candidates) { try { if (isTypeSupported(m)) return m; } catch { /* */ } }
  return '';
}

/** RMS de un bloque de muestras centradas en 0 (Float32 −1…1). Pura. */
export function rms(samples) {
  if (!samples?.length) return 0;
  let s = 0;
  for (let i = 0; i < samples.length; i++) s += samples[i] * samples[i];
  return Math.sqrt(s / samples.length);
}

/** Clasifica una grabación terminada. Pura. */
export function classifyRecording({ durationMs, bytes, peakRms }, { minRecordMs, maxBytes, silenceRms }) {
  if (bytes === 0) return { ok: false, reason: 'grabación vacía' };
  if (bytes > maxBytes) return { ok: false, reason: `grabación mayor a ${Math.round(maxBytes / 1024)} KB` };
  if (durationMs < minRecordMs) return { ok: false, reason: 'audio incompleto (demasiado corto)' };
  if (peakRms < silenceRms) return { ok: false, reason: 'silencio: no se detectó voz' };
  return { ok: true };
}

export class AudioError extends Error {
  /** kind: 'insecure' | 'unsupported' | 'denied' | 'no-device' | 'busy' | 'recorder' | 'invalid' */
  constructor(message, kind) { super(message); this.name = 'AudioError'; this.kind = kind; }
}

/**
 * @param {object} o
 * @param {object} o.config VOICE_CONFIG
 * @param {(d:{samples:Float32Array, level:number, elapsedMs:number}) => void} [o.onLevel]
 * @param {object} [o.env] { navigator, MediaRecorder, AudioContext, isSecureContext } (inyectable en pruebas)
 */
export function createAudioManager({ config, onLevel, env = globalThis }) {
  let rec = null;   // { recorder, stream, ctx, raf, timer, chunks, startedAt, peak, resolve, reject, cancelled, mime }

  function release() {
    if (!rec) return;
    globalThis.cancelAnimationFrame?.(rec.raf);
    clearTimeout(rec.timer);
    rec.stream?.getTracks().forEach((t) => t.stop());   // apaga el indicador de micrófono
    rec.ctx?.close?.().catch(() => {});
  }

  return {
    get recording() { return Boolean(rec); },
    support() {
      const secure = env.isSecureContext !== false;
      const gum = Boolean(env.navigator?.mediaDevices?.getUserMedia);
      const mr = typeof env.MediaRecorder === 'function';
      let reason = '';
      if (!secure) reason = 'la página no es HTTPS (el micrófono exige un contexto seguro)';
      else if (!gum) reason = 'el navegador no expone getUserMedia';
      else if (!mr) reason = 'el navegador no tiene MediaRecorder';
      return { ok: secure && gum && mr, reason, mime: mr ? pickMimeType(config.mimeCandidates, env.MediaRecorder.isTypeSupported?.bind(env.MediaRecorder)) : '' };
    },
    /** Inicia la grabación. La promesa se resuelve al terminar (finish o 8 s) con { blob, mime, durationMs, peakRms }. */
    async start() {
      if (rec) throw new AudioError('ya hay una grabación en curso', 'busy');
      const sup = this.support();
      if (!sup.ok) throw new AudioError(`Micrófono no disponible: ${sup.reason}`, sup.reason.includes('HTTPS') ? 'insecure' : 'unsupported');
      let stream;
      try {
        stream = await env.navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
      } catch (error) {
        const n = error?.name;
        if (n === 'NotAllowedError' || n === 'SecurityError') throw new AudioError('Permiso de micrófono denegado', 'denied');
        if (n === 'NotFoundError' || n === 'OverconstrainedError') throw new AudioError('No se encontró un micrófono', 'no-device');
        if (n === 'NotReadableError') throw new AudioError('El micrófono está ocupado por otra aplicación', 'busy');
        throw new AudioError(`No se pudo abrir el micrófono: ${error?.message ?? n}`, 'unsupported');
      }
      let recorder;
      try {
        const opts = { audioBitsPerSecond: config.audioBitsPerSecond };
        if (sup.mime) opts.mimeType = sup.mime;
        recorder = new env.MediaRecorder(stream, opts);
      } catch (error) {
        stream.getTracks().forEach((t) => t.stop());
        throw new AudioError(`MediaRecorder falló: ${error?.message ?? error}`, 'recorder');
      }

      return new Promise((resolve, reject) => {
        rec = { recorder, stream, chunks: [], bytes: 0, startedAt: performance.now(), peak: 0, resolve, reject, cancelled: false, mime: sup.mime };
        const current = rec;

        // Onda y nivel (opcional: si falla AudioContext, se graba igual).
        try {
          const Ctx = env.AudioContext ?? env.webkitAudioContext;
          if (Ctx) {
            current.ctx = new Ctx();
            const analyser = current.ctx.createAnalyser();
            analyser.fftSize = 1024;
            current.ctx.createMediaStreamSource(stream).connect(analyser);
            const buf = new Float32Array(analyser.fftSize);
            const loop = () => {
              if (rec !== current) return;
              analyser.getFloatTimeDomainData(buf);
              const level = rms(buf);
              current.peak = Math.max(current.peak, level);
              onLevel?.({ samples: buf, level, elapsedMs: performance.now() - current.startedAt });
              current.raf = requestAnimationFrame(loop);
            };
            current.raf = requestAnimationFrame(loop);
          }
        } catch { /* sin onda */ }

        recorder.ondataavailable = (ev) => {
          if (!ev.data?.size) return;
          current.chunks.push(ev.data);
          current.bytes += ev.data.size;
          if (current.bytes > config.maxBytes) { try { recorder.stop(); } catch { /* */ } }
        };
        recorder.onerror = (ev) => {
          release(); rec = null;
          reject(new AudioError(`Error de grabación: ${ev?.error?.message ?? 'desconocido'}`, 'recorder'));
        };
        recorder.onstop = () => {
          const durationMs = performance.now() - current.startedAt;
          release(); rec = null;
          if (current.cancelled) { reject(new AudioError('grabación cancelada', 'cancelled')); return; }
          const mime = (recorder.mimeType || current.mime || 'audio/webm').toLowerCase();
          const blob = new Blob(current.chunks, { type: mime });
          resolve({ blob, mime, durationMs: Math.round(durationMs), peakRms: current.peak, bytes: blob.size });
        };
        recorder.start(250);  // chunks cada 250 ms para controlar el tamaño en vivo
        current.timer = setTimeout(() => { if (rec === current && recorder.state === 'recording') recorder.stop(); }, config.maxRecordMs);
      });
    },
    /** Finaliza y entrega la grabación. */
    finish() { if (rec?.recorder.state === 'recording') rec.recorder.stop(); },
    /** Cancela: descarta el audio y libera el micrófono. */
    cancel() {
      if (!rec) return;
      rec.cancelled = true;
      if (rec.recorder.state === 'recording') rec.recorder.stop();
      else { const r = rec; release(); rec = null; r.reject(new AudioError('grabación cancelada', 'cancelled')); }
    }
  };
}
